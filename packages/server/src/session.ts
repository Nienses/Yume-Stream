/**
 * One viewer session = one WebSocket connection.
 *
 * Flow: hello -> welcome -> info (full stream state). The WebSocket carries
 * control only: no media is sent by the server. Media (HLS playlists and
 * fMP4 segments) is fetched and decoded by the client from the CDN URLs in
 * the stream info.
 *
 * The session builds the effective plan (stream video rules + its own
 * session instructions) and keeps it up to date:
 *
 * - A schedule/cancel/stream rule change bumps the epoch and sends either
 *   `info` (full reset at the current position) or `plan` (mid-stream:
 *   media already fetched/buffered stays valid, the client applies the new
 *   runs from its buffer frontier on).
 * - A late instruction (whose point is behind the client's buffer frontier)
 *   moves forward to the frontier, so nothing seeks back.
 *
 * The client reports `progress` (position, paused, buffered end); the server
 * uses the buffer frontier to place late instructions and to report interrupt
 * status.
 */

import { randomUUID } from 'node:crypto';
import {
  PROTOCOL_VERSION,
  parseClientMessage,
  type ClientMessage,
  type Instruction,
  type InterruptInfo,
  type ProgressMessage,
  type ServerMessage,
  type SessionSchedule,
  type StreamInfo,
  type VideoInterruptRule,
} from '@yume-stream/protocol';
import type { EffectivePlan, PlanInterrupt, SourceLookup } from './plan.js';
import { buildPlan, validateInstruction } from './plan.js';
import type { RegisteredSource, StreamRuntime } from './stream.js';
import { buildStreamInfo } from './stream.js';
import type { WsConnection } from './ws.js';

export interface SessionHooks {
  getStream(id: string): StreamRuntime | undefined;
  getSource(id: string): RegisteredSource | undefined;
  removeSession(session: StreamSession): void;
}

interface RestartNotify {
  addedRuleId?: string;
  removedRule?: VideoInterruptRule;
  addedSessionIds?: string[];
  removedSession?: { id: string; instruction: Instruction };
  removedSessions?: Array<{ id: string; instruction: Instruction }>;
}

export class StreamSession {
  readonly id = randomUUID();
  private readonly conn: WsConnection;
  private readonly hooks: SessionHooks;
  private runtime: StreamRuntime | null = null;
  private source: RegisteredSource | null = null;
  private plan: EffectivePlan | null = null;
  /** Session-level instructions, in arrival order. */
  private sessionInterrupts: PlanInterrupt[] = [];
  private instructionSeq = 0;
  private epoch = 0;
  private closed = false;
  /** Client playback position from `progress`, in microseconds. */
  private playheadUs = 0;
  /** End of the media the client reported as buffered, in microseconds. */
  private bufferedUs = 0;
  private playheadPaused = true;
  /** False until the client sends its first `progress`. */
  private progressKnown = false;

  constructor(conn: WsConnection, hooks: SessionHooks) {
    this.conn = conn;
    this.hooks = hooks;
  }

  handleText(text: string): void {
    const message = parseClientMessage(text);
    if (!message) {
      this.sendError('bad_message', 'Message is not valid JSON or has no type');
      return;
    }
    this.handleMessage(message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.conn.close();
  }

  private get sourceLookup(): SourceLookup {
    return (id) => {
      const source = this.hooks.getSource(id);
      if (!source) return undefined;
      return {
        duration: source.duration,
        hasVideo: true,
        hasAudio: source.audio !== null,
      };
    };
  }

  /** A video-level rule was added to this session's stream. */
  handleStreamRuleAdded(streamId: string, ruleId: string): void {
    if (!this.runtime || this.runtime.definition.id !== streamId || this.closed) return;
    if (this.isMidstream()) this.applyPlanUpdate({ addedRuleId: ruleId });
    else this.restartAtCurrent({ addedRuleId: ruleId });
  }

  /** A video-level rule was removed from this session's stream. */
  handleStreamRuleRemoved(streamId: string, rule: VideoInterruptRule): void {
    if (!this.runtime || this.runtime.definition.id !== streamId || this.closed) return;
    if (this.isMidstream()) this.applyPlanUpdate({ removedRule: rule });
    else this.restartAtCurrent({ removedRule: rule });
  }

  private handleMessage(message: ClientMessage): void {
    switch (message.type) {
      case 'hello':
        this.handleHello(message);
        break;
      case 'schedule':
        this.handleSchedule(message.schedule);
        break;
      case 'cancelInstruction':
        this.handleCancelInstruction(message.id);
        break;
      case 'progress':
        this.handleProgress(message);
        break;
      default:
        this.sendError('not_implemented', `${(message as { type?: string }).type ?? 'message'} is not available yet`);
        break;
    }
  }

  private handleHello(message: Extract<ClientMessage, { type: 'hello' }>): void {
    if (this.runtime) {
      this.sendError('already_started', 'Session is already open');
      return;
    }
    if (message.protocol !== PROTOCOL_VERSION) {
      this.sendError('protocol_mismatch', `Server protocol is ${PROTOCOL_VERSION}`);
      this.conn.close(1002, 'protocol mismatch');
      return;
    }
    const runtime = this.hooks.getStream(message.streamId);
    if (!runtime) {
      this.sendError('unknown_stream', `No stream with id "${message.streamId}"`);
      this.conn.close(1008, 'unknown stream');
      return;
    }
    const source = this.hooks.getSource(runtime.definition.mainSourceId);
    if (!source) {
      this.sendError('unknown_source', `Main source "${runtime.definition.mainSourceId}" is missing`);
      this.conn.close(1011, 'source missing');
      return;
    }
    this.runtime = runtime;
    this.source = source;
    this.send({
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      sessionId: this.id,
    });
    this.startPipeline(message.startTime ?? 0);
  }

  /** End of the media the client has buffered ahead, in microseconds. */
  private frontierUs(): number {
    if (!this.progressKnown) return 0;
    return Math.max(this.bufferedUs, this.playheadUs);
  }

  private handleSchedule(schedule: SessionSchedule): void {
    if (!this.runtime || !this.source) return;
    if (!schedule || !Array.isArray(schedule.instructions)) {
      this.sendError('invalid_schedule', 'schedule.instructions must be an array');
      return;
    }
    // Validate the instructions as sent first.
    for (const instruction of schedule.instructions) {
      const error = validateInstruction(instruction, this.runtime.definition.mainSourceId, this.sourceLookup);
      if (error) {
        this.sendError('invalid_instruction', error);
        return;
      }
    }

    const midstream = this.isMidstream();
    // A plan change in the middle of playback applies from the first media
    // the client has not buffered yet: instructions whose point is already
    // behind the buffer frontier move forward to that frontier instead of
    // seeking back.
    let frontierMain = 0;
    if (midstream && this.plan) {
      const frontierSec = Math.min(this.frontierUs() / 1_000_000, this.plan.duration);
      frontierMain = mainTimeAt(this.plan, frontierSec, this.source.duration);
    }

    const added: PlanInterrupt[] = [];
    for (const raw of schedule.instructions) {
      const instruction = midstream
        ? normalizeLateInstruction(raw, frontierMain, this.source.duration)
        : raw;
      const error = validateInstruction(instruction, this.runtime.definition.mainSourceId, this.sourceLookup);
      if (error) {
        this.sendError('invalid_instruction', error);
        return;
      }
      added.push({
        id: `session-${++this.instructionSeq}`,
        scope: 'session',
        instruction,
      });
    }

    if (!midstream || !this.plan) {
      if (schedule.replace === true) {
        this.sessionInterrupts = added;
      } else {
        this.sessionInterrupts.push(...added);
      }
      this.restartAtCurrent({ addedSessionIds: added.map((entry) => entry.id) });
      return;
    }

    // Mid-stream: replace only instructions that have not started yet. A
    // splice that already started stays in the plan so the output timeline
    // stays continuous with the media already buffered. Past mutes/cuts can go.
    const oldPlan = this.plan;
    const frontierSec = Math.min(this.frontierUs() / 1_000_000, oldPlan ? oldPlan.duration : Infinity);
    const removed: Array<{ id: string; instruction: Instruction }> = [];
    if (schedule.replace === true) {
      const kept: PlanInterrupt[] = [];
      for (const entry of this.sessionInterrupts) {
        const span = oldPlan?.interrupts.find((item) => item.id === entry.id);
        const started = span !== undefined && span.outputStart !== null && span.outputStart < frontierSec - 1e-6;
        if (entry.instruction.type === 'insert' && started) {
          kept.push(entry);
        } else {
          removed.push({ id: entry.id, instruction: entry.instruction });
        }
      }
      this.sessionInterrupts = [...kept, ...added];
    } else {
      this.sessionInterrupts.push(...added);
    }
    this.applyPlanUpdate({
      addedSessionIds: added.map((entry) => entry.id),
      ...(removed.length > 0 ? { removedSessions: removed } : {}),
    });
  }

  private handleCancelInstruction(id: string): void {
    if (!this.runtime || !this.source) return;
    const index = this.sessionInterrupts.findIndex((entry) => entry.id === id);
    if (index < 0) {
      this.sendError('unknown_instruction', `No session instruction with id "${id}"`);
      return;
    }
    const entryHere = this.sessionInterrupts[index];
    if (!entryHere) return;
    if (this.isMidstream() && this.plan) {
      const entry = entryHere;
      const span = this.plan.interrupts.find((item) => item.id === id);
      const frontierSec = this.frontierUs() / 1_000_000;
      if (
        entry.instruction.type === 'insert' &&
        span !== undefined &&
        span.outputStart !== null &&
        span.outputStart < frontierSec - 1e-6
      ) {
        this.sendError('instruction_passed', `Instruction "${id}" has already started`);
        return;
      }
    }
    const [removed] = this.sessionInterrupts.splice(index, 1);
    if (!removed) return;
    if (this.isMidstream()) {
      this.applyPlanUpdate({
        removedSession: { id: removed.id, instruction: removed.instruction },
      });
    } else {
      this.restartAtCurrent({
        removedSession: { id: removed.id, instruction: removed.instruction },
      });
    }
  }

  /** True when a session is open and a plan change must keep the client state. */
  private isMidstream(): boolean {
    return this.plan !== null;
  }

  /**
   * Apply a new plan without resetting the client: create a new epoch and
   * send `plan` (same decoders, queues, buffers and position). The client
   * applies the new runs from its buffer frontier on.
   */
  private applyPlanUpdate(notify: RestartNotify = {}): void {
    const runtime = this.runtime;
    const mainSource = this.source;
    if (!runtime || !mainSource || this.closed || !this.plan) return;
    const frontierUs = this.frontierUs();
    if (frontierUs <= 0) {
      this.startPipeline(this.currentPositionSeconds(), notify);
      return;
    }

    const interrupts: PlanInterrupt[] = [];
    for (const rule of runtime.videoRules) {
      interrupts.push({ id: rule.id, scope: 'video', instruction: rule.instruction });
    }
    interrupts.push(...this.sessionInterrupts);
    const newPlan = buildPlan(
      interrupts,
      runtime.definition.mainSourceId,
      mainSource.duration,
      this.sourceLookup,
    );
    // A removed past splice can shrink the timeline behind the frontier;
    // fall back to a full restart at the playhead in that rare case.
    if (frontierUs / 1_000_000 >= newPlan.duration - 0.02) {
      this.startPipeline(this.currentPositionSeconds(), notify);
      return;
    }

    this.epoch++;
    const epoch = this.epoch;
    this.plan = newPlan;
    // `startTime` in the info tells the client where the new plan starts to
    // apply: the end of the media it reported as buffered. Media before that
    // point stays valid; from there on the client follows the new runs.
    const infoPosition = clampTime(frontierUs / 1_000_000, newPlan.duration);
    const info = buildStreamInfo(
      runtime.definition,
      mainSource,
      newPlan,
      (id) => this.hooks.getSource(id),
      epoch,
      infoPosition,
    );
    this.sendInterruptNotices(epoch, info, notify);
    this.send({ type: 'plan', info });
  }

  private sendInterruptNotices(epoch: number, info: StreamInfo, notify: RestartNotify): void {
    // Tell the client which interrupts changed with this epoch, then the full state.
    if (notify.addedRuleId !== undefined) {
      const entry = info.interrupts.find((item) => item.id === notify.addedRuleId);
      if (entry) this.send({ type: 'interrupt', epoch, interrupt: entry });
    }
    if (notify.removedRule) {
      this.send({
        type: 'interrupt',
        epoch,
        interrupt: {
          id: notify.removedRule.id,
          scope: 'video',
          instruction: notify.removedRule.instruction,
          status: 'cancelled',
        },
      });
    }
    if (notify.addedSessionIds) {
      for (const id of notify.addedSessionIds) {
        const entry = info.interrupts.find((item) => item.id === id);
        if (entry) this.send({ type: 'interrupt', epoch, interrupt: entry });
      }
    }
    const removedSessions = [
      ...(notify.removedSession ? [notify.removedSession] : []),
      ...(notify.removedSessions ?? []),
    ];
    for (const removed of removedSessions) {
      this.send({
        type: 'interrupt',
        epoch,
        interrupt: {
          id: removed.id,
          scope: 'session',
          instruction: removed.instruction,
          status: 'cancelled',
        },
      });
    }
  }

  private currentPositionSeconds(): number {
    if (this.progressKnown) return this.playheadUs / 1_000_000;
    return 0;
  }

  private restartAtCurrent(notify: RestartNotify): void {
    if (!this.runtime || !this.source || this.closed) return;
    this.startPipeline(this.currentPositionSeconds(), notify);
  }

  /** Build a new plan, bump the epoch and send a full `info` at `startTime`. */
  private startPipeline(startTime: number, notify: RestartNotify = {}): void {
    const runtime = this.runtime;
    const source = this.source;
    if (!runtime || !source || this.closed) return;

    const interrupts: PlanInterrupt[] = [];
    for (const rule of runtime.videoRules) {
      interrupts.push({ id: rule.id, scope: 'video', instruction: rule.instruction });
    }
    interrupts.push(...this.sessionInterrupts);
    const plan = buildPlan(
      interrupts,
      runtime.definition.mainSourceId,
      source.duration,
      this.sourceLookup,
    );
    this.plan = plan;
    const clampedStart = clampTime(startTime, plan.duration);
    const startUs = Math.round(clampedStart * 1_000_000);
    this.playheadUs = startUs;
    this.bufferedUs = startUs;
    this.playheadPaused = true;
    this.epoch++;
    const epoch = this.epoch;

    const info = buildStreamInfo(
      runtime.definition,
      source,
      plan,
      (id) => this.hooks.getSource(id),
      epoch,
      clampedStart,
    );

    this.sendInterruptNotices(epoch, info, notify);
    this.send({ type: 'info', info });
  }

  private handleProgress(message: ProgressMessage): void {
    if (!this.runtime || !this.source) return;
    const duration = this.plan ? this.plan.duration : this.source.duration;
    this.playheadUs = Math.round(clampTime(message.time, duration) * 1_000_000);
    this.playheadPaused = message.paused === true;
    if (typeof message.buffered === 'number' && Number.isFinite(message.buffered)) {
      this.bufferedUs = Math.round(clampTime(message.buffered, duration) * 1_000_000);
    } else {
      this.bufferedUs = this.playheadUs;
    }
    this.progressKnown = true;
  }

  private send(message: ServerMessage): void {
    if (this.closed) return;
    this.conn.sendText(JSON.stringify(message));
  }

  private sendError(code: string, message: string): void {
    this.send({ type: 'error', code, message });
  }
}

function clampTime(time: number, duration: number): number {
  if (!Number.isFinite(time)) return 0;
  return Math.min(Math.max(0, time), Math.max(0, duration - 0.05));
}

/** Main-timeline time at an output-timeline position. */
function mainTimeAt(plan: EffectivePlan, outputSec: number, mainDuration: number): number {
  for (const piece of plan.pieces) {
    if (outputSec < piece.start - 1e-9) break;
    if (outputSec < piece.end - 1e-9) {
      if (piece.kind === 'main') return piece.in + (outputSec - piece.start);
      const span = plan.interrupts.find(
        (item) =>
          item.instruction.type === 'insert' &&
          item.outputStart !== null &&
          item.outputEnd !== null &&
          outputSec >= item.outputStart - 1e-9 &&
          outputSec < item.outputEnd - 1e-9,
      );
      if (span && span.instruction.type === 'insert') return span.instruction.at;
      return piece.in;
    }
  }
  return mainDuration;
}

/** Move an instruction whose point is behind the buffer frontier to that frontier. */
function normalizeLateInstruction(
  instruction: Instruction,
  frontierMain: number,
  mainDuration: number,
): Instruction {
  const eps = 1e-6;
  if (instruction.type === 'mute') {
    if (instruction.from >= frontierMain - eps) return instruction;
    const duration = instruction.to - instruction.from;
    const from = Math.min(frontierMain, Math.max(0, mainDuration - 1e-3));
    const to = Math.min(mainDuration, from + duration);
    return { ...instruction, from, to };
  }
  if (instruction.type === 'insert') {
    if (instruction.at >= frontierMain - eps) return instruction;
    return { ...instruction, at: Math.min(frontierMain, mainDuration) };
  }
  if (instruction.type === 'cut') {
    if (instruction.at >= frontierMain - eps) return instruction;
    const duration = instruction.duration;
    const at = Math.min(frontierMain, Math.max(0, mainDuration - duration));
    return { ...instruction, at };
  }
  return instruction;
}
