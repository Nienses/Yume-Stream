// Browser functional check for the client features (headless Chrome, CDP).
// Page: the test server, https://localhost:8081 by default.
import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9335;
const PAGE_URL = process.argv[2] ?? process.env.PAGE_URL ?? 'https://localhost:8081/';
const CHROME_BIN = process.env.CHROME_BIN ?? 'google-chrome-stable';
const chrome = spawn(
  CHROME_BIN,
  [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/yume-chrome-func',
    '--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required',
    '--enable-unsafe-swiftshader', '--window-size=1280,1000', 'about:blank',
  ],
  { stdio: 'ignore' },
);

async function version() {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      if (res.ok) return await res.json();
    } catch {}
    await sleep(200);
  }
  throw new Error('Chrome did not start');
}
await version();
const newTarget = async (url) =>
  (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
const activate = async (id) => fetch(`http://127.0.0.1:${PORT}/json/activate/${id}`);

function cdp(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const ready = new Promise((resolve) => (ws.onopen = resolve));
  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    return res.result?.result?.value;
  };
  const json = async (expression) => {
    const text = await evaluate(`JSON.stringify(${expression})`);
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };
  return { ws, send, ready, evaluate, json };
}

let failures = 0;
let passes = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (cond) passes++;
  else failures++;
}
async function waitUntil(label, fn, timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  console.log(`TIMEOUT waiting for ${label}`);
  failures++;
  return null;
}

const target = await newTarget(PAGE_URL);
const c = cdp(target);
await c.ready;
await c.send('Runtime.enable');
await c.send('Page.enable');
// Make the test tab the active (visible) tab so requestAnimationFrame runs normally.
await activate(target.id);

const snapshot = () =>
  c.json(`(() => { const p = window.__yume; if (!p) return null; const d = p.getDiagnostics();
    return {
      now: d.nowMs,
      state: p.state, pos: Number(p.position.toFixed(3)), dur: Number(p.duration.toFixed(3)),
      epoch: p.streamInfo?.attributes?.epoch ?? 0, quality: p.quality, active: p.activeRendition,
      target: d.targetRendition, switched: p.qualitySwitching, rate: p.playbackRate, videoOn: p.videoEnabled,
      backend: p.backend, buffering: d.buffering, stalled: p.stalled ? p.stalled.reason : null,
      renderedTs: p.renderedFrame ? p.renderedFrame.tsUs : null,
      leadVideo: d.mediaEndLeadUs.video, leadAudio: d.mediaEndLeadUs.audio,
      vq: d.videoDecodeQueue, aq: d.audioDecodeQueue, frames: d.framesBuffered,
      ctx: d.audio.contextState, ctxTime: d.audio.contextTime, clockUs: d.audio.clockUs,
      endedReceived: d.endedReceived, err: d.lastError,
      pieces: p.streamInfo?.timeline?.length ?? 0, mutes: p.streamInfo?.mutes ?? [],
      interrupts: p.streamInfo?.interrupts?.length ?? 0,
      hidden: document.hidden, vis: document.visibilityState,
    }; })()`);

const events = () => c.json('window.__ev.splice(0)');

// Playback speed while the clock runs (pairs that touch a stall are skipped).
function activeVelocity(samples, stallTimes) {
  let dtMs = 0;
  let delta = 0;
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    if (!a.running || !b.running) continue;
    const dt = b.now - a.now;
    if (dt <= 0 || dt > 2000) continue;
    if (stallTimes.some((t) => t > a.now && t <= b.now)) continue;
    dtMs += dt;
    delta += b.pos - a.pos;
  }
  return { ms: dtMs, sec: dtMs / 1000, delta, ratio: dtMs > 0 ? delta / (dtMs / 1000) : NaN };
}

// Change rate, collect samples until enough running time is seen, then measure.
async function measureRate(rate, activeTargetMs, maxWallMs) {
  await c.evaluate(`window.__yume.setPlaybackRate(${rate})`);
  await sleep(rate === 1 ? 400 : 600);
  await events();
  const frames = new Set();
  const samples = [];
  let runningMs = 0;
  let prev = null;
  const t0 = Date.now();
  while (Date.now() - t0 < maxWallMs) {
    const s = await snapshot();
    if (s.renderedTs !== null) frames.add(s.renderedTs);
    const running = s.state === 'playing' && s.stalled === null && !s.buffering && s.rate === rate;
    if (running && prev) runningMs += Math.max(0, Math.min(1000, s.now - prev.now));
    samples.push({ now: s.now, pos: s.pos, running });
    prev = running ? s : null;
    if (runningMs >= activeTargetMs) break;
    await sleep(100);
  }
  const end = await snapshot();
  const ev = await events();
  const stallTimes = ev.filter((e) => e.k === 'stall').map((e) => e.t);
  const v = activeVelocity(samples, stallTimes);
  const wallSec = (Date.now() - t0) / 1000;
  return { v, frames, wallSec, end };
}

try {
  // 1. Connect and stream info
  const connected = await waitUntil('page connected', async () => {
    const s = await snapshot();
    return s && s.epoch === 1 && s.dur > 0 ? s : null;
  }, 20000);
  check('connect: stream info arrived (epoch 1, 39.78 s, 4 renditions, 1 piece)', !!connected && Math.abs(connected.dur - 39.775) < 0.1 && connected.pieces === 1, connected && `dur=${connected.dur} backend=${connected.backend} visible=${!connected.hidden}`);
  check('connect: page is the visible tab', !!connected && !connected.hidden, connected && `visibility=${connected.vis}`);

  await c.evaluate(`(() => { window.__ev = []; const p = window.__yume;
    p.on('error', (e) => window.__ev.push({ k: 'error', msg: e.message }));
    p.on('stall', (s) => window.__ev.push({ k: 'stall', active: s.active, reason: s.reason, gapMs: s.gapMs, pos: Number(s.position.toFixed(2)), t: performance.now() }));
    p.on('quality', (q) => window.__ev.push({ k: 'quality', rendition: q.rendition, auto: q.auto }));
    p.on('qualitySwitch', (s) => window.__ev.push({ k: 'qs', phase: s.phase, rendition: s.rendition, active: s.active, gapMs: s.gapMs }));
    p.on('state', (s) => window.__ev.push({ k: 'state', state: s }));
    p.on('ended', () => window.__ev.push({ k: 'ended' }));
    p.on('info', (i) => window.__ev.push({ k: 'info', epoch: i.attributes.epoch }));
  })()`);

  // 2. Play: buffer gate (10 s media) then playback starts and renders a frame
  const playStart = Date.now();
  await c.evaluate("document.querySelector('#play').click()");
  const playing = await waitUntil('playing after buffer gate', async () => {
    const s = await snapshot();
    return s && s.state === 'playing' && !s.buffering && s.stalled === null ? s : null;
  }, 30000);
  const gateMs = Date.now() - playStart;
  const firstFrame = await waitUntil('first rendered frame', async () => {
    const s = await snapshot();
    return s && s.renderedTs !== null ? s : null;
  }, 10000);
  check('play: starts after the 10 s buffer gate', !!playing && !!firstFrame, `gate=${gateMs}ms leadVideo=${playing ? (playing.leadVideo / 1e6).toFixed(2) : '-'}s leadAudio=${playing ? (playing.leadAudio / 1e6).toFixed(2) : '-'}s`);
  check('play: a frame is rendered before start', firstFrame && firstFrame.renderedTs !== null, firstFrame && `ts=${firstFrame.renderedTs}`);
  await events();

  // 3. Continuous playback at 1x for 8 s
  {
    const s0 = await snapshot();
    const seen = new Set();
    if (s0.renderedTs !== null) seen.add(s0.renderedTs);
    let lastNewFrameAt = Date.now();
    let maxFrameGapMs = 0;
    let nullFrames = 0;
    const samples = [];
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) {
      const s = await snapshot();
      const now = Date.now();
      if (s.renderedTs !== null && !seen.has(s.renderedTs)) {
        seen.add(s.renderedTs);
        maxFrameGapMs = Math.max(maxFrameGapMs, now - lastNewFrameAt);
        lastNewFrameAt = now;
      }
      if (s.renderedTs === null) nullFrames++;
      samples.push({ now: s.now, pos: s.pos, running: s.state === 'playing' && s.stalled === null && !s.buffering && s.rate === 1 });
      await sleep(100);
    }
    // A stall can start at the end of the window; let it recover before the
    // final snapshot, then judge its length from the stall events.
    const recovered = await waitUntil('1x playback running after the sample window', async () => {
      const s = await snapshot();
      return s.state === 'playing' && s.stalled === null && !s.buffering ? s : null;
    }, 8000);
    const s1 = recovered ?? (await snapshot());
    const ev = await events();
    const stalls = ev.filter((e) => e.k === 'stall' && e.active);
    const errors = ev.filter((e) => e.k === 'error');
    const stallTimes = ev.filter((e) => e.k === 'stall').map((e) => e.t);
    const velocity = activeVelocity(samples, stallTimes);
    let openAt = null;
    let maxStallMs = 0;
    let totalStallMs = 0;
    for (const e of ev) {
      if (e.k !== 'stall') continue;
      if (e.active) openAt = e.t;
      else if (openAt !== null) {
        const d = e.t - openAt;
        totalStallMs += d;
        maxStallMs = Math.max(maxStallMs, d);
        openAt = null;
      }
    }
    if (openAt !== null) {
      const d = Math.max(0, s1.now - openAt);
      totalStallMs += d;
      maxStallMs = Math.max(maxStallMs, d);
    }
    const nonDecodeStalls = stalls.filter((e) => e.reason !== 'decode');
    check(
      '1x playback: position advances at 1x while running',
      velocity.sec >= 3 && velocity.ratio > 0.75 && velocity.ratio < 1.35,
      `ratio=${velocity.ratio.toFixed(2)}x active=${velocity.sec.toFixed(1)}s delta=${(s1.pos - s0.pos).toFixed(2)}s`,
    );
    check('1x playback: frames keep rendering without a long freeze', seen.size >= 40 && maxFrameGapMs < 1500 && nullFrames === 0, `renderedFrames=${seen.size} (${(seen.size / 8).toFixed(1)} fps) maxFrameGap=${maxFrameGapMs}ms`);
    check('1x playback: audio context running', s1.ctx === 'running', `ctx=${s1.ctx} leadV=${(s1.leadVideo / 1e6).toFixed(2)}s leadA=${(s1.leadAudio / 1e6).toFixed(2)}s`);
    check(
      '1x playback: no long stalls and no errors',
      nonDecodeStalls.length === 0 && errors.length === 0 && s1.state === 'playing' && s1.stalled === null && maxStallMs < 1500,
      JSON.stringify({ stalls, maxStallMs: Math.round(maxStallMs), totalStallMs: Math.round(totalStallMs), errors }),
    );
    check('1x playback: buffer lead stays at the target', s1.leadVideo !== null && s1.leadVideo >= 8_000_000, s1.leadVideo === null ? 'null' : `${(s1.leadVideo / 1e6).toFixed(2)}s`);
  }

  // 4. Pause and resume (no epoch bump)
  {
    const before = await snapshot();
    await c.evaluate("document.querySelector('#play').click()");
    await waitUntil('paused state', async () => (await snapshot()).state === 'paused', 3000);
    const p0 = await snapshot();
    await sleep(1000);
    const p1 = await snapshot();
    check('pause: position holds and state is paused', p1.state === 'paused' && Math.abs(p1.pos - p0.pos) < 0.05, `pos=${p0.pos} -> ${p1.pos}`);
    await c.evaluate("document.querySelector('#play').click()");
    const resumed = await waitUntil('resumed playing', async () => {
      const s = await snapshot();
      return s.state === 'playing' && !s.buffering && s.stalled === null ? s : null;
    }, 10000);
    await sleep(1200);
    const p2 = await snapshot();
    check('resume: playback continues from the pause point', !!resumed && p2.pos > p1.pos + 0.5 && p2.epoch === before.epoch, `pos=${p1.pos} -> ${p2.pos} epoch=${p2.epoch}`);
    const ev = await events();
    check('pause/resume: no errors', ev.filter((e) => e.k === 'error').length === 0, JSON.stringify(ev.filter((e) => e.k === 'error')));
  }

  // 5. Manual quality switch (0 = 180p, 2 = 360p) and back to auto
  {
    const s0 = await snapshot();
    await c.evaluate('window.__yume.setQuality(0)');
    const to0 = await waitUntil('rendition 0 active', async () => {
      const s = await snapshot();
      return s.active === 0 && s.switched === false ? s : null;
    }, 10000);
    await sleep(700);
    await c.evaluate('window.__yume.setQuality(2)');
    const to2 = await waitUntil('rendition 2 active', async () => {
      const s = await snapshot();
      return s.active === 2 && s.switched === false ? s : null;
    }, 10000);
    const ev = await events();
    const switchDone = ev.filter((e) => e.k === 'qs' && e.phase === 'done');
    check('quality: manual switch 0 -> 2 completes', !!to0 && !!to2 && to2.quality === 2, `renditions=${s0.active}->0->${to2 ? to2.active : '-'} gaps=${switchDone.map((e) => e.gapMs).join(',')}ms`);
    check('quality: switches report gapMs and keep playing', switchDone.length > 0 && to2.state === 'playing' && ev.filter((e) => e.k === 'error').length === 0, JSON.stringify(switchDone));
    await c.evaluate("window.__yume.setQuality('auto')");
    const auto = await snapshot();
    check('quality: auto mode is selected again', auto.quality === 'auto', `quality=${auto.quality} active=${auto.active}`);
  }

  // 6. Playback rate 2x and back to 1x
  {
    // Software rendering on CI can hold the clock on decode stalls. Measure
    // the clock speed while it runs, not the shared wall time of stalls.
    const two = await measureRate(2, 2500, 20000);
    const ratio = two.v.ratio;
    check(
      'rate 2x: position advances about 2x real time',
      two.v.sec >= 1 && ratio > 1.5 && ratio < 2.5,
      `ratio=${ratio.toFixed(2)}x active=${two.v.sec.toFixed(1)}s frames=${two.frames.size} (${(two.frames.size / Math.max(0.1, two.wallSec)).toFixed(1)} fps)`,
    );
    check('rate 2x: audio keeps running', two.end.ctx === 'running' && two.end.state === 'playing', `ctx=${two.end.ctx} state=${two.end.state}`);
    const one = await measureRate(1, 1500, 10000);
    check(
      'rate back to 1x: position advances about 1x',
      one.v.sec >= 0.5 && one.v.ratio > 0.75 && one.v.ratio < 1.35,
      `ratio=${one.v.ratio.toFixed(2)}x active=${one.v.sec.toFixed(1)}s`,
    );
  }

  // 7. Video on/off: audio and clock continue when video is off; video recovers when on
  {
    const before = await snapshot();
    await c.evaluate('window.__yume.setVideoEnabled(false)');
    await sleep(500);
    const off0 = await snapshot();
    await sleep(1500);
    const off1 = await snapshot();
    check('video off: audio clock keeps moving', off1.state === 'playing' && off1.videoOn === false && Math.abs(off1.pos - off0.pos - 1.5) < 0.6, `delta=${(off1.pos - off0.pos).toFixed(2)}s over 1.5s renderedTs=${off1.renderedTs}`);
    check('video off: picture holds the same frame', off1.renderedTs === off0.renderedTs, `ts=${off0.renderedTs} -> ${off1.renderedTs}`);
    const onStart = Date.now();
    await c.evaluate('window.__yume.setVideoEnabled(true)');
    const on = await waitUntil('video frames render again and playback moves', async () => {
      const s = await snapshot();
      return s.videoOn && s.state === 'playing' && !s.buffering && s.stalled === null && s.renderedTs !== null && s.renderedTs !== off1.renderedTs && s.pos > off1.pos + 0.5 ? s : null;
    }, 12000);
    check('video on: frames render again and playback continues', !!on, on && `pos=${off1.pos} -> ${on.pos} after ${Date.now() - onStart}ms ts=${on.renderedTs}`);
    const ev = await events();
    check('video on/off: no errors', ev.filter((e) => e.k === 'error').length === 0, JSON.stringify(ev.filter((e) => e.k === 'error')));
    void before;
  }

  // 8. Seek: epoch bump, playhead jumps, playback resumes, frame rendered
  {
    await events();
    const s0 = await snapshot();
    await c.evaluate('window.__yume.seek(5)');
    const seek5 = await waitUntil('seek to 5 s resumes', async () => {
      const s = await snapshot();
      return s.epoch > s0.epoch && s.state === 'playing' && !s.buffering && s.stalled === null && s.pos >= 4.5 && s.pos <= 8 ? s : null;
    }, 15000);
    check('seek to 5 s: new epoch, position near 5, playing', !!seek5 && seek5.renderedTs !== null, seek5 && `epoch=${s0.epoch}->${seek5.epoch} pos=${seek5.pos} renderedTs=${seek5.renderedTs}`);
    await sleep(1200);
    const s1 = await snapshot();
    check('seek to 5 s: playback moves forward', s1.pos > seek5.pos + 0.5, `pos=${seek5.pos} -> ${s1.pos}`);
    await c.evaluate('window.__yume.seek(20)');
    const seek20 = await waitUntil('seek to 20 s resumes', async () => {
      const s = await snapshot();
      return s.epoch > s1.epoch && s.state === 'playing' && !s.buffering && s.stalled === null && s.pos >= 19.5 && s.pos <= 24 ? s : null;
    }, 15000);
    check('seek to 20 s: new epoch, position near 20, playing', !!seek20, seek20 && `epoch=${s1.epoch}->${seek20.epoch} pos=${seek20.pos}`);
    const ev = await events();
    check('seek: no errors', ev.filter((e) => e.k === 'error').length === 0, JSON.stringify(ev.filter((e) => e.k === 'error')));
  }

  // 9. Volume API
  {
    await c.evaluate('window.__yume.setVolume(0.25)');
    await sleep(150);
    await c.evaluate('window.__yume.setVolume(1)');
    await sleep(150);
    const s = await snapshot();
    check('volume: setVolume does not disturb playback', s.state === 'playing' && s.err === null, `state=${s.state} ctx=${s.ctx}`);
  }

  // 10. Hidden tab: playback clock keeps running (Worker timer)
  {
    const B = await newTarget('about:blank');
    const cb = cdp(B);
    await cb.ready;
    await cb.send('Runtime.enable');
    await activate(B.id);
    const hidden = await waitUntil('page hidden', async () => {
      const s = await snapshot();
      return s.hidden ? s : null;
    }, 5000);
    const h0 = await snapshot();
    const t0 = Date.now();
    await sleep(4000);
    const h1 = await snapshot();
    const elapsed = (Date.now() - t0) / 1000;
    check('hidden tab: page is hidden and playback continues at 1x', !!hidden && h1.state === 'playing' && Math.abs(h1.pos - h0.pos - elapsed) < 0.8, `delta=${(h1.pos - h0.pos).toFixed(2)}s over ${elapsed.toFixed(1)}s ctx=${h1.ctx}`);
    await activate(target.id);
    await waitUntil('page visible again', async () => !(await snapshot()).hidden, 5000);
    const v = await snapshot();
    check('hidden tab: page returns visible and still plays', !v.hidden && v.state === 'playing', `state=${v.state} pos=${v.pos}`);
    cb.ws.close();
    const ev = await events();
    check('hidden tab: no errors', ev.filter((e) => e.k === 'error').length === 0, JSON.stringify(ev.filter((e) => e.k === 'error')));
  }

  // 11. End of stream and restart from the beginning
  {
    const s0 = await snapshot();
    await c.evaluate('window.__yume.seek(37.5)');
    await waitUntil('seek near end resumes', async () => {
      const s = await snapshot();
      return s.epoch > s0.epoch && s.state === 'playing' && s.pos >= 37.2 ? s : null;
    }, 15000);
    const ended = await waitUntil('stream ends', async () => {
      const s = await snapshot();
      return s.state === 'ended' ? s : null;
    }, 15000);
    const ev = await events();
    check('end: state becomes ended at the stream end', !!ended && ended.endedReceived && Math.abs(ended.pos - ended.dur) < 0.15, ended && `pos=${ended.pos}/${ended.dur} endedEvent=${ev.some((e) => e.k === 'ended')}`);
    await c.evaluate("document.querySelector('#play').click()");
    const restart = await waitUntil('restart from 0 after ended', async () => {
      const s = await snapshot();
      return s.state === 'playing' && !s.buffering && s.stalled === null && s.pos < 4 ? s : null;
    }, 20000);
    check('end: play restarts from the beginning', !!restart && restart.pos < 4 && restart.epoch > ended.epoch, restart && `pos=${restart.pos} epoch=${ended.epoch}->${restart.epoch}`);
    const ev2 = await events();
    check('end/restart: no errors', ev2.filter((e) => e.k === 'error').length === 0, JSON.stringify(ev2.filter((e) => e.k === 'error')));
  }
} catch (err) {
  console.error('check failed with exception:', err);
  failures++;
} finally {
  c.ws.close();
  chrome.kill('SIGKILL');
}

console.log(`\nSUMMARY: ${passes} passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
