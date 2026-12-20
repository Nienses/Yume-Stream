/**
 * Audio output and playback clock.
 *
 * The AudioContext clock is the master clock of the player. While playing,
 * an anchor says: "at AudioContext time ctxTime, media time is mediaUs".
 * Decoded Opus packets are scheduled as AudioBufferSourceNodes against it.
 * A player without audio still uses the AudioContext clock to advance video.
 */

const START_LEAD_S = 0.06;
const AUDIO_LOOKAHEAD_US = 250_000;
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
}

export class AudioOutput {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private chunks: AudioChunk[] = [];
  private anchor: ClockAnchor | null = null;
  private volume = 1;

  /** Prepare the audio context. Must be called from a user gesture (play button). */
  async start(mediaUs: number): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === 'suspended') await ctx.resume();
    this.anchor = { mediaUs, ctxTime: ctx.currentTime + START_LEAD_S };
  }

  /** Stop scheduled sources but keep the chunk queue for the next start(). */
  pause(): void {
    this.stopSources();
    this.anchor = null;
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
    return this.anchor.mediaUs + elapsed * 1_000_000;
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
    const posUs = anchor.mediaUs + Math.max(0, nowS - anchor.ctxTime) * 1_000_000;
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
      const startCtx = anchor.ctxTime + (chunk.tsUs - anchor.mediaUs) / 1_000_000;
      if (startCtx > nowS + AUDIO_LOOKAHEAD_US / 1_000_000) break; // queue is in time order
      const when = Math.max(startCtx, earliestS);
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
