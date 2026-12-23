import type { SourceId, StreamId, SubtitleTrackId } from './ids.js';
import type { InterruptInfo, MuteInterval, TimelinePiece } from './timeline.js';

/**
 * Stream and media attributes.
 * The server computes these at stream start and again at every plan change
 * (interrupt). Clients receive the full object each time in an `info` message.
 */

export interface VideoTrackAttributes {
  /** WebCodecs codec string, e.g. "avc1.64001e". */
  codec: string;
  width: number;
  height: number;
  frameRate: number;
}

export interface AudioTrackAttributes {
  codec: 'opus';
  sampleRate: 48000;
  channels: number;
}

export type SubtitleFormat = 'ass' | 'srt' | 'vtt';

export interface SubtitleTrackAttributes {
  id: SubtitleTrackId;
  label: string;
  language: string;
  format: SubtitleFormat;
}

/** One quality step in the shared rendition ladder. */
export interface RenditionAttributes {
  /** Smallest index is the lowest quality. */
  index: number;
  width: number;
  height: number;
  /** Total target bitrate in bits per second (video + audio). */
  bitrate: number;
  /** WebCodecs codec string of this rendition's H.264 video, e.g. "avc1.64001e". */
  codec: string;
}

/** What a registered source is, as reported to clients. */
export interface SourceAttributes {
  id: SourceId;
  kind: 'file';
  duration: number;
  label?: string;
  video?: VideoTrackAttributes;
  audio?: AudioTrackAttributes;
}

/** Complete description of a stream at one epoch. */
export interface StreamAttributes {
  streamId: StreamId;
  /** Increments on every plan change. */
  epoch: number;
  /** Length of the effective timeline in seconds (includes inserts, excludes cuts). */
  duration: number;
  /** Length of the main source in seconds. */
  originalDuration: number;
  /** Main timeline position where the current epoch starts, in seconds. */
  startTime: number;
  /** Video attributes of the highest rendition (frameRate is the same for all renditions). */
  video: VideoTrackAttributes;
  /** Null when the stream has no audio track. */
  audio: AudioTrackAttributes | null;
  renditions: RenditionAttributes[];
  subtitles: SubtitleTrackAttributes[];
  sources: SourceAttributes[];
}

/** Full state sent to a client on connect and after every plan change. */
export interface StreamInfo {
  attributes: StreamAttributes;
  timeline: TimelinePiece[];
  interrupts: InterruptInfo[];
  /** Ranges on the effective timeline where a track is muted (no media packets). */
  mutes: MuteInterval[];
}
