// Audio WSOLA time stretch check: pitch, stereo, streaming and silence.
import { WsolaStretcher } from '../../packages/client/dist/stretch.js';

function makeSine(sr, freq, seconds, amplitude = 0.8, phase = 0) {
  const n = Math.round(sr * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amplitude * Math.sin(2 * Math.PI * freq * (i / sr) + phase);
  return out;
}

function freqByZeroCrossings(samples, sr) {
  // Count upward zero crossings in the middle part.
  const from = Math.floor(samples.length * 0.25);
  const to = Math.floor(samples.length * 0.75);
  let crossings = 0;
  let first = -1;
  let last = -1;
  for (let i = from + 1; i < to; i++) {
    if (samples[i - 1] < 0 && samples[i] >= 0) {
      const frac = -samples[i - 1] / (samples[i] - samples[i - 1]);
      const at = i - 1 + frac;
      if (first < 0) first = at;
      else {
        crossings++;
        last = at;
      }
    }
  }
  if (crossings < 2) return NaN;
  return (crossings * sr) / (last - first);
}

function stretch(input, sr, channels, rate, chunkFrames = 960) {
  const st = new WsolaStretcher(sr, channels, rate);
  const blocks = [];
  let fed = 0;
  let block;
  for (;;) {
    // Feed more input if available, then drain all ready blocks.
    if (fed < input[0].length) {
      const n = Math.min(chunkFrames, input[0].length - fed);
      const planes = input.map((p) => p.subarray(fed, fed + n));
      st.append(planes, n);
      fed += n;
    }
    while ((block = st.nextBlock())) {
      blocks.push(block.map((p) => p.slice()));
    }
    if (fed >= input[0].length) {
      if (!st.isFinished) st.markEnd();
      else if (!block) break;
    }
    if (blocks.length > 100000) throw new Error('too many blocks');
  }
  // Concatenate blocks per channel.
  const total = blocks.length * st.hop;
  const out = input.map(() => new Float32Array(total));
  for (let b = 0; b < blocks.length; b++) {
    for (let ch = 0; ch < input.length; ch++) {
      out[ch].set(blocks[b][ch], b * st.hop);
    }
  }
  return { out, hop: st.hop, blocks: blocks.length };
}

let failed = 0;
function check(name, cond, detail) {
  if (cond) console.log(`PASS ${name}${detail ? ' (' + detail + ')' : ''}`);
  else {
    console.log(`FAIL ${name}${detail ? ' (' + detail + ')' : ''}`);
    failed++;
  }
}

const SR = 48000;
for (const rate of [0.5, 1.25, 1.5, 2, 3, 4]) {
  const input = [makeSine(SR, 440, 1, 0.8)];
  const t0 = performance.now();
  const { out, hop, blocks } = stretch(input, SR, 1, rate);
  const ms = performance.now() - t0;
  const expectedSeconds = 1 / rate + 0.04; // + 2 flush blocks
  const seconds = out[0].length / SR;
  const freq = freqByZeroCrossings(out[0], SR);
  let peak = 0;
  for (let i = 0; i < out[0].length; i++) peak = Math.max(peak, Math.abs(out[0][i]));
  check(
    `rate ${rate}: duration`,
    Math.abs(seconds - expectedSeconds) < 0.05,
    `${seconds.toFixed(3)}s (expected ~${expectedSeconds.toFixed(3)}s, ${blocks} blocks, hop ${hop}, ${ms.toFixed(1)}ms)`,
  );
  check(`rate ${rate}: pitch 440Hz`, Math.abs(freq - 440) < 12, `${freq.toFixed(1)}Hz`);
  check(`rate ${rate}: level sane`, peak > 0.5 && peak < 1.2, `peak ${peak.toFixed(2)}`);
}

// Stereo: two different tones stay in their own channels.
{
  const left = makeSine(SR, 330, 1, 0.6);
  const right = makeSine(SR, 660, 1, 0.6);
  const { out } = stretch([left, right], SR, 2, 1.5);
  const fl = freqByZeroCrossings(out[0], SR);
  const fr = freqByZeroCrossings(out[1], SR);
  check('stereo left 330Hz', Math.abs(fl - 330) < 12, `${fl.toFixed(1)}Hz`);
  check('stereo right 660Hz', Math.abs(fr - 660) < 12, `${fr.toFixed(1)}Hz`);
}

// Streaming: nextBlock returns null until enough input has arrived.
{
  const st = new WsolaStretcher(SR, 1, 2);
  const input = makeSine(SR, 440, 1, 0.8);
  let produced = 0;
  check('streaming needs input', st.nextBlock() === null);
  st.append([input.subarray(0, 960)], 960);
  check('streaming waits for frame', st.nextBlock() === null);
  st.append([input.subarray(960, 48000)], 48000 - 960);
  for (;;) {
    const b = st.nextBlock();
    if (!b) break;
    produced++;
  }
  check('streaming produced blocks', produced > 5, `${produced} blocks`);
  st.markEnd();
  let tail = 0;
  while (st.nextBlock()) tail++;
  check('streaming flushes tail', tail >= 1 && st.nextBlock() === null, `${tail} tail blocks`);
}

// Silence and empty input.
{
  const st = new WsolaStretcher(SR, 2, 1.5);
  st.appendSilence(4800);
  st.markEnd();
  let blocks = 0;
  let b;
  while ((b = st.nextBlock())) {
    for (const p of b) {
      for (let i = 0; i < p.length; i++) {
        if (!Number.isFinite(p[i]) || p[i] !== 0) {
          check('silence stays silent', false);
          break;
        }
      }
    }
    blocks++;
  }
  check('silence blocks', blocks > 0, `${blocks} blocks`);
  const empty = new WsolaStretcher(SR, 1, 2);
  empty.markEnd();
  check('empty input yields null', empty.nextBlock() === null);
}

// No NaN and no huge jumps on a mixed signal.
{
  const input = [new Float32Array(SR * 2)];
  for (let i = 0; i < input[0].length; i++) {
    const t = i / SR;
    input[0][i] = 0.4 * Math.sin(2 * Math.PI * 220 * t) + 0.3 * Math.sin(2 * Math.PI * 660 * t);
  }
  const { out } = stretch(input, SR, 1, 1.75);
  let bad = 0;
  let maxDelta = 0;
  for (let i = 0; i < out[0].length; i++) {
    if (!Number.isFinite(out[0][i])) bad++;
    if (i > 0) maxDelta = Math.max(maxDelta, Math.abs(out[0][i] - out[0][i - 1]));
  }
  check('mixed signal finite', bad === 0);
  check('mixed signal no big jumps', maxDelta < 0.6, `max delta ${maxDelta.toFixed(3)}`);
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
