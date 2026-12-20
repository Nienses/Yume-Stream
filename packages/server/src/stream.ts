/**
 * Stream state shared between the server and its sessions.
 */

import type {
  AudioTrackAttributes,
  RenditionAttributes,
  SourceAttributes,
  StreamAttributes,
  StreamInfo,
  TimelinePiece,
  VideoTrackAttributes,
} from '@yume-stream/protocol';
import type { StreamMediaCache } from './cache.js';
import type { ProbedSource } from './probe.js';

export interface RegisteredSource {
  id: string;
  kind: 'file';
  path: string;
  label?: string;
  probe: ProbedSource;
}

/** One step of the stream's rendition ladder. */
export interface RenditionSpec {
  index: number;
  width: number;
  height: number;
  /** ffmpeg bitrate text for the video encoder, e.g. "1500k". */
  videoBitrate: string;
  /** Total target bitrate in bits per second (video + audio). */
  bitrate: number;
  /** WebCodecs codec string of the H.264 output, e.g. "avc1.64001e". */
  codec: string;
}

export interface StreamDefinition {
  id: string;
  mainSourceId: string;
  title?: string;
  /** Seconds between forced keyframes and known interrupt points. */
  gopSeconds: number;
  /** Target audio bitrate, e.g. "128k". */
  audioBitrate: string;
  /** Quality ladder, lowest quality first. */
  renditions: RenditionSpec[];
}

/** Everything a session needs: the stream definition and its shared media cache. */
export interface StreamRuntime {
  definition: StreamDefinition;
  cache: StreamMediaCache;
}

/** Parse "1500k", "2M" or "1500000" into bits per second. */
export function parseBitrate(text: string): number {
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(text.trim());
  if (!match) return 0;
  const value = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  if (unit === 'k') return Math.round(value * 1000);
  if (unit === 'm') return Math.round(value * 1_000_000);
  return Math.round(value);
}

export function sourceAttributes(source: RegisteredSource): SourceAttributes {
  const p = source.probe;
  return {
    id: source.id,
    kind: 'file',
    duration: p.duration,
    ...(source.label !== undefined ? { label: source.label } : {}),
    video: { codec: p.video.codec, width: p.video.width, height: p.video.height, frameRate: p.video.frameRate },
    ...(p.audio ? { audio: { codec: 'opus' as const, sampleRate: 48000 as const, channels: p.audio.channels } } : {}),
  };
}

/**
 * Build the stream description for one epoch at timeline position `startTime`.
 * The timeline holds one main piece in Step 3; interrupts add more pieces.
 */
export function buildStreamInfo(
  stream: StreamDefinition,
  source: RegisteredSource,
  epoch: number,
  startTime: number,
): StreamInfo {
  const p = source.probe;
  const top = stream.renditions[stream.renditions.length - 1]!;
  const video: VideoTrackAttributes = {
    codec: top.codec,
    width: top.width,
    height: top.height,
    frameRate: p.video.frameRate,
  };
  const audio: AudioTrackAttributes | null = p.audio
    ? { codec: 'opus', sampleRate: 48000, channels: 2 }
    : null;
  const renditions: RenditionAttributes[] = stream.renditions.map((r) => ({
    index: r.index,
    width: r.width,
    height: r.height,
    bitrate: r.bitrate,
    codec: r.codec,
  }));
  const attributes: StreamAttributes = {
    streamId: stream.id,
    epoch,
    duration: p.duration,
    originalDuration: p.duration,
    startTime,
    video,
    audio,
    renditions,
    subtitles: [],
    sources: [sourceAttributes(source)],
  };
  const timeline: TimelinePiece[] = [
    { index: 0, sourceId: source.id, start: 0, end: p.duration, in: 0, kind: 'main' },
  ];
  return { attributes, timeline, interrupts: [] };
}
