import type { StreamInfo, SubtitleFormat } from './attributes.js';
import type { InterruptId, SessionId, StreamId, SubtitleTrackId } from './ids.js';
import type { Instruction, InterruptInfo, SessionSchedule } from './timeline.js';

/**
 * Control messages (JSON text frames).
 * Every message has a `type` field. Client messages are defined by
 * ClientMessage, server messages by ServerMessage.
 */

export const PROTOCOL_VERSION = 1;

/** Client -> server: open a stream session. */
export interface HelloMessage {
  type: 'hello';
  protocol: number;
  streamId: StreamId;
  /** Optional token checked by the server's connection validator. */
  token?: string;
  /** Start position on the effective timeline, in seconds. */
  startTime?: number;
}

/** Client -> server: jump to a time on the effective timeline. */
export interface SeekMessage {
  type: 'seek';
  time: number;
}

/** Client -> server: pick a rendition, or null for automatic (ABR). */
export interface SelectRenditionMessage {
  type: 'selectRendition';
  /** Rendition index from StreamAttributes.renditions, or null for auto. */
  index: number | null;
}

/** Client -> server: install, append or clear this session's interrupt instructions. */
export interface ScheduleMessage {
  type: 'schedule';
  schedule: SessionSchedule;
}

/** Client -> server: remove one of this session's instructions. */
export interface CancelInstructionMessage {
  type: 'cancelInstruction';
  id: InterruptId;
}

/** Client -> server: request a subtitle track's data. */
export interface RequestSubtitleMessage {
  type: 'requestSubtitle';
  trackId: SubtitleTrackId;
}

export type ClientMessage =
  | HelloMessage
  | SeekMessage
  | SelectRenditionMessage
  | ScheduleMessage
  | CancelInstructionMessage
  | RequestSubtitleMessage;

/** Server -> client: session accepted. */
export interface WelcomeMessage {
  type: 'welcome';
  protocol: number;
  sessionId: SessionId;
}

/** Server -> client: full stream state (on connect and after every plan change). */
export interface InfoMessage {
  type: 'info';
  info: StreamInfo;
}

/** Server -> client: the plan changed at this epoch. */
export interface InterruptMessage {
  type: 'interrupt';
  epoch: number;
  interrupt: InterruptInfo;
}

/** Server -> client: subtitle track data. ASS goes to SubtitlesOctopus, SRT/VTT to the built-in renderer. */
export interface SubtitleMessage {
  type: 'subtitle';
  trackId: SubtitleTrackId;
  format: SubtitleFormat;
  /** Full track file as text (ASS/SSA, SRT or WebVTT). */
  data: string;
}

/** Server -> client: the encoder reached the end of the stream for this epoch. */
export interface EndMessage {
  type: 'end';
  epoch: number;
}

/** Server -> client: error report. */
export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
}

export type ServerMessage =
  | WelcomeMessage
  | InfoMessage
  | InterruptMessage
  | SubtitleMessage
  | EndMessage
  | ErrorMessage;

/** Parse a JSON control frame into a client message; returns null on bad input. */
export function parseClientMessage(text: string): ClientMessage | null {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string') {
      return value as ClientMessage;
    }
    return null;
  } catch {
    return null;
  }
}

/** Parse a JSON control frame into a server message; returns null on bad input. */
export function parseServerMessage(text: string): ServerMessage | null {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string') {
      return value as ServerMessage;
    }
    return null;
  } catch {
    return null;
  }
}

/** Re-exported for convenience so consumers can type instructions next to messages. */
export type { Instruction };
