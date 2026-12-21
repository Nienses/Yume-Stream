/**
 * Pitch-preserving time stretch (WSOLA: Waveform Similarity Overlap-Add).
 *
 * The output has `rate` times the speed of the input but the same pitch.
 * For example, at rate 2 a 1 second tone becomes a 0.5 second tone with the
 * same frequency.
 *
 * How it works:
 * - Output frames of N samples are played at a fixed synthesis hop H = N / 3
 *   (20 ms at 48 kHz). Three Hann windows overlap with 1/3 hop; scaled by
 *   2 / 3 they add up to exactly 1, so overlap-add does not change the level.
 * - The analysis position moves `H * rate` input samples per frame (the
 *   nominal position). For each frame, a short search (up to +/- H / 2)
 *   around the nominal position finds the input segment that best continues
 *   the previous frame's waveform (correlation with the natural continuation
 *   of the previous frame). That alignment is what keeps the pitch and avoids
 *   clicks. The found segment is windowed and added to the output.
 * - With H = 20 ms and N = 60 ms, analysis windows overlap for rates up to 3
 *   (input is covered without gaps); at 3..4 a quarter of the input is skipped.
 *
 * The stretcher works on raw PCM in small streaming steps: append decoded
 * samples as they arrive, then call nextBlock() for each 20 ms output block.
 */

/** PCM planes backed by a normal ArrayBuffer. */
type Pcm = Float32Array<ArrayBuffer>;

/** Output block length in milliseconds (synthesis hop). */
const HOP_MS = 20;
/** Frame length is K * hop; K overlapping Hann windows add up to K / 2. */
const OVERLAP = 3;
/** Search range around the nominal position, as a fraction of the hop. */
const SEARCH_FRACTION = 0.5;
const COARSE_STEP = 4;

export class WsolaStretcher {
  readonly sampleRate: number;
  readonly channels: number;
  readonly rate: number;
  /** Synthesis hop in samples (one output block). */
  readonly hop: number;

  private readonly frameSize: number;
  private readonly search: number;
  /** Correlation length: the overlap length N - H. */
  private readonly corrLen: number;
  private readonly window: Float32Array;
  private readonly template: Float32Array;

  private buffers: Pcm[];
  private capacity: number;
  /** Absolute input sample index of buffers[ch][0]. */
  private bufStart = 0;
  /** Absolute number of input samples appended so far. */
  private totalIn = 0;

  private finished = false;
  private targetBlocks = 0;
  private flushBlocks = 0;

  /** Frames processed so far (= blocks emitted so far). */
  private frameIndex = 0;

  // Output accumulator for the current output position, and reusable blocks.
  private readonly acc: Pcm[];
  private readonly block: Pcm[];

  constructor(sampleRate: number, channels: number, rate: number) {
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.rate = rate;
    this.hop = Math.max(64, Math.round((sampleRate * HOP_MS) / 1000));
    this.frameSize = this.hop * OVERLAP;
    this.search = Math.max(1, Math.round(this.hop * SEARCH_FRACTION));
    this.corrLen = this.frameSize - this.hop;

    // Periodic Hann window scaled so OVERLAP shifted copies sum to 1.
    const scale = 2 / OVERLAP;
    this.window = new Float32Array(this.frameSize);
    for (let i = 0; i < this.frameSize; i++) {
      this.window[i] = scale * 0.5 * (1 - Math.cos((2 * Math.PI * i) / this.frameSize));
    }
    this.template = new Float32Array(this.corrLen);

    this.capacity = Math.max(sampleRate, this.frameSize * 2);
    this.buffers = [];
    this.acc = [];
    this.block = [];
    for (let ch = 0; ch < channels; ch++) {
      this.buffers.push(new Float32Array(this.capacity));
      this.acc.push(new Float32Array(this.frameSize));
      this.block.push(new Float32Array(this.hop));
    }
  }

  /** Append contiguous input samples (each plane has at least `frames` samples). */
  append(planes: Pcm[], frames: number): void {
    if (frames <= 0 || this.finished) return;
    this.ensureCapacity(frames);
    const offset = this.totalIn - this.bufStart;
    for (let ch = 0; ch < this.channels; ch++) {
      const plane = planes[ch];
      if (!plane) continue;
      this.buffers[ch]!.set(plane.subarray(0, frames), offset);
    }
    this.totalIn += frames;
  }

  /** Append `frames` samples of silence (gap or missing audio). */
  appendSilence(frames: number): void {
    if (frames <= 0 || this.finished) return;
    this.ensureCapacity(frames);
    const offset = this.totalIn - this.bufStart;
    for (let ch = 0; ch < this.channels; ch++) {
      this.buffers[ch]!.fill(0, offset, offset + frames);
    }
    this.totalIn += frames;
  }

  /**
   * Mark the end of the input. No more samples are appended after this call.
   * nextBlock() then flushes the remaining overlap-add tail and returns null.
   */
  markEnd(): void {
    if (this.finished) return;
    this.finished = true;
    this.targetBlocks = Math.max(0, Math.ceil(this.totalIn / (this.rate * this.hop)));
    this.flushBlocks = this.targetBlocks > 0 ? OVERLAP - 1 : 0;
  }

  /** True after markEnd(). */
  get isFinished(): boolean {
    return this.finished;
  }

  /**
   * Produce the next output block (`hop` samples per channel, at 1x speed),
   * or null when more input is needed or the stream is done.
   * The returned arrays are reused on the next call: copy before calling again.
   */
  nextBlock(): Pcm[] | null {
    if (this.finished) {
      if (this.frameIndex >= this.targetBlocks) return this.flushTail();
    } else {
      // Wait for enough input to cover the full search range and frame.
      if (this.frameIndex === 0) {
        if (this.totalIn < this.frameSize) return null;
      } else {
        const maxA = Math.round(this.nominalFor(this.frameIndex)) + this.search;
        if (this.totalIn < maxA + this.frameSize) return null;
      }
    }

    const start = this.chooseStart();
    this.addFrame(start);
    this.emitCurrentTail();

    // Raw continuation of this frame, the template for the next correlation.
    this.copyRaw(0, start + this.hop, this.template, this.corrLen);
    this.frameIndex++;
    this.compact();
    return this.block;
  }

  private nominalFor(frame: number): number {
    return frame * this.hop * this.rate;
  }

  private chooseStart(): number {
    if (this.frameIndex === 0) return 0;
    const center = Math.round(this.nominalFor(this.frameIndex));
    let minA = Math.max(0, center - this.search);
    let maxA = Math.max(minA, center + this.search);
    if (this.finished) {
      // Do not search past the end of the real input (window zero padding).
      const cap = Math.max(0, this.totalIn - 1);
      if (minA > cap) {
        minA = cap;
        maxA = cap;
      } else if (maxA > cap) {
        maxA = cap;
      }
    }

    const buf0 = this.buffers[0]!;
    const template = this.template;
    const len = this.corrLen;
    const bufStart = this.bufStart;
    const avail = this.totalIn;

    const score = (a: number): number => {
      const off = a - bufStart;
      let sum = 0;
      if (off >= 0 && a + len <= avail) {
        for (let i = 0; i < len; i++) sum += buf0[off + i]! * template[i]!;
        return sum;
      }
      // Tail: samples outside the buffer count as zero.
      const from = Math.max(0, bufStart - a);
      const to = Math.min(len, avail - a);
      for (let i = from; i < to; i++) sum += buf0[a + i - bufStart]! * template[i]!;
      return sum;
    };

    let bestA = Math.min(maxA, Math.max(minA, center));
    let bestScore = score(bestA);
    for (let a = minA; a <= maxA; a += COARSE_STEP) {
      const s = score(a);
      if (s > bestScore) {
        bestScore = s;
        bestA = a;
      }
    }
    const lo = Math.max(minA, bestA - COARSE_STEP);
    const hi = Math.min(maxA, bestA + COARSE_STEP);
    for (let a = lo; a <= hi; a++) {
      const s = score(a);
      if (s > bestScore) {
        bestScore = s;
        bestA = a;
      }
    }
    return bestA;
  }

  /** Window the input frame at `start` and add it to the output accumulator. */
  private addFrame(start: number): void {
    const frameSize = this.frameSize;
    const window = this.window;
    const bufStart = this.bufStart;
    const avail = this.totalIn;
    for (let ch = 0; ch < this.channels; ch++) {
      const buf = this.buffers[ch]!;
      const acc = this.acc[ch]!;
      const off = start - bufStart;
      if (off >= 0 && start + frameSize <= avail) {
        for (let i = 0; i < frameSize; i++) {
          acc[i]! += buf[off + i]! * window[i]!;
        }
        continue;
      }
      for (let i = 0; i < frameSize; i++) {
        const abs = start + i;
        const v = abs >= bufStart && abs < avail ? buf[abs - bufStart]! : 0;
        acc[i]! += v * window[i]!;
      }
    }
  }

  /** Copy the first `hop` samples of the accumulator to the output block and shift. */
  private emitCurrentTail(): void {
    const hop = this.hop;
    const frameSize = this.frameSize;
    for (let ch = 0; ch < this.channels; ch++) {
      const acc = this.acc[ch]!;
      this.block[ch]!.set(acc.subarray(0, hop));
      acc.copyWithin(0, hop, frameSize);
      acc.fill(0, frameSize - hop, frameSize);
    }
  }

  /** Emit the remaining overlap-add tail after all frames are done. */
  private flushTail(): Pcm[] | null {
    if (this.flushBlocks <= 0) return null;
    this.flushBlocks--;
    for (let ch = 0; ch < this.channels; ch++) {
      const acc = this.acc[ch]!;
      this.block[ch]!.set(acc.subarray(0, this.hop));
      acc.copyWithin(0, this.hop, this.frameSize);
      acc.fill(0, this.frameSize - this.hop, this.frameSize);
    }
    return this.block;
  }

  private copyRaw(channel: number, start: number, target: Float32Array, length: number): void {
    const buf = this.buffers[channel]!;
    const off = start - this.bufStart;
    const avail = this.totalIn;
    if (off >= 0 && start + length <= avail) {
      target.set(buf.subarray(off, off + length));
      return;
    }
    for (let i = 0; i < length; i++) {
      const abs = start + i;
      target[i] = abs >= this.bufStart && abs < avail ? buf[abs - this.bufStart]! : 0;
    }
  }

  private ensureCapacity(extra: number): void {
    const valid = this.totalIn - this.bufStart;
    if (valid + extra <= this.capacity) return;
    let next = Math.max(this.capacity, this.frameSize);
    while (next < valid + extra) next *= 2;
    for (let ch = 0; ch < this.channels; ch++) {
      const grown = new Float32Array(next);
      grown.set(this.buffers[ch]!.subarray(0, valid));
      this.buffers[ch] = grown;
    }
    this.capacity = next;
  }

  /** Drop input that no future frame can read. */
  private compact(): void {
    const nextNominal = this.nominalFor(this.frameIndex);
    const dropBefore = Math.min(
      this.totalIn,
      Math.max(0, Math.floor(nextNominal) - this.search - 2),
    );
    const delta = dropBefore - this.bufStart;
    if (delta < this.sampleRate / 2) return;
    const valid = this.totalIn - this.bufStart;
    const keep = valid - delta;
    for (let ch = 0; ch < this.channels; ch++) {
      const buf = this.buffers[ch]!;
      if (keep > 0) buf.copyWithin(0, delta, valid);
      // Clear the removed area so stale samples can never be read.
      buf.fill(0, Math.max(0, keep), Math.min(buf.length, keep + delta));
    }
    this.bufStart = dropBefore;
  }
}
