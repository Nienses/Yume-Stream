/**
 * One viewer session = one WebSocket connection.
 *
 * Flow: hello -> welcome -> info (full stream state) -> media packets.
 *
 * Media is produced from the stream's shared segment cache. The session
 * builds an effective plan (stream video rules + its own session
 * instructions), then two pumps walk the plan's per-track runs on the
 * output timeline:
 *
 * - Video runs are encoded per source and rendition, starting at a keyframe
 *   on every chunk; a config packet (avcC) is sent when the source or
 *   rendition changes.
 * - Audio runs are encoded per chunk with their own OpusHead, sent before
 *   each chunk so the client can flush and reconfigure its decoder.
 *
 * A seek, a plan change (schedule, cancel, stream rule) bumps the epoch,
 * sends a new info and starts a new pump at the requested or current
 * position. A rendition switch does not bump the epoch and does not touch
 * audio: the video pump restarts at the requested time with the new
 * rendition and sends a fresh avcC.
 *
 * Muted ranges (from `mute` instructions) have no runs for that track. The
 * client receives the muted ranges in `info.mutes` and holds the picture or
 * keeps the clock running without packets for that track.
 */

import { randomUUID } from 'node:crypto';
import {
  PACKET_VERSION,
  PacketFlags,
  PacketTrack,
  PROTOCOL_VERSION,
  parseClientMessage,
  writePacket,
  type ClientMessage,
  type Instruction,
  type InterruptInfo,
  type ProgressMessage,
  type SelectRenditionMessage,
  type ServerMessage,
  type SessionSchedule,
  type StreamInfo,
  type VideoInterruptRule,
} from '@yume-stream/protocol';
import { StreamMediaCache } from './cache.js';
import type { EncodedPacket } from './encoder.js';
import {
  buildInterruptInfos,
  buildPlan,
  validateInstruction,
  type EffectivePlan,
  type PlanInterrupt,
  type SourceLookup,
  type TrackRun,
} from './plan.js';
import type { RegisteredSource, StreamRuntime } from './stream.js';
import { buildStreamInfo } from './stream.js';
import type { WsConnection } from './ws.js';

export interface SessionHooks {
  getStream(id: string): StreamRuntime | undefined;
  getSource(id: string): RegisteredSource | undefined;
  removeSession(session: StreamSession): void;
}

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/**
 * How far ahead of the playhead media is sent while playing, in seconds.
 * Must be larger than the client's start/resume buffer goal (10 s), so the
 * client can fill its buffer while it holds the clock.
 */
const PLAYING_LEAD_S = 12;
/** How far ahead of the playhead media is sent while paused or idle, in seconds. */
const PAUSED_LEAD_S = 1.5;
/** Opus packet duration on the timeline grid, in milliseconds. */
const AUDIO_STEP_MS = 20;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface PendingSwitch {
  rendition: number;
  /** Effective timeline time in seconds where the new rendition starts. */
  time: number;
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
  /** Bumped on every new pipeline; an old pump stops when its token is stale. */
  private pumpToken = 0;
  private pendingSwitch: PendingSwitch | null = null;
  /** Rendition picked by the client; new epochs start with it. Null = server default (highest). */
  private selectedRendition: number | null = null;
  /** Effective timeline position of the next unsent video chunk, in microseconds. */
  private videoCursorUs = 0;
  /** Effective timeline duration of the current plan, in microseconds. */
  private planDurationUs = 0;
  /** Client playback position from `progress`, in microseconds. */
  private playheadUs = 0;
  private playheadPaused = true;
  /** False until the client sends its first `progress`; then the send lead is not limited. */
  private progressKnown = false;
  /** End of the newest video/audio media packet sent by the current pump, in microseconds. */
  private lastSentVideoUs = 0;
  private lastSentAudioUs = 0;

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
    this.pumpToken++;
    this.conn.close();
  }

  private get sourceLookup(): SourceLookup {
    return (id) => {
      const source = this.hooks.getSource(id);
      if (!source) return undefined;
      return {
        duration: source.probe.duration,
        hasVideo: true,
        hasAudio: source.probe.audio !== null,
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
      case 'seek':
        if (this.runtime && this.source) {
          this.startPipeline(clampTime(message.time, this.planDurationUs / 1_000_000));
        }
        break;
      case 'selectRendition':
        this.handleSelectRendition(message);
        break;
      case 'schedule':
        this.handleSchedule(message.schedule);
        break;
      case 'cancelInstruction':
        this.handleCancelInstruction(message.id);
        break;
      case 'requestSubtitle':
        this.handleRequestSubtitle(message.trackId);
        break;
      case 'progress':
        this.handleProgress(message);
        break;
      default:
        this.sendError('not_implemented', `${(message as { type?: string }).type ?? 'message'} is not available yet`);
        break;
    }
  }

  /** Send a subtitle track's full file text to this session on request. */
  private handleRequestSubtitle(trackId: string): void {
    if (!this.runtime || !this.source) {
      this.sendError('not_ready', 'Send hello before requesting subtitles');
      return;
    }
    const track = this.runtime.definition.subtitles.find((entry) => entry.id === trackId);
    if (!track) {
      this.sendError('unknown_subtitle', `No subtitle track with id "${trackId}"`);
      return;
    }
    this.send({ type: 'subtitle', trackId: track.id, format: track.format, data: track.data });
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
    // A plan change in the middle of playback applies from the first packet
    // not sent yet: instructions whose point is already behind the client's
    // buffer move forward to the send frontier instead of seeking back.
    let frontierMain = 0;
    if (midstream && this.plan) {
      const frontierUs = Math.max(this.lastSentVideoUs, this.lastSentAudioUs);
      const frontierSec = Math.min(frontierUs / 1_000_000, this.plan.duration);
      frontierMain = mainTimeAt(this.plan, frontierSec, this.source.probe.duration);
    }

    const added: PlanInterrupt[] = [];
    for (const raw of schedule.instructions) {
      const instruction = midstream
        ? normalizeLateInstruction(raw, frontierMain, this.source.probe.duration)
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
    // stays continuous with the media already sent. Past mutes/cuts can go.
    const oldPlan = this.plan;
    const frontierSec = Math.min(Math.max(this.lastSentVideoUs, this.lastSentAudioUs) / 1_000_000, oldPlan ? oldPlan.duration : Infinity);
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
      const frontierSec = Math.max(this.lastSentVideoUs, this.lastSentAudioUs) / 1_000_000;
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
   * send `plan` (same decoders, queues, buffers and position), then continue
   * both pumps at the end of the media already sent.
   */
  private applyPlanUpdate(notify: RestartNotify = {}): void {
    const runtime = this.runtime;
    const mainSource = this.source;
    if (!runtime || !mainSource || this.closed || !this.plan) return;
    const frontierVideoUs = this.lastSentVideoUs;
    const frontierAudioUs = this.lastSentAudioUs;
    const frontierUs = Math.max(frontierVideoUs, frontierAudioUs);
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
      mainSource.probe.duration,
      this.sourceLookup,
    );
    // A removed past splice can shrink the timeline behind the frontier;
    // fall back to a full restart at the playhead in that rare case.
    if (frontierUs / 1_000_000 >= newPlan.duration - 0.02) {
      this.startPipeline(this.currentPositionSeconds(), notify);
      return;
    }

    this.pumpToken++;
    this.pendingSwitch = null;
    this.epoch++;
    const epoch = this.epoch;
    const token = this.pumpToken;
    this.plan = newPlan;
    this.planDurationUs = Math.round(newPlan.duration * 1_000_000);
    const infoPosition = clampTime(this.currentPositionSeconds(), newPlan.duration);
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

    const startVideoUs = frontierVideoUs > 0 ? frontierVideoUs : frontierUs;
    const startAudioUs = frontierAudioUs > 0 ? frontierAudioUs : frontierUs;
    // The frontier stays at the end of media already sent until the new
    // pump sends more, so another plan change continues from the right point.
    this.lastSentVideoUs = startVideoUs;
    this.lastSentAudioUs = startAudioUs;
    this.videoCursorUs = startVideoUs;
    const initialRendition = this.selectedRendition ?? runtime.definition.renditions.length - 1;
    void this.pump(runtime, mainSource, newPlan, epoch, token, startVideoUs, startAudioUs, initialRendition);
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
    return this.videoCursorUs / 1_000_000;
  }

  private restartAtCurrent(notify: RestartNotify): void {
    if (!this.runtime || !this.source || this.closed) return;
    this.startPipeline(this.currentPositionSeconds(), notify);
  }

  /** Stop the running pump (if any), bump the epoch and start at `startTime`. */
  private startPipeline(startTime: number, notify: RestartNotify = {}): void {
    const runtime = this.runtime;
    const source = this.source;
    if (!runtime || !source || this.closed) return;

    this.pumpToken++;
    this.pendingSwitch = null;

    const interrupts: PlanInterrupt[] = [];
    for (const rule of runtime.videoRules) {
      interrupts.push({ id: rule.id, scope: 'video', instruction: rule.instruction });
    }
    interrupts.push(...this.sessionInterrupts);
    const plan = buildPlan(
      interrupts,
      runtime.definition.mainSourceId,
      source.probe.duration,
      this.sourceLookup,
    );
    this.plan = plan;
    this.planDurationUs = Math.round(plan.duration * 1_000_000);
    const clampedStart = clampTime(startTime, plan.duration);
    const startUs = Math.round(clampedStart * 1_000_000);

    this.playheadUs = startUs;
    this.playheadPaused = true;
    this.epoch++;
    const epoch = this.epoch;
    const token = this.pumpToken;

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

    this.lastSentVideoUs = startUs;
    this.lastSentAudioUs = startUs;
    this.videoCursorUs = startUs;
    const initialRendition = this.selectedRendition ?? runtime.definition.renditions.length - 1;
    void this.pump(runtime, source, plan, epoch, token, startUs, startUs, initialRendition);
  }

  private handleSelectRendition(message: SelectRenditionMessage): void {
    const runtime = this.runtime;
    const source = this.source;
    if (!runtime || !source) return;
    const count = runtime.definition.renditions.length;
    // null = automatic: the server restarts at its default (highest) quality
    // and the client's ABR sends concrete indexes again.
    let index = message.index;
    if (index === null || index === undefined) index = count - 1;
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      this.sendError('unknown_rendition', `Rendition ${String(message.index)} does not exist`);
      return;
    }
    const duration = this.planDurationUs / 1_000_000;
    const maxTime = Math.max(0, duration - 0.05);
    const fallback = Math.min(Math.max(0, this.videoCursorUs / 1_000_000), maxTime);
    const time =
      typeof message.time === 'number' && Number.isFinite(message.time)
        ? clampTime(message.time, duration)
        : fallback;
    this.selectedRendition = index;
    this.pendingSwitch = { rendition: index, time };
  }

  private handleProgress(message: ProgressMessage): void {
    if (!this.runtime || !this.source) return;
    const duration = this.planDurationUs / 1_000_000;
    this.playheadUs = Math.round(clampTime(message.time, duration) * 1_000_000);
    this.playheadPaused = message.paused === true;
    this.progressKnown = true;
  }

  private cacheFor(runtime: StreamRuntime, source: RegisteredSource): StreamMediaCache {
    let cache = runtime.sourceCaches.get(source.id);
    if (!cache) {
      cache = new StreamMediaCache(runtime.definition, source.path, source.probe);
      runtime.sourceCaches.set(source.id, cache);
    }
    return cache;
  }

  private resolveSource(mainSource: RegisteredSource, sourceId: string): RegisteredSource {
    if (sourceId === mainSource.id) return mainSource;
    const extra = this.hooks.getSource(sourceId);
    if (!extra) throw new Error(`Unknown source "${sourceId}"`);
    return extra;
  }

  private async pump(
    runtime: StreamRuntime,
    mainSource: RegisteredSource,
    plan: EffectivePlan,
    epoch: number,
    token: number,
    startVideoUs: number,
    startAudioUs: number,
    initialRendition: number,
  ): Promise<void> {
    const definition = runtime.definition;
    const gopFramesByFps = new Map<number, number>();
    const gopFramesFor = (fps: number): number => {
      let frames = gopFramesByFps.get(fps);
      if (frames === undefined) {
        frames = Math.max(1, Math.round(fps * definition.gopSeconds));
        gopFramesByFps.set(fps, frames);
      }
      return frames;
    };
    const gopMs = Math.max(
      AUDIO_STEP_MS,
      Math.round((definition.gopSeconds * 1000) / AUDIO_STEP_MS) * AUDIO_STEP_MS,
    );
    const planEndUs = Math.round(plan.duration * 1_000_000);
    const alive = () => !this.closed && token === this.pumpToken;
    let failed = false;
    const isAlive = () => alive() && !failed;

    /** First run whose output range ends after `cursorUs` (muted gaps are skipped). */
    const nextRun = (runs: TrackRun[], cursorUs: number): TrackRun | null => {
      for (const run of runs) {
        if (run.outputEnd * 1_000_000 <= cursorUs + 1) continue;
        return run;
      }
      return null;
    };

    let rendition = initialRendition;

    // ---- Video pump: walk the video runs on the output timeline ----
    const sendVideo = async (): Promise<void> => {
      let cursorUs = startVideoUs;
      let sentKey = '';
      while (isAlive()) {
        // Apply a pending rendition switch.
        if (this.pendingSwitch) {
          const requestedUs = Math.round(
            clampTime(this.pendingSwitch.time, plan.duration) * 1_000_000,
          );
          if (this.progressKnown || requestedUs <= cursorUs + 20_000) {
            rendition = this.pendingSwitch.rendition;
            sentKey = ''; // send a fresh avcC at the switch point
            this.pendingSwitch = null;
            if (this.progressKnown) {
              cursorUs = Math.min(this.playheadUs, Math.max(0, planEndUs - 50_000));
            } else {
              cursorUs = Math.min(cursorUs, requestedUs);
            }
            this.videoCursorUs = cursorUs;
          }
        }

        // If video fell behind the playhead (slow encode, network, late
        // switch), skip the late frames. The next chunk starts with an IDR.
        if (this.progressKnown && cursorUs < this.playheadUs) {
          cursorUs = this.playheadUs;
          this.videoCursorUs = cursorUs;
        }
        if (cursorUs >= planEndUs) break;

        const run = nextRun(plan.videoRuns, cursorUs);
        if (!run) break;
        const runStartUs = Math.round(run.outputStart * 1_000_000);
        const runEndUs = Math.round(run.outputEnd * 1_000_000);
        if (cursorUs < runStartUs) {
          cursorUs = runStartUs;
          if (cursorUs < this.playheadUs) this.videoCursorUs = this.playheadUs;
          else this.videoCursorUs = cursorUs;
        }
        if (cursorUs >= runEndUs) continue;

        const source = this.resolveSource(mainSource, run.sourceId);
        const cache = this.cacheFor(runtime, source);
        const fps = source.probe.video.frameRate;
        const totalFrames = Math.max(1, Math.floor(source.probe.duration * fps));
        const sourceInUs = Math.round(run.sourceIn * 1_000_000);

        // Source time at the output cursor.
        const srcAtCursor =
          run.sourceIn + (cursorUs - runStartUs) / 1_000_000;
        const startFrame = Math.min(
          totalFrames - 1,
          Math.max(0, Math.floor(srcAtCursor * fps + 1e-6)),
        );
        const srcRunEnd = run.sourceIn + (runEndUs - runStartUs) / 1_000_000;
        const endFrameLimit = Math.min(
          totalFrames,
          Math.max(startFrame + 1, Math.floor(srcRunEnd * fps + 1e-6)),
        );
        if (startFrame >= endFrameLimit) {
          cursorUs = runEndUs;
          this.videoCursorUs = cursorUs;
          continue;
        }
        // End chunks on the source's GOP grid so segments line up across
        // sessions and seeks (the cache key is the source frame range).
        const gopFrames = gopFramesFor(fps);
        const endFrame = Math.min(
          endFrameLimit,
          (Math.floor(startFrame / gopFrames) + 1) * gopFrames,
        );

        const segment = await cache.getVideo(rendition, startFrame, endFrame);
        if (!isAlive()) return;

        const chunkSrcUs = Math.round((startFrame * 1_000_000) / fps);
        const chunkOutStartUs = runStartUs + (chunkSrcUs - sourceInUs);
        const key = `${run.sourceId}:${rendition}`;
        if (sentKey !== key) {
          sentKey = key;
          await this.waitForSendWindow(Math.max(chunkOutStartUs, runStartUs), isAlive);
          if (!isAlive()) return;
          this.sendPacket(
            {
              track: 'video',
              config: true,
              keyframe: false,
              timestampUs: Math.max(chunkOutStartUs, runStartUs),
              durationUs: 0,
              payload: segment.config,
            },
            epoch,
            rendition,
          );
        }

        // Stop early when a rendition switch arrives while packets wait for
        // the send window, so the switch starts at once.
        let interrupted = false;
        for (const packet of segment.packets) {
          const outTsUs = runStartUs + (packet.timestampUs - sourceInUs);
          await this.waitForSendWindow(
            outTsUs + packet.durationUs,
            () => isAlive() && this.pendingSwitch === null,
          );
          if (!isAlive()) return;
          if (this.pendingSwitch) {
            interrupted = true;
            break;
          }
          this.sendPacket(
            { ...packet, timestampUs: outTsUs },
            epoch,
            rendition,
          );
        }
        if (interrupted) continue;

        if (endFrame >= endFrameLimit) {
          cursorUs = runEndUs;
        } else {
          const nextOut = runStartUs + Math.round((endFrame * 1_000_000) / fps) - sourceInUs;
          cursorUs = Math.max(cursorUs, nextOut);
        }
        this.videoCursorUs = cursorUs;
        // Give queued control messages a turn between chunks.
        await sleep(0);
      }
    };

    // ---- Audio pump: walk the audio runs on the output timeline ----
    const sendAudio = async (): Promise<void> => {
      let cursorUs = startAudioUs;
      while (isAlive() && cursorUs < planEndUs) {
        const run = nextRun(plan.audioRuns, cursorUs);
        if (!run) break;
        const runStartUs = Math.round(run.outputStart * 1_000_000);
        const runEndUs = Math.round(run.outputEnd * 1_000_000);
        if (cursorUs < runStartUs) cursorUs = runStartUs;
        if (cursorUs >= runEndUs) continue;

        const source = this.resolveSource(mainSource, run.sourceId);
        if (!source.probe.audio) {
          // Source without audio: skip its run (silence on the audio track).
          cursorUs = runEndUs;
          continue;
        }
        const cache = this.cacheFor(runtime, source);
        const srcRunStartMs = run.sourceIn * 1000;
        const srcStartMs = Math.round(
          srcRunStartMs + (cursorUs - runStartUs) / 1000,
        );
        const srcEndLimitMs = Math.round(
          srcRunStartMs + (runEndUs - runStartUs) / 1000,
        );
        const srcEndMs = Math.min(srcEndLimitMs, srcStartMs + gopMs);
        if (srcEndMs <= srcStartMs) {
          cursorUs = runEndUs;
          continue;
        }
        const segment = await cache.getAudio(srcStartMs, srcEndMs);
        if (!isAlive()) return;

        // Each segment is an independent Opus stream with its own OpusHead
        // and pre-skip. Send the config before every segment so the client
        // can flush and reconfigure its decoder at the segment start.
        const srcRunStartUs = Math.round(srcRunStartMs * 1000);
        const chunkStartUs = runStartUs + (srcStartMs * 1000 - srcRunStartUs);
        const chunkEndUs = Math.min(
          runEndUs,
          runStartUs + (srcEndMs * 1000 - srcRunStartUs),
        );
        // When a muted gap follows this run, the encoder's short tail packet
        // at the run end would play a few ms into the gap. Cut it at the run
        // end. Between contiguous chunks/runs the next config trims it on
        // the client, so the tail stays as before.
        const runIndex = plan.audioRuns.indexOf(run);
        const nextRunEntry = plan.audioRuns[runIndex + 1];
        const clipTail =
          srcEndMs >= srcEndLimitMs &&
          (nextRunEntry === undefined
            ? false
            : nextRunEntry.outputStart > run.outputEnd + 1e-6);
        await this.waitForSendWindow(chunkStartUs, isAlive);
        if (!isAlive()) return;
        this.sendPacket(
          {
            track: 'audio',
            config: true,
            keyframe: false,
            timestampUs: chunkStartUs,
            durationUs: 0,
            payload: segment.config,
          },
          epoch,
          initialRendition,
        );
        for (const packet of segment.packets) {
          const outTsUs = runStartUs + (packet.timestampUs - srcRunStartUs);
          let durationUs = packet.durationUs;
          if (clipTail) {
            if (outTsUs >= chunkEndUs) continue;
            durationUs = Math.min(durationUs, chunkEndUs - outTsUs);
            if (durationUs <= 0) continue;
          }
          await this.waitForSendWindow(outTsUs + durationUs, isAlive);
          if (!isAlive()) return;
          this.sendPacket(
            { ...packet, timestampUs: outTsUs, durationUs },
            epoch,
            initialRendition,
          );
        }
        if (srcEndMs >= srcEndLimitMs) {
          cursorUs = runEndUs;
        } else {
          cursorUs = Math.max(
            cursorUs,
            runStartUs + (srcEndMs * 1000 - srcRunStartUs),
          );
        }
        // Let queued control messages (progress, seek, switch) run between
        // segments: cached segments resolve as microtasks and would otherwise
        // starve socket events.
        await sleep(0);
      }
    };

    try {
      await Promise.all([sendAudio(), sendVideo()]);
      if (!isAlive()) return;
      this.send({ type: 'end', epoch });
    } catch (err) {
      failed = true;
      if (alive()) this.sendError('encode_failed', (err as Error).message);
    }
  }

  /**
   * Wait until a packet that ends at `endUs` may be sent: the socket buffer
   * must have room and, when the client reports progress, the media may not
   * go further ahead of the playhead than the current lead.
   */
  private async waitForSendWindow(endUs: number, alive: () => boolean): Promise<void> {
    while (alive()) {
      if (this.conn.bufferedAmount() <= MAX_BUFFERED_BYTES) {
        if (!this.progressKnown) return;
        const leadUs = (this.playheadPaused ? PAUSED_LEAD_S : PLAYING_LEAD_S) * 1_000_000;
        if (endUs <= this.playheadUs + leadUs) return;
      }
      await sleep(15);
    }
  }

  private sendPacket(packet: EncodedPacket, epoch: number, rendition: number): void {
    if (!packet.config && packet.durationUs > 0) {
      const endUs = packet.timestampUs + packet.durationUs;
      if (packet.track === 'video') {
        if (endUs > this.lastSentVideoUs) this.lastSentVideoUs = endUs;
      } else if (endUs > this.lastSentAudioUs) {
        this.lastSentAudioUs = endUs;
      }
    }
    const flags =
      (packet.keyframe ? PacketFlags.Keyframe : 0) | (packet.config ? PacketFlags.Config : 0);
    const frame = writePacket(
      {
        version: PACKET_VERSION,
        flags,
        track: packet.track === 'video' ? PacketTrack.Video : PacketTrack.Audio,
        epoch,
        rendition,
        timestampUs: packet.timestampUs,
        durationUs: packet.durationUs,
      },
      packet.payload,
    );
    this.conn.sendBinary(frame);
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

/** Move an instruction whose point is behind the send frontier to that frontier. */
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
