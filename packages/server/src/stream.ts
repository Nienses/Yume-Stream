/**
 * Stream state shared between the server and its sessions.
 *
 * Sources are HLS VOD packages on a CDN. The server never downloads them:
 * the owner gives the metadata and the playlist URLs; the server only keeps
 * the plan (timeline, interrupts, mutes) and tells clients what changed.
 */

import type {
  AudioTrackAttributes,
  RenditionAttributes,
  SourceAttributes,
  StreamAttributes,
  StreamInfo,
  SubtitleFormat,
  SubtitleTrackAttributes,
  VideoInterruptRule,
  VideoTrackAttributes,
} from '@yume-stream/protocol';
import { buildInterruptInfos, type EffectivePlan } from './plan.js';

/** One HLS variant of a source (video playlist URL and its stream properties). */
export interface SourceRenditionMedia {
  index: number;
  width: number;
  height: number;
  /** Total target bitrate in bits per second (video + audio). */
  bitrate: number;
  /** WebCodecs codec string of this variant's H.264 video, e.g. "avc1.64001f". */
  codec: string;
  /** HLS media playlist (m3u8) URL. */
  uri: string;
}

/** A registered CDN source: metadata plus the HLS URLs clients fetch. */
export interface RegisteredSource {
  id: string;
  kind: 'hls';
  label?: string;
  /** Duration of the source media in seconds. */
  duration: number;
  video: VideoTrackAttributes;
  audio: AudioTrackAttributes | null;
  /** Renditions, lowest quality first (index = position). */
  renditions: SourceRenditionMedia[];
  /** HLS media playlist (m3u8) URL of the audio, or null when the source has no audio. */
  audioUri: string | null;
}

/** One step of the stream's rendition ladder. */
export interface StreamRendition {
  index: number;
  width: number;
  height: number;
  /** Total target bitrate in bits per second (video + audio). */
  bitrate: number;
  /** WebCodecs codec string of the H.264 video, e.g. "avc1.64001f". */
  codec: string;
}

export interface SubtitleTrack {
  id: string;
  label: string;
  language: string;
  format: SubtitleFormat;
  /** URL of the subtitle file on the CDN (text). */
  uri: string;
}

export interface StreamDefinition {
  id: string;
  mainSourceId: string;
  title?: string;
  /** Quality ladder, lowest quality first. Derived from the main source. */
  renditions: StreamRendition[];
  /** Subtitle tracks registered on the stream, in the order given by the owner. */
  subtitles: SubtitleTrack[];
}

/** Everything a session needs: the stream definition and its rules. */
export interface StreamRuntime {
  definition: StreamDefinition;
  /** Persistent video-level interrupt rules. */
  videoRules: VideoInterruptRule[];
}

export function sourceAttributes(source: RegisteredSource): SourceAttributes {
  return {
    id: source.id,
    kind: 'hls',
    duration: source.duration,
    ...(source.label !== undefined ? { label: source.label } : {}),
    video: source.video,
    audio: source.audio,
    renditions: source.renditions.map((r) => ({ index: r.index, uri: r.uri })),
    audioUri: source.audioUri,
  };
}

/**
 * Build the stream description for one epoch at timeline position `startTime`.
 * The timeline, duration, mutes, runs and interrupts come from the plan.
 */
export function buildStreamInfo(
  stream: StreamDefinition,
  source: RegisteredSource,
  plan: EffectivePlan,
  getSource: (id: string) => RegisteredSource | undefined,
  epoch: number,
  startTime: number,
): StreamInfo {
  const top = stream.renditions[stream.renditions.length - 1]!;
  const video: VideoTrackAttributes = {
    codec: top.codec,
    width: top.width,
    height: top.height,
    frameRate: source.video.frameRate,
  };
  const audio: AudioTrackAttributes | null = source.audio
    ? { codec: source.audio.codec, sampleRate: source.audio.sampleRate, channels: source.audio.channels }
    : null;
  const renditions: RenditionAttributes[] = stream.renditions.map((r) => ({
    index: r.index,
    width: r.width,
    height: r.height,
    bitrate: r.bitrate,
    codec: r.codec,
  }));
  // Report every source the plan can use: main first, then any extra source.
  const sourceIds = new Set<string>([source.id]);
  for (const piece of plan.pieces) sourceIds.add(piece.sourceId);
  for (const run of [...plan.videoRuns, ...plan.audioRuns]) sourceIds.add(run.sourceId);
  for (const entry of plan.interrupts) {
    const ins = entry.instruction;
    if (ins.type === 'insert') sourceIds.add(ins.sourceId);
    else if (ins.type === 'cut') sourceIds.add(ins.with.sourceId);
  }
  const sources: SourceAttributes[] = [];
  for (const id of sourceIds) {
    const registered = id === source.id ? source : getSource(id);
    if (registered) sources.push(sourceAttributes(registered));
  }
  const subtitles: SubtitleTrackAttributes[] = stream.subtitles.map((track) => ({
    id: track.id,
    label: track.label,
    language: track.language,
    format: track.format,
    uri: track.uri,
  }));
  const attributes: StreamAttributes = {
    streamId: stream.id,
    epoch,
    duration: plan.duration,
    originalDuration: source.duration,
    startTime,
    video,
    audio,
    renditions,
    subtitles,
    sources,
  };
  return {
    attributes,
    timeline: plan.pieces,
    interrupts: buildInterruptInfos(plan, startTime),
    mutes: plan.mutes,
    videoRuns: plan.videoRuns,
    audioRuns: plan.audioRuns,
  };
}
