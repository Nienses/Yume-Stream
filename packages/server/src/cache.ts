/**
 * Shared segment cache.
 *
 * Media is encoded in small, independent segments (one GOP for video, a
 * slice of Opus packets for audio). Segments are keyed by source time, so
 * two sessions of the same stream at the same position share one encode.
 *
 * Video segments start on a frame (always an IDR because ffmpeg starts a new
 * x264 encoder for each segment). The same frame grid is shared by all
 * renditions, so a rendition switch is decoded cleanly at a segment start.
 * Audio is identical for all renditions and is cached once per time range.
 *
 * Cached packets carry timestamps on the source's own media timeline, in
 * microseconds, computed from the frame index / sample count. This keeps
 * timestamps exact and continuous across segment boundaries.
 */

import { encodeStream, type EncodedPacket } from './encoder.js';
import type { ProbedSource } from './probe.js';
import type { StreamDefinition } from './stream.js';

export interface VideoSegment {
  /** avcC decoder configuration of this segment. */
  config: Uint8Array;
  packets: EncodedPacket[];
}

export interface AudioSegment {
  /** OpusHead decoder configuration. */
  config: Uint8Array;
  packets: EncodedPacket[];
}

const MAX_VIDEO_SEGMENTS = 48;
const MAX_AUDIO_SEGMENTS = 96;

export class StreamMediaCache {
  private readonly definition: StreamDefinition;
  private readonly sourcePath: string;
  private readonly probe: ProbedSource;
  private readonly videoSegments = new Map<string, Promise<VideoSegment>>();
  private readonly audioSegments = new Map<string, Promise<AudioSegment>>();

  constructor(definition: StreamDefinition, sourcePath: string, probe: ProbedSource) {
    this.definition = definition;
    this.sourcePath = sourcePath;
    this.probe = probe;
  }

  /** Video frames [startFrame, endFrame) of a rendition, in source time. */
  getVideo(renditionIndex: number, startFrame: number, endFrame: number): Promise<VideoSegment> {
    if (startFrame >= endFrame) return Promise.resolve({ config: new Uint8Array(), packets: [] });
    const key = `${renditionIndex}:${startFrame}:${endFrame}`;
    const existing = this.videoSegments.get(key);
    if (existing) return existing;

    const rendition = this.definition.renditions[renditionIndex];
    if (!rendition) return Promise.reject(new Error(`Unknown rendition ${renditionIndex}`));

    const promise = encodeVideoSegment({
      filePath: this.sourcePath,
      startFrame,
      endFrame,
      fps: this.probe.video.frameRate,
      gopSeconds: this.definition.gopSeconds,
      width: rendition.width,
      height: rendition.height,
      videoBitrate: rendition.videoBitrate,
    }).catch((err: unknown) => {
      this.videoSegments.delete(key);
      throw err;
    });
    this.videoSegments.set(key, promise);
    this.evict(this.videoSegments, MAX_VIDEO_SEGMENTS);
    return promise;
  }

  /** Audio packets of the source range [startMs, endMs), shared by all renditions. */
  getAudio(startMs: number, endMs: number): Promise<AudioSegment> {
    if (startMs >= endMs) return Promise.resolve({ config: new Uint8Array(), packets: [] });
    const key = `${startMs}:${endMs}`;
    const existing = this.audioSegments.get(key);
    if (existing) return existing;

    const promise = encodeAudioSegment({
      filePath: this.sourcePath,
      startMs,
      endMs,
      audioBitrate: this.definition.audioBitrate,
    }).catch((err: unknown) => {
      this.audioSegments.delete(key);
      throw err;
    });
    this.audioSegments.set(key, promise);
    this.evict(this.audioSegments, MAX_AUDIO_SEGMENTS);
    return promise;
  }

  /** Drop every cached segment. In-flight encodes finish but are not kept. */
  clear(): void {
    this.videoSegments.clear();
    this.audioSegments.clear();
  }

  private evict<T>(map: Map<string, Promise<T>>, limit: number): void {
    // Map keeps insertion order; the oldest entries go first. Entries already
    // in use by a packet frame are not tracked here because the payload is
    // copied into the WebSocket frame before the next segment is sent.
    while (map.size > limit) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }
}

async function encodeVideoSegment(options: {
  filePath: string;
  startFrame: number;
  endFrame: number;
  fps: number;
  gopSeconds: number;
  width: number;
  height: number;
  videoBitrate: string;
}): Promise<VideoSegment> {
  const startSeconds = options.startFrame / options.fps;
  const durationSeconds = (options.endFrame - options.startFrame) / options.fps;
  const generator = encodeStream({
    filePath: options.filePath,
    startTime: startSeconds,
    duration: durationSeconds,
    fps: options.fps,
    hasVideo: true,
    hasAudio: false,
    gopSeconds: options.gopSeconds,
    videoBitrate: options.videoBitrate,
    audioBitrate: '128k',
    width: options.width,
    height: options.height,
  });

  let config: Uint8Array | null = null;
  const packets: EncodedPacket[] = [];
  let frame = options.startFrame;
  for await (const packet of generator) {
    if (packet.track !== 'video') continue;
    if (packet.config) {
      if (!config) config = packet.payload;
      continue;
    }
    if (frame >= options.endFrame) continue;
    const timestampUs = Math.round((frame * 1_000_000) / options.fps);
    const nextUs = Math.round(((frame + 1) * 1_000_000) / options.fps);
    packets.push({
      track: 'video',
      config: false,
      keyframe: packet.keyframe,
      timestampUs,
      durationUs: nextUs - timestampUs,
      payload: packet.payload,
    });
    frame++;
  }
  if (!config) throw new Error('Video segment has no avcC configuration');
  return { config, packets };
}

async function encodeAudioSegment(options: {
  filePath: string;
  startMs: number;
  endMs: number;
  audioBitrate: string;
}): Promise<AudioSegment> {
  const startSeconds = options.startMs / 1000;
  const durationSeconds = (options.endMs - options.startMs) / 1000;
  const generator = encodeStream({
    filePath: options.filePath,
    startTime: startSeconds,
    duration: durationSeconds,
    fps: 30,
    hasVideo: false,
    hasAudio: true,
    gopSeconds: 2,
    videoBitrate: '100k',
    audioBitrate: options.audioBitrate,
  });

  let config: Uint8Array | null = null;
  const packets: EncodedPacket[] = [];
  for await (const packet of generator) {
    if (packet.track !== 'audio') continue;
    if (packet.config) {
      if (!config) config = packet.payload;
      continue;
    }
    // Every packet the encoder yields belongs to this segment. The last
    // packet can start at endUs on the nominal grid while it holds the
    // segment's final samples (its padding is already cut in the encoder).
    if (packet.payload.byteLength > 0) packets.push(packet);
  }
  if (!config) throw new Error('Audio segment has no OpusHead configuration');
  return { config, packets };
}
