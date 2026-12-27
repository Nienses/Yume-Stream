import type { StreamInfo } from './attributes.js';
import type { InterruptId, SessionId, StreamId } from './ids.js';
import type { Instruction, InterruptInfo, SessionSchedule } from './timeline.js';

/**
 * Control messages (JSON text frames).
 * Every message has a `type` field. Client messages are defined by
 * ClientMessage, server messages by ServerMessage.
 *
 * The WebSocket carries control only. Media (HLS playlists and fMP4
 * segments) comes from the CDN URLs listed in the stream info; the client
 * fetches and decodes it locally. The server is a controller: it keeps the
 * plan (timeline, interrupts, mutes) and sends plan changes.
 */

export const PROTOCOL_VERSION = 2;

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

/**
 * Client -> server: playback progress, used to place late instructions.
 * The client reports where it is playing and how much media it has buffered
 * ahead; a plan change that arrives mid-stream applies from the buffer
 * frontier on, so buffered media stays valid and nothing seeks back.
 */
export interface ProgressMessage {
  type: 'progress';
  /** Current position on the effective timeline, in seconds. */
  time: number;
  /** True while playback is paused. */
  paused?: boolean;
  /** End of the media buffered ahead on the effective timeline, in seconds. */
  buffered?: number;
}

export type ClientMessage =
  | HelloMessage
  | ScheduleMessage
  | CancelInstructionMessage
  | ProgressMessage;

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

/**
 * Server -> client: the plan changed without a reset.
 * Used for a mid-stream interrupt: media already fetched/buffered stays
 * valid, the client keeps its decoders, queues and position, and only the
 * stream info and epoch are replaced. The client applies the new runs from
 * its buffer frontier on.
 */
export interface PlanMessage {
  type: 'plan';
  info: StreamInfo;
}

/** Server -> client: error report. */
export interface ErrorMessage {
  type: 'error';
  code: string;
  message: string;
}

export type ServerMessage = WelcomeMessage | InfoMessage | PlanMessage | InterruptMessage | ErrorMessage;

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
