/**
 * Timeline plan engine.
 *
 * A plan is built from the stream's video-level rules and one session's
 * instructions. It turns the main timeline (the main source's own media
 * clock) into the effective output timeline:
 *
 * - `insert` adds a piece and grows the output duration.
 * - `cut` replaces a main-timeline range of one track with another source.
 * - `mute` turns a track off for a main-timeline range (no media packets).
 *
 * The plan gives the session pump ordered runs per track: output time range
 * mapped to a source and source in-point. Muted ranges are reported to the
 * client in `StreamInfo.mutes`, so the player can hold the picture and keep
 * the buffer gate correct without packets for that track.
 */

import type {
  CutInstruction,
  Instruction,
  InterruptInfo,
  InterruptStatus,
  MuteInstruction,
  MuteInterval,
  TimelinePiece,
  TrackKind,
} from '@yume-stream/protocol';

const EPS = 1e-6;

/** What the plan engine needs to know about a registered source. */
export interface PlanSourceInfo {
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
}

export type SourceLookup = (id: string) => PlanSourceInfo | undefined;

/** One instruction with the ID and scope the server gave it. */
export interface PlanInterrupt {
  id: string;
  scope: 'video' | 'session';
  instruction: Instruction;
}

/** A contiguous range on the output timeline where a track plays from one source. */
export interface TrackRun {
  track: TrackKind;
  sourceId: string;
  /** Output timeline range, in seconds. */
  outputStart: number;
  outputEnd: number;
  /** Source media time that plays at `outputStart`, in seconds. */
  sourceIn: number;
}

/** An interrupt with its position on the effective timeline, when known. */
export interface PlanInterruptSpan extends PlanInterrupt {
  outputStart: number | null;
  outputEnd: number | null;
}

export interface EffectivePlan {
  /** Effective timeline length in seconds (includes inserts, excludes cuts). */
  duration: number;
  originalDuration: number;
  pieces: TimelinePiece[];
  mutes: MuteInterval[];
  videoRuns: TrackRun[];
  audioRuns: TrackRun[];
  interrupts: PlanInterruptSpan[];
}

/**
 * Check one instruction against the sources. Returns an error message, or
 * null when the instruction is valid.
 */
export function validateInstruction(
  instruction: Instruction,
  mainSourceId: string,
  lookup: SourceLookup,
): string | null {
  if (!instruction || typeof instruction !== 'object') return 'Instruction must be an object';
  const main = lookup(mainSourceId);
  if (!main) return `Main source "${mainSourceId}" is missing`;
  const mainDuration = main.duration;
  const finite = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);

  switch (instruction.type) {
    case 'mute': {
      if (instruction.track !== 'video' && instruction.track !== 'audio') {
        return 'mute: track must be "video" or "audio"';
      }
      if (instruction.sourceId !== mainSourceId) {
        return 'mute: sourceId must be the main source';
      }
      if (!finite(instruction.from) || !finite(instruction.to)) {
        return 'mute: from and to must be numbers';
      }
      if (instruction.from < 0 || instruction.to <= instruction.from) {
        return 'mute: needs 0 <= from < to';
      }
      if (instruction.from >= mainDuration - EPS) {
        return `mute: from ${instruction.from} is past the main source end (${mainDuration.toFixed(3)}s)`;
      }
      if (instruction.to > mainDuration + 0.05) {
        return `mute: to ${instruction.to} is past the main source end (${mainDuration.toFixed(3)}s)`;
      }
      return null;
    }
    case 'insert': {
      const src = lookup(instruction.sourceId);
      if (!src) return `insert: unknown source "${instruction.sourceId}"`;
      if (!src.hasVideo) return `insert: source "${instruction.sourceId}" has no video`;
      if (!finite(instruction.at)) return 'insert: at must be a number';
      if (instruction.at < 0 || instruction.at > mainDuration + EPS) {
        return `insert: at ${instruction.at} is outside the main timeline (0..${mainDuration.toFixed(3)}s)`;
      }
      const inPoint = instruction.in ?? 0;
      const outPoint = instruction.out ?? src.duration;
      if (!finite(inPoint) || !finite(outPoint)) return 'insert: in and out must be numbers';
      if (inPoint < 0 || outPoint <= inPoint) return 'insert: needs 0 <= in < out';
      if (inPoint >= src.duration - EPS) {
        return `insert: in ${inPoint} is past the source end (${src.duration.toFixed(3)}s)`;
      }
      if (outPoint > src.duration + 0.05) {
        return `insert: out ${outPoint} is past the source end (${src.duration.toFixed(3)}s)`;
      }
      return null;
    }
    case 'cut': {
      if (instruction.track !== 'video' && instruction.track !== 'audio') {
        return 'cut: track must be "video" or "audio"';
      }
      if (instruction.sourceId !== mainSourceId) {
        return 'cut: sourceId must be the main source';
      }
      if (!finite(instruction.at) || !finite(instruction.duration)) {
        return 'cut: at and duration must be numbers';
      }
      if (instruction.at < 0 || instruction.duration <= 0) {
        return 'cut: needs at >= 0 and duration > 0';
      }
      if (instruction.at >= mainDuration - EPS) {
        return `cut: at ${instruction.at} is past the main source end (${mainDuration.toFixed(3)}s)`;
      }
      if (instruction.at + instruction.duration > mainDuration + 0.05) {
        return `cut: range ends past the main source end (${mainDuration.toFixed(3)}s)`;
      }
      const withSpec = instruction.with;
      if (!withSpec || typeof withSpec !== 'object') return 'cut: with is missing';
      const src = lookup(withSpec.sourceId);
      if (!src) return `cut: unknown source "${withSpec.sourceId}"`;
      if (!src.hasVideo) return `cut: source "${withSpec.sourceId}" has no video`;
      const inPoint = withSpec.in ?? 0;
      if (!finite(inPoint) || inPoint < 0) return 'cut: with.in must be a number >= 0';
      if (inPoint + instruction.duration > src.duration + 0.05) {
        return `cut: source "${withSpec.sourceId}" is too short for the cut range`;
      }
      return null;
    }
    default:
      return `Unknown instruction type "${String((instruction as { type?: unknown }).type)}"`;
  }
}

interface InsertSpec {
  interrupt: PlanInterrupt;
  at: number;
  sourceId: string;
  inPoint: number;
  length: number;
}

interface CutSpec {
  at: number;
  duration: number;
  sourceId: string;
  inPoint: number;
  order: number;
}

interface TrackBuild {
  runs: TrackRun[];
  mutes: MuteInterval[];
}

/** Build the effective plan from the stream rules and one session's instructions. */
export function buildPlan(
  interrupts: PlanInterrupt[],
  mainSourceId: string,
  mainDuration: number,
  lookup: SourceLookup,
): EffectivePlan {
  const main = lookup(mainSourceId);
  const duration = main ? main.duration : mainDuration;

  // ---- Inserts: sorted by anchor time, original order for equal times ----
  const inserts: InsertSpec[] = [];
  for (let i = 0; i < interrupts.length; i++) {
    const entry = interrupts[i]!;
    const ins = entry.instruction;
    if (ins.type !== 'insert') continue;
    const src = lookup(ins.sourceId);
    if (!src) continue;
    const at = Math.min(Math.max(0, ins.at), duration);
    const inPoint = Math.min(Math.max(0, ins.in ?? 0), Math.max(0, src.duration - EPS));
    const outPoint = Math.min(ins.out ?? src.duration, src.duration);
    const length = Math.max(0, outPoint - inPoint);
    if (length <= EPS) continue;
    inserts.push({ interrupt: entry, at, sourceId: ins.sourceId, inPoint, length });
  }
  inserts.sort((a, b) => a.at - b.at);

  // ---- Base pieces: main split by inserts, plus insert pieces ----
  const pieces: TimelinePiece[] = [];
  const insertSpans = new Map<string, { start: number; end: number }>();
  let mainCursor = 0;
  let out = 0;
  const pushMain = (from: number, to: number): void => {
    if (to - from <= EPS) return;
    pieces.push({
      index: pieces.length,
      sourceId: mainSourceId,
      start: out,
      end: out + (to - from),
      in: from,
      kind: 'main',
    });
    out += to - from;
  };
  for (const ins of inserts) {
    if (ins.at > mainCursor + EPS) {
      pushMain(mainCursor, ins.at);
      mainCursor = ins.at;
    }
    const pieceStart = out;
    pieces.push({
      index: pieces.length,
      sourceId: ins.sourceId,
      start: pieceStart,
      end: pieceStart + ins.length,
      in: ins.inPoint,
      kind: 'insert',
    });
    out += ins.length;
    insertSpans.set(ins.interrupt.id, { start: pieceStart, end: pieceStart + ins.length });
  }
  if (duration > mainCursor + EPS) {
    pushMain(mainCursor, duration);
    mainCursor = duration;
  }
  const effectiveDuration = out;

  // ---- Cuts and mutes per track, in main timeline time ----
  const cuts: Record<TrackKind, CutSpec[]> = { video: [], audio: [] };
  const mutes: Record<TrackKind, Array<{ from: number; to: number }>> = { video: [], audio: [] };
  let order = 0;
  for (const entry of interrupts) {
    const ins = entry.instruction;
    if (ins.type === 'cut') {
      const at = Math.min(Math.max(0, ins.at), duration);
      const end = Math.min(at + ins.duration, duration);
      if (end - at <= EPS) continue;
      const w = (ins as CutInstruction).with;
      cuts[ins.track].push({
        at,
        duration: end - at,
        sourceId: w.sourceId,
        inPoint: Math.max(0, w.in ?? 0),
        order: order++,
      });
    } else if (ins.type === 'mute') {
      const from = Math.min(Math.max(0, (ins as MuteInstruction).from), duration);
      const to = Math.min((ins as MuteInstruction).to, duration);
      if (to - from <= EPS) continue;
      mutes[ins.track].push({ from, to });
    }
  }

  // Map a main-timeline time to output time.
  // Start side: at an insert anchor the main content resumes after the insert.
  const mainToOutStart = (time: number): number => {
    for (const piece of pieces) {
      if (piece.kind !== 'main') continue;
      const len = piece.end - piece.start;
      if (time >= piece.in - EPS && time < piece.in + len - EPS) {
        return piece.start + (time - piece.in);
      }
    }
    return effectiveDuration;
  };
  // End side: a range ending at an insert anchor ends before the insert.
  const mainToOutEnd = (time: number): number => {
    for (const piece of pieces) {
      if (piece.kind !== 'main') continue;
      const len = piece.end - piece.start;
      if (time > piece.in + EPS && time <= piece.in + len + EPS) {
        return piece.start + Math.min(time, piece.in + len) - piece.in;
      }
    }
    return time <= EPS ? 0 : effectiveDuration;
  };

  const buildTrack = (track: TrackKind): TrackBuild => {
    const trackCuts = cuts[track];
    const trackMutes = mutes[track];
    const runs: TrackRun[] = [];
    const muted: MuteInterval[] = [];

    const addRun = (sourceId: string, outputStart: number, outputEnd: number, sourceIn: number): void => {
      if (outputEnd - outputStart <= EPS) return;
      const last = runs[runs.length - 1];
      if (
        last &&
        last.sourceId === sourceId &&
        Math.abs(last.outputEnd - outputStart) < EPS &&
        Math.abs(last.sourceIn + (last.outputEnd - last.outputStart) - sourceIn) < EPS
      ) {
        last.outputEnd = outputEnd;
      } else {
        runs.push({ track, sourceId, outputStart, outputEnd, sourceIn });
      }
    };
    const addMute = (start: number, end: number): void => {
      if (end - start <= EPS) return;
      const last = muted[muted.length - 1];
      if (last && Math.abs(last.end - start) < EPS) last.end = end;
      else muted.push({ track, start, end });
    };

    for (const piece of pieces) {
      const pieceLen = piece.end - piece.start;
      if (piece.kind === 'insert') {
        addRun(piece.sourceId, piece.start, piece.end, piece.in);
        continue;
      }
      const srcStart = piece.in;
      const srcEnd = piece.in + pieceLen;
      const points = new Set<number>([srcStart, srcEnd]);
      for (const cut of trackCuts) {
        const a = Math.max(srcStart, cut.at);
        const b = Math.min(srcEnd, cut.at + cut.duration);
        if (b - a > EPS) {
          points.add(a);
          points.add(b);
        }
      }
      for (const mute of trackMutes) {
        const a = Math.max(srcStart, mute.from);
        const b = Math.min(srcEnd, mute.to);
        if (b - a > EPS) {
          points.add(a);
          points.add(b);
        }
      }
      const sorted = [...points].sort((a, b) => a - b);
      for (let i = 0; i < sorted.length - 1; i++) {
        const a = sorted[i]!;
        const b = sorted[i + 1]!;
        if (b - a <= EPS) continue;
        const outA = piece.start + (a - srcStart);
        const outB = piece.start + (b - srcStart);
        const mid = (a + b) / 2;
        if (trackMutes.some((m) => mid >= m.from && mid < m.to)) {
          addMute(outA, outB);
          continue;
        }
        let covering: CutSpec | null = null;
        for (const cut of trackCuts) {
          if (mid >= cut.at && mid < cut.at + cut.duration) {
            // Later instructions win over earlier overlapping cuts.
            if (!covering || cut.order > covering.order) covering = cut;
          }
        }
        if (covering) {
          addRun(
            covering.sourceId,
            outA,
            outB,
            covering.inPoint + (a - covering.at),
          );
        } else {
          addRun(piece.sourceId, outA, outB, a);
        }
      }
    }
    return { runs, mutes: muted };
  };

  const video = buildTrack('video');
  const audio = buildTrack('audio');

  // ---- Interrupt spans for status and `outputTime` ----
  const spans: PlanInterruptSpan[] = [];
  for (const entry of interrupts) {
    const ins = entry.instruction;
    let outputStart: number | null = null;
    let outputEnd: number | null = null;
    if (ins.type === 'insert') {
      const span = insertSpans.get(entry.id);
      if (span) {
        outputStart = span.start;
        outputEnd = span.end;
      }
    } else if (ins.type === 'mute') {
      outputStart = mainToOutStart(ins.from);
      outputEnd = mainToOutEnd(Math.min(ins.to, duration));
    } else if (ins.type === 'cut') {
      outputStart = mainToOutStart(ins.at);
      outputEnd = mainToOutEnd(Math.min(ins.at + ins.duration, duration));
    }
    spans.push({ ...entry, outputStart, outputEnd });
  }

  const allMutes = [...video.mutes, ...audio.mutes].sort(
    (a, b) => a.start - b.start || a.end - b.end,
  );

  return {
    duration: effectiveDuration,
    originalDuration: duration,
    pieces,
    mutes: allMutes,
    videoRuns: video.runs,
    audioRuns: audio.runs,
    interrupts: spans,
  };
}

/** Status of one interrupt at a playback position on the effective timeline. */
export function interruptStatusAt(span: PlanInterruptSpan, position: number): InterruptStatus {
  if (span.outputStart === null) return 'scheduled';
  if (position >= (span.outputEnd ?? span.outputStart) - EPS) return 'done';
  if (position >= span.outputStart - EPS) return 'active';
  return 'scheduled';
}

/** Interrupt summaries for `StreamInfo`, relative to the session position. */
export function buildInterruptInfos(plan: EffectivePlan, position: number): InterruptInfo[] {
  return plan.interrupts.map((span) => ({
    id: span.id,
    scope: span.scope,
    instruction: span.instruction,
    status: interruptStatusAt(span, position),
    ...(span.outputStart !== null ? { outputTime: span.outputStart } : {}),
  }));
}
