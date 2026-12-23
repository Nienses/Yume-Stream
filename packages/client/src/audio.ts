/**
 * Audio output and playback clock.
 *
 * The AudioContext clock is the master clock of the player. While playing,
 * an anchor says: "at AudioContext time ctxTime, media time is mediaUs".
 * Decoded Opus packets are scheduled as AudioBufferSourceNodes against it.
 * A player without audio still uses the AudioContext clock to advance video.
 *
 * Playback rate:
 * - At 1x, raw chunks are scheduled directly (no processing).
 * - At other rates, the chunks are stretched with WSOLA (`stretch.ts`):
 *   the output plays at normal speed, so the pitch stays the same while the
 *   media time advances `rate` times faster/slower. Stretched 20 ms blocks
 *   are scheduled against the same anchor.
 */

import { WsolaStretcher } from './stretch.js';

const START_LEAD_S = 0.06;
/** Lead added when the playback rate changes while playing. */
const RESTART_LEAD_S = 0.02;
/** How far ahead of the clock decoded chunks are scheduled, in AudioContext seconds. */
const AUDIO_LOOKAHEAD_S = 0.25;
const DROP_MARGIN_US = 10_000;
/** Past raw chunks are kept this long so a rate change can re-stretch from them. */
const STRETCH_KEEP_US = 500_000;
const GAP_LIMIT_US = 2_000_000;

interface AudioChunk {
  tsUs: number;
  durUs: number;
  sampleRate: number;
  frames: number;
  planes: Float32Array<ArrayBuffer>[];
  buffer: AudioBuffer | null;
  scheduled: boolean;
  source: AudioBufferSourceNode | null;
  /** True when the chunk (or its part after the anchor) is in the stretcher. */
  stretchFed: boolean;
}

export interface ClockAnchor {
  mediaUs: number;
  ctxTime: number;
  /** Media seconds per AudioContext second (playback rate). */
  rate: number;
}

/** Snapshot of the audio output state, for diagnostics. */
export interface AudioDiagnostics {
  contextState: AudioContextState | null;
  contextTime: number | null;
  anchor: ClockAnchor | null;
  clockUs: number | null;
  queuedChunks: number;
  scheduledChunks: number;
  stretchFedChunks: number;
  /** End of the newest decoded chunk in the queue, in media microseconds. */
  decodedEndUs: number | null;
  endOfStream: boolean;
  channels: number;
  sampleRate: number;
  stretcherActive: boolean;
}

export class AudioOutput {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private chunks: AudioChunk[] = [];
  private anchor: ClockAnchor | null = null;
  private volume = 1;
  private rate = 1;
  private channels = 0;
  private sampleRate = 48000;

  // Pitch-preserving stretch state (rate != 1 while playing).
  private stretcher: WsolaStretcher | null = null;
  private stretchFeedUntilUs = 0;
  private stretchBlocksPlayed = 0;
  private readonly stretchSources = new Set<AudioBufferSourceNode>();
  /** True after the decoder flushed at the end of the stream (for the final stretch tail). */
  private endOfStream = false;
  /** Bumped on pause/reset/close; a start() waiting for resume() gives up when it changes. */
  private anchorToken = 0;

  /** Create and resume the context. Must be called from a user gesture (play button). */
  async prepare(): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') await ctx.resume();
  }

  /** Prepare the audio context. Must be called from a user gesture (play button). */
  async start(mediaUs: number): Promise<void> {
    const ctx = this.ensureContext();
    const token = this.anchorToken;
    if (ctx.state === 'suspended') {
      await ctx.resume();
      if (this.anchorToken !== token) return;
    }
    this.anchor = { mediaUs, ctxTime: ctx.currentTime + START_LEAD_S, rate: this.rate };
    this.prepareForAnchor();
  }

  /** Stop scheduled sources but keep the chunk queue for the next start(). */
  pause(): void {
    this.anchorToken++;
    this.stopSources();
    this.anchor = null;
    this.stretcher = null;
    this.stretchBlocksPlayed = 0;
  }

  /**
   * Change the playback rate. The pitch is preserved: chunks are time-stretched
   * with WSOLA for rates other than 1. While playing, the clock is re-anchored
   * at the current media time.
   */
  setRate(rate: number): void {
    const clamped = Math.min(4, Math.max(0.25, rate));
    if (clamped === this.rate) return;
    const ctx = this.ctx;
    const anchor = this.anchor;
    this.rate = clamped;
    if (ctx && anchor) {
      const mediaUs = this.clockUs() ?? anchor.mediaUs;
      this.stopSources();
      this.anchor = { mediaUs, ctxTime: ctx.currentTime + RESTART_LEAD_S, rate: clamped };
      this.prepareForAnchor();
    }
  }

  /** Current playback rate. */
  get playbackRate(): number {
    return this.rate;
  }

  /** Stop everything and drop queued audio (seek / epoch change). */
  reset(): void {
    this.anchorToken++;
    this.stopSources();
    this.chunks = [];
    this.anchor = null;
    this.stretcher = null;
    this.stretchBlocksPlayed = 0;
    this.endOfStream = false;
  }

  close(): void {
    this.anchorToken++;
    this.stopSources();
    this.chunks = [];
    this.anchor = null;
    this.stretcher = null;
    this.endOfStream = false;
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
      this.gain = null;
    }
  }

  /** Tell the output that no more audio chunks will arrive in this epoch. */
  markEndOfStream(): void {
    this.endOfStream = true;
  }

  /** Resume the audio context if the browser suspended it (e.g. after a tab switch). */
  ensureRunning(): void {
    const ctx = this.ctx;
    if (ctx && this.anchor && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {
        // Resume needs a user gesture in some browsers; the next play() handles it.
      });
    }
  }

  setVolume(value: number): void {
    this.volume = Math.min(1, Math.max(0, value));
    if (this.gain) this.gain.gain.value = this.volume;
  }

  /** Current media time from the anchor, or null when not playing. */
  clockUs(): number | null {
    if (!this.ctx || !this.anchor) return null;
    const elapsed = Math.max(0, this.ctx.currentTime - this.anchor.ctxTime);
    return this.anchor.mediaUs + elapsed * this.anchor.rate * 1_000_000;
  }

  /** Snapshot of the audio clock and queue state, for diagnostics. */
  diagnostics(): AudioDiagnostics {
    const ctx = this.ctx;
    let scheduledChunks = 0;
    let stretchFedChunks = 0;
    let decodedEndUs: number | null = null;
    for (const chunk of this.chunks) {
      if (chunk.scheduled) scheduledChunks++;
      if (chunk.stretchFed) stretchFedChunks++;
      const endUs = chunk.tsUs + Math.round((chunk.frames * 1_000_000) / chunk.sampleRate);
      if (decodedEndUs === null || endUs > decodedEndUs) decodedEndUs = endUs;
    }
    return {
      contextState: ctx?.state ?? null,
      contextTime: ctx ? Number(ctx.currentTime.toFixed(3)) : null,
      anchor: this.anchor ? { ...this.anchor } : null,
      clockUs: this.clockUs(),
      queuedChunks: this.chunks.length,
      scheduledChunks,
      stretchFedChunks,
      decodedEndUs,
      endOfStream: this.endOfStream,
      channels: this.channels,
      sampleRate: this.sampleRate,
      stretcherActive: this.stretcher !== null,
    };
  }

  /** Anchor media time at the AudioContext clock. */
  anchorMediaUs(): number | null {
    return this.anchor?.mediaUs ?? null;
  }

  /** Take one decoded Opus output (AudioData) into the queue. */
  enqueue(data: AudioData): void {
    const channels = data.numberOfChannels;
    const frames = data.numberOfFrames;
    const sampleRate = data.sampleRate;
    const tsUs = data.timestamp;
    const durUs = data.duration ?? Math.round((frames * 1_000_000) / sampleRate);
    const planes: Float32Array<ArrayBuffer>[] = [];
    for (let ch = 0; ch < channels; ch++) {
      const plane = new Float32Array(frames);
      data.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
      planes.push(plane);
    }
    data.close();
    if (this.channels !== channels || this.sampleRate !== sampleRate) {
      this.channels = channels;
      this.sampleRate = sampleRate;
    }
    this.chunks.push({
      tsUs,
      durUs,
      sampleRate,
      frames,
      planes,
      buffer: null,
      scheduled: false,
      source: null,
      stretchFed: false,
    });
  }

  /** Schedule queued audio that falls into the lookahead window. Call it often. */
  schedule(): void {
    const ctx = this.ctx;
    const anchor = this.anchor;
    const gain = this.gain;
    if (!ctx || !anchor || !gain) return;

    if (anchor.rate === 1) this.scheduleDirect(ctx, gain, anchor);
    else this.scheduleStretch(ctx, gain, anchor);
  }

  /**
   * Cut queued decoded audio at `mediaUs`: drop chunks that start at or after
   * it and trim a chunk that crosses it. A segment's last Opus packet
   * decodes with padding after the segment end; this removes the padding at
   * the next segment's start (and at the stream end).
   */
  trimAfter(mediaUs: number): void {
    let fedChanged = false;
    const markFed = (chunk: AudioChunk): void => {
      if (chunk.stretchFed) fedChanged = true;
    };
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const chunk = this.chunks[i]!;
      if (chunk.tsUs >= mediaUs) {
        markFed(chunk);
        this.stopChunkSource(chunk);
        this.chunks.splice(i, 1);
        continue;
      }
      const endUs = chunk.tsUs + Math.round((chunk.frames * 1_000_000) / chunk.sampleRate);
      if (endUs <= mediaUs) continue;
      const frames = Math.floor(((mediaUs - chunk.tsUs) * chunk.sampleRate) / 1_000_000);
      if (frames <= 0) {
        markFed(chunk);
        this.stopChunkSource(chunk);
        this.chunks.splice(i, 1);
        continue;
      }
      if (frames >= chunk.frames) continue;
      markFed(chunk);
      this.stopChunkSource(chunk);
      chunk.planes = chunk.planes.map((plane) => plane.subarray(0, frames));
      chunk.frames = frames;
      chunk.durUs = Math.round((frames * 1_000_000) / chunk.sampleRate);
      chunk.buffer = null;
      chunk.stretchFed = false;
    }
    // A trimmed chunk was already fed to the stretcher (late config): re-anchor
    // just ahead of the current position so the stretcher rebuilds without
    // the padding. The normal path trims before the chunk reaches the feed
    // window, so this does not run during smooth playback.
    if (fedChanged && this.stretcher && this.ctx && this.anchor) {
      const positionUs = this.clockUs() ?? this.anchor.mediaUs;
      this.stopSources();
      this.anchor = {
        mediaUs: positionUs,
        ctxTime: this.ctx.currentTime + RESTART_LEAD_S,
        rate: this.rate,
      };
      this.prepareForAnchor();
    }
  }

  // ---- Direct playback (rate 1) ----

  private scheduleDirect(ctx: AudioContext, gain: GainNode, anchor: ClockAnchor): void {
    const nowS = ctx.currentTime;
    const posUs = anchor.mediaUs + Math.max(0, nowS - anchor.ctxTime) * 1_000_000;
    const dropBeforeUs = Math.max(posUs, anchor.mediaUs) - DROP_MARGIN_US;

    // Drop chunks that are fully in the past.
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const chunk = this.chunks[i]!;
      if (chunk.tsUs + chunk.durUs <= dropBeforeUs) {
        this.stopChunkSource(chunk);
        this.chunks.splice(i, 1);
      }
    }

    const earliestS = Math.max(nowS, anchor.ctxTime);
    for (const chunk of this.chunks) {
      if (chunk.scheduled) continue;
      const startCtx = anchor.ctxTime + (chunk.tsUs - anchor.mediaUs) / 1_000_000;
      if (startCtx > nowS + AUDIO_LOOKAHEAD_S) break; // queue is in time order
      const when = Math.max(startCtx, earliestS);
      // Media seconds skipped when the start is late.
      const offset = when - startCtx;
      if (offset >= chunk.durUs / 1_000_000) continue; // fully late; will be dropped

      if (!chunk.buffer) {
        const buffer = ctx.createBuffer(chunk.planes.length, chunk.frames, chunk.sampleRate);
        for (let ch = 0; ch < chunk.planes.length; ch++) {
          buffer.copyToChannel(chunk.planes[ch]!, ch);
        }
        chunk.buffer = buffer;
      }

      const source = ctx.createBufferSource();
      source.buffer = chunk.buffer;
      source.connect(gain);
      chunk.source = source;
      chunk.scheduled = true;
      source.onended = () => {
        if (chunk.source === source) {
          chunk.source = null;
          chunk.scheduled = false;
          const index = this.chunks.indexOf(chunk);
          if (index >= 0) this.chunks.splice(index, 1);
        }
      };
      source.start(when, offset);
    }
  }

  // ---- Stretched playback (rate != 1) ----

  private scheduleStretch(ctx: AudioContext, gain: GainNode, anchor: ClockAnchor): void {
    let stretcher = this.stretcher;
    if (!stretcher) {
      if (this.channels <= 0) return; // no audio decoded yet
      stretcher = new WsolaStretcher(this.sampleRate, this.channels, anchor.rate);
      this.stretcher = stretcher;
      this.stretchFeedUntilUs = anchor.mediaUs;
      this.stretchBlocksPlayed = 0;
    }

    const sr = stretcher.sampleRate;
    const hop = stretcher.hop;
    const blockDurS = hop / sr;
    const nowS = ctx.currentTime;
    const anchorCtx = anchor.ctxTime;

    // Feed only a little ahead of the clock: segment tails are trimmed when
    // the next audio config arrives, which is well before the feed reaches
    // them (the server sends about 12 s ahead while playing).
    const posUs = anchor.mediaUs + Math.max(0, nowS - anchorCtx) * anchor.rate * 1_000_000;
    const feedAheadUs = (AUDIO_LOOKAHEAD_S * Math.max(1, anchor.rate) + 0.3) * 1_000_000;
    this.feedStretcher(stretcher, posUs + feedAheadUs);
    if (
      this.endOfStream &&
      !stretcher.isFinished &&
      this.chunks.every((chunk) => chunk.stretchFed)
    ) {
      stretcher.markEnd();
    }
    this.pruneStretchChunks(ctx, anchor);

    for (;;) {
      const blockStartS = anchorCtx + (this.stretchBlocksPlayed * hop) / sr;
      if (blockStartS > nowS + AUDIO_LOOKAHEAD_S) break;
      const block = stretcher.nextBlock();
      if (!block) break;
      this.stretchBlocksPlayed++;
      const endS = blockStartS + blockDurS;
      if (endS <= nowS) continue; // fully late: drop to stay on the clock

      const buffer = ctx.createBuffer(block.length, hop, sr);
      for (let ch = 0; ch < block.length; ch++) {
        buffer.copyToChannel(block[ch]!, ch);
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(gain);
      const when = Math.max(blockStartS, nowS);
      const offset = Math.min(1, Math.max(0, (when - blockStartS) / blockDurS));
      this.stretchSources.add(source);
      source.onended = () => {
        this.stretchSources.delete(source);
      };
      source.start(when, offset);
    }
  }

  /** Copy newly decoded chunks up to `horizonUs` into the stretcher input, aligned to the anchor. */
  private feedStretcher(stretcher: WsolaStretcher, horizonUs: number): void {
    for (const chunk of this.chunks) {
      if (chunk.stretchFed) continue;
      if (chunk.tsUs > horizonUs) break;
      const sr = chunk.sampleRate;
      const startUs = chunk.tsUs;
      const endUs = startUs + Math.round((chunk.frames * 1_000_000) / sr);
      if (endUs <= this.stretchFeedUntilUs) {
        chunk.stretchFed = true;
        continue;
      }
      const diffUs = startUs - this.stretchFeedUntilUs;
      if (diffUs > 500) {
        const limit = Math.min(diffUs, GAP_LIMIT_US);
        const gapFrames = Math.min(sr * 2, Math.max(0, Math.round((limit * sr) / 1_000_000)));
        if (gapFrames > 0) stretcher.appendSilence(gapFrames);
        this.stretchFeedUntilUs = startUs;
      }
      let skip = 0;
      if (startUs < this.stretchFeedUntilUs) {
        skip = Math.round(((this.stretchFeedUntilUs - startUs) * sr) / 1_000_000);
        skip = Math.min(chunk.frames, Math.max(0, skip));
      }
      if (skip < chunk.frames) {
        const planes =
          skip === 0 ? chunk.planes : chunk.planes.map((plane) => plane.subarray(skip));
        stretcher.append(planes, chunk.frames - skip);
      }
      this.stretchFeedUntilUs = endUs;
      chunk.stretchFed = true;
    }
  }

  /** Drop raw chunks far behind the playhead (kept short for rate changes). */
  private pruneStretchChunks(ctx: AudioContext, anchor: ClockAnchor): void {
    const posUs =
      anchor.mediaUs + Math.max(0, ctx.currentTime - anchor.ctxTime) * anchor.rate * 1_000_000;
    const keepFromUs = posUs - STRETCH_KEEP_US;
    let remove = 0;
    while (remove < this.chunks.length) {
      const chunk = this.chunks[remove]!;
      const endUs = chunk.tsUs + Math.round((chunk.frames * 1_000_000) / chunk.sampleRate);
      if (endUs <= keepFromUs) remove++;
      else break;
    }
    if (remove > 0) this.chunks.splice(0, remove);
  }

  // ---- Shared helpers ----

  /**
   * Reset playback state for a new anchor (start, resume or rate change):
   * drop chunks before the anchor, clear scheduled flags and prepare either
   * direct or stretched playback.
   */
  private prepareForAnchor(): void {
    this.stretcher = null;
    this.stretchBlocksPlayed = 0;
    this.stretchSources.clear();
    const anchor = this.anchor;
    if (!anchor) return;
    const anchorUs = anchor.mediaUs;
    const remaining: AudioChunk[] = [];
    for (const chunk of this.chunks) {
      const endUs = chunk.tsUs + Math.round((chunk.frames * 1_000_000) / chunk.sampleRate);
      if (endUs <= anchorUs) continue;
      chunk.scheduled = false;
      chunk.source = null;
      chunk.stretchFed = false;
      remaining.push(chunk);
    }
    this.chunks = remaining;
    this.stretchFeedUntilUs = anchorUs;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  private stopChunkSource(chunk: AudioChunk): void {
    if (chunk.source) {
      chunk.source.onended = null;
      try {
        chunk.source.stop();
      } catch {
        // already stopped
      }
      chunk.source = null;
    }
    chunk.scheduled = false;
  }

  private stopSources(): void {
    for (const chunk of this.chunks) this.stopChunkSource(chunk);
    for (const source of this.stretchSources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // already stopped
      }
    }
    this.stretchSources.clear();
  }
}
