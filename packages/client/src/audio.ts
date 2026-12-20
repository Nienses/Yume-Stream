/**
 * Audio output and playback clock.
 *
 * The AudioContext clock is the master clock of the player. While playing,
 * an anchor says: "at AudioContext time ctxTime, media time is mediaUs".
 * Decoded Opus packets are scheduled as AudioBufferSourceNodes against it.
 * A player without audio still uses the AudioContext clock to advance video.
 */

const START_LEAD_S = 0.06;
/** Lead added when the playback rate changes while playing. */
const RESTART_LEAD_S = 0.02;
/** How far ahead of the clock decoded chunks are scheduled, in AudioContext seconds. */
const AUDIO_LOOKAHEAD_S = 0.25;
const DROP_MARGIN_US = 10_000;

interface AudioChunk {
  tsUs: number;
  durUs: number;
  sampleRate: number;
  frames: number;
  planes: Float32Array<ArrayBuffer>[];
  buffer: AudioBuffer | null;
  scheduled: boolean;
  source: AudioBufferSourceNode | null;
}

export interface ClockAnchor {
  mediaUs: number;
  ctxTime: number;
  /** Media seconds per AudioContext second (playback rate). */
  rate: number;
}

export class AudioOutput {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private chunks: AudioChunk[] = [];
  private anchor: ClockAnchor | null = null;
  private volume = 1;
  private rate = 1;

  /** Prepare the audio context. Must be called from a user gesture (play button). */
  async start(mediaUs: number): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') await ctx.resume();
    this.anchor = { mediaUs, ctxTime: ctx.currentTime + START_LEAD_S, rate: this.rate };
  }

  /** Stop scheduled sources but keep the chunk queue for the next start(). */
  pause(): void {
    this.stopSources();
    this.anchor = null;
  }

  /**
   * Change the playback rate. While playing, the clock is re-anchored at the
   * current media time and scheduled chunks are scheduled again at the new
   * rate. Note: like tape speed, the pitch follows the rate in this version.
   */
  setRate(rate: number): void {
    const clamped = Math.min(4, Math.max(0.25, rate));
    if (clamped === this.rate) return;
    const ctx = this.ctx;
    const anchor = this.anchor;
    if (ctx && anchor) {
      const mediaUs = this.clockUs() ?? anchor.mediaUs;
      this.stopSources();
      this.anchor = { mediaUs, ctxTime: ctx.currentTime + RESTART_LEAD_S, rate: clamped };
    }
    this.rate = clamped;
  }

  /** Current playback rate. */
  get playbackRate(): number {
    return this.rate;
  }

  /** Stop everything and drop queued audio (seek / epoch change). */
  reset(): void {
    this.stopSources();
    this.chunks = [];
    this.anchor = null;
  }

  close(): void {
    this.stopSources();
    this.chunks = [];
    this.anchor = null;
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
      this.gain = null;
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
    this.chunks.push({ tsUs, durUs, sampleRate, frames, planes, buffer: null, scheduled: false, source: null });
  }

  /** Schedule queued chunks that fall into the lookahead window. Call it often (e.g. each frame). */
  schedule(): void {
    const ctx = this.ctx;
    const anchor = this.anchor;
    const gain = this.gain;
    if (!ctx || !anchor || !gain) return;

    const nowS = ctx.currentTime;
    const rate = anchor.rate;
    const posUs = anchor.mediaUs + Math.max(0, nowS - anchor.ctxTime) * rate * 1_000_000;
    const dropBeforeUs = Math.max(posUs, anchor.mediaUs) - DROP_MARGIN_US;

    // Drop chunks that are fully in the past.
    for (let i = this.chunks.length - 1; i >= 0; i--) {
      const chunk = this.chunks[i]!;
      if (chunk.tsUs + chunk.durUs <= dropBeforeUs) {
        if (chunk.source) {
          chunk.source.onended = null;
          try {
            chunk.source.stop();
          } catch {
            // already stopped
          }
          chunk.source = null;
        }
        this.chunks.splice(i, 1);
      }
    }

    const earliestS = Math.max(nowS, anchor.ctxTime);
    for (const chunk of this.chunks) {
      if (chunk.scheduled) continue;
      // When the chunk starts on the AudioContext clock at the current rate.
      const startCtx = anchor.ctxTime + (chunk.tsUs - anchor.mediaUs) / 1_000_000 / rate;
      if (startCtx > nowS + AUDIO_LOOKAHEAD_S) break; // queue is in time order
      const when = Math.max(startCtx, earliestS);
      // Media seconds skipped when the start is late (rate converts ctx time to media time).
      const offset = (when - startCtx) * rate;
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
      source.playbackRate.value = rate;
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

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      this.gain = this.ctx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.ctx.destination);
    }
    return this.ctx;
  }

  private stopSources(): void {
    for (const chunk of this.chunks) {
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
  }
}
