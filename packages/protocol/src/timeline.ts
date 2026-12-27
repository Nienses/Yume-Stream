import type { InterruptId, SourceId } from './ids.js';

/**
 * Timeline model
 * --------------
 * All times are in seconds, measured on the main source's own media clock
 * (the "main timeline"). Instructions are anchored to those times.
 *
 * - A video-level rule (scope "video") belongs to the stream. Every viewer
 *   meets it when playback reaches that point.
 * - A session instruction (scope "session") comes from one client. It only
 *   changes the plan for that session's WebSocket connection.
 *
 * When the plan changes the server bumps `epoch`. Media packets carry the
 * epoch they were produced for. A client discards packets from older epochs.
 */

/** Tracks that an interrupt can mute or replace. */
export type TrackKind = 'video' | 'audio';

/** Turn one track of a source off for a time range. Audio becomes silence, video holds its last frame. */
export interface MuteInstruction {
  type: 'mute';
  track: TrackKind;
  sourceId: SourceId;
  /** Start of the muted range on the main timeline (inclusive). */
  from: number;
  /** End of the muted range on the main timeline (exclusive). */
  to: number;
}

/**
 * Insert a source at `at` (splice).
 * The main timeline pauses at `at` for the length of the inserted part,
 * so the total duration grows. Sources after the insert keep their anchor
 * times on the main timeline.
 */
export interface InsertInstruction {
  type: 'insert';
  /** Insertion point on the main timeline. */
  at: number;
  /** Source to insert. */
  sourceId: SourceId;
  /** In-point in the inserted source (default 0). */
  in?: number;
  /** Out-point in the inserted source (default: end of source). */
  out?: number;
}

/**
 * Replace a range of the main timeline (cut).
 * The total duration stays the same. The main source keeps running under
 * the cut; after `duration` seconds the output returns to the main source
 * at `at + duration`.
 */
export interface CutInstruction {
  type: 'cut';
  track: TrackKind;
  sourceId: SourceId;
  /** Start of the replaced range on the main timeline. */
  at: number;
  /** Length of the replaced range in seconds. */
  duration: number;
  /** Source and in-point that replaces the range. */
  with: {
    sourceId: SourceId;
    in?: number;
  };
}

export type Instruction = MuteInstruction | InsertInstruction | CutInstruction;

/** A persistent, video-level interrupt rule stored on the stream. */
export interface VideoInterruptRule {
  id: InterruptId;
  scope: 'video';
  instruction: Instruction;
}

/** What a client sends in `applySchedule`. Instructions apply to that session only. */
export interface SessionSchedule {
  scope: 'session';
  /**
   * Replace the session's current instruction list when true.
   * Append to it when false or omitted.
   */
  replace?: boolean;
  instructions: Instruction[];
}

/** One range on the effective timeline where a track has no media (muted). */
export interface MuteInterval {
  track: TrackKind;
  /** Start on the effective (output) timeline, in seconds (inclusive). */
  start: number;
  /** End on the effective (output) timeline, in seconds (exclusive). */
  end: number;
}

/** One contiguous range on the effective timeline where a track plays from one source. */
export interface TrackRun {
  track: TrackKind;
  sourceId: SourceId;
  /** Output timeline range, in seconds. */
  outputStart: number;
  outputEnd: number;
  /** Source media time that plays at `outputStart`, in seconds. */
  sourceIn: number;
}

/** A piece of the effective timeline after interrupts are applied. */
export interface TimelinePiece {
  /** Piece index in playback order. */
  index: number;
  /** Source that plays during this piece. */
  sourceId: SourceId;
  /** Start on the effective (output) timeline. */
  start: number;
  /** End on the effective (output) timeline. */
  end: number;
  /** Start inside the source's own media time. */
  in: number;
  /** "insert" pieces come from insert instructions; "main" pieces from the main source. */
  kind: 'main' | 'insert';
}

/** Lifecycle state of an interrupt as reported in `info`. */
export type InterruptStatus = 'scheduled' | 'active' | 'done' | 'cancelled';

/** Interrupt summary sent to clients so they can show past, active and planned interrupts. */
export interface InterruptInfo {
  id: InterruptId;
  scope: 'video' | 'session';
  instruction: Instruction;
  status: InterruptStatus;
  /** Where the interrupt starts on the effective timeline, when known. */
  outputTime?: number;
}
