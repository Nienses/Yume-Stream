// Browser check for mid-stream interrupts (headless Chrome, CDP).
import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9334;
const PAGE_URL = process.argv[2] ?? process.env.PAGE_URL ?? 'https://localhost:8081/';
const CHROME_BIN = process.env.CHROME_BIN ?? 'google-chrome-stable';
const chrome = spawn(
  CHROME_BIN,
  [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/yume-chrome-step4',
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
const target = await (
  await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(PAGE_URL)}`, { method: 'PUT' })
).json();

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
await new Promise((resolve) => (ws.onopen = resolve));
await send('Runtime.enable');
await send('Page.enable');

const evaluate = async (expression) => {
  const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return res.result?.result?.value;
};
const evalJson = async (expression) => {
  const text = await evaluate(`JSON.stringify(${expression})`);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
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

const stateSnap = () =>
  evalJson(`(() => { const p = window.__yume; if (!p) return null; const d = p.getDiagnostics(); return {
    state: p.state, pos: Number(p.position.toFixed(2)), dur: Number(p.duration.toFixed(2)),
    epoch: p.streamInfo?.attributes?.epoch ?? 0, buffering: d.buffering, stalled: p.stalled ? p.stalled.reason : null,
    pieces: p.streamInfo?.timeline?.length ?? 0, mutes: p.streamInfo?.mutes ?? [],
    interrupts: p.streamInfo?.interrupts?.length ?? 0, err: d.lastError,
    renderedTs: p.renderedFrame ? p.renderedFrame.tsUs : null, infoEvents: window.__infoEvents ?? 0,
  }; })()`);

const newEvents = () => evalJson('window.__ev.splice(0)');

try {
  await waitUntil('page connected', async () => (await evaluate('!!window.__yume && window.__yume.streamInfo !== null')) === true, 20000);
  await evaluate(`(() => { window.__ev = []; window.__infoEvents = 0; const p = window.__yume;
    p.on('error', (e) => window.__ev.push({ k: 'error', msg: e.message }));
    p.on('stall', (s) => window.__ev.push({ k: 'stall', active: s.active, reason: s.reason, pos: Number(s.position.toFixed(2)) }));
    p.on('interrupt', (i) => window.__ev.push({ k: 'interrupt', id: i.id, scope: i.scope, status: i.status, type: i.instruction.type, outputTime: i.outputTime }));
    p.on('info', () => { window.__infoEvents++; window.__ev.push({ k: 'info' }); });
  })()`);

  await evaluate("document.querySelector('#play').click()");
  const first = await waitUntil('first playback', async () => {
    const s = await stateSnap();
    return s && s.state === 'playing' && !s.buffering && s.pos > 0.3 ? s : null;
  }, 30000);
  check('playback starts with buffer gate', !!first, first && `pos=${first.pos}`);
  await newEvents();

  // ---- 1. Late video mute: no seek back, no re-buffer; applies after the buffered media ----
  {
    const s0 = await stateSnap();
    const p0 = s0.pos;
    const requested = { from: Math.round((p0 + 0.5) * 100) / 100, to: Math.round((p0 + 2.5) * 100) / 100 };
    await evaluate(
      `window.__yume.applySchedule([{ type: 'mute', track: 'video', sourceId: 'main', from: ${requested.from}, to: ${requested.to} }], { replace: true })`,
    );
    const plan = await waitUntil('plan update for late mute', async () => {
      const s = await stateSnap();
      return s && s.epoch > s0.epoch && s.mutes.some((m) => m.track === 'video') ? s : null;
    }, 8000);
    check('late mute sends plan update without reset', !!plan && plan.infoEvents >= 1);
    const mute = plan ? plan.mutes.find((m) => m.track === 'video') : null;
    check(
      'late mute moved to the send frontier (ahead of the playhead)',
      mute && mute.start > requested.from + 5 && Math.abs(mute.end - mute.start - 2) < 0.05,
      mute && `muted ${mute.start.toFixed(2)}..${mute.end.toFixed(2)} (requested ${requested.from})`,
    );
    // Give it a moment: the player must keep playing at the same position (no jump back, no buffering).
    const after = await waitUntil('late mute playback advances', async () => {
      const s = await stateSnap();
      return s && s.state === 'playing' && !s.buffering && s.pos > p0 + 0.5 ? s : null;
    }, 10000) ?? (await stateSnap());
    const firstEvents = await newEvents();
    const interruptStalls = firstEvents.filter((e) => e.k === 'stall' && e.reason !== 'decode');
    const firstErrors = firstEvents.filter((e) => e.k === 'error');
    check('position keeps moving forward (no seek back)', after.pos > p0 + 0.5, `before=${p0} after=${after.pos}`);
    check('late interrupt causes no non-decode stall', interruptStalls.length === 0 && after.buffering === false && after.state === 'playing', JSON.stringify(firstEvents));
    check('late interrupt causes no error', firstErrors.length === 0, JSON.stringify(firstErrors));

    // Wait until playback reaches the muted range. There must be no stall on the way.
    let heldTs = null;
    let videoHeld = true;
    let mutedOk = true;
    let resumed = false;
    let monotonic = true;
    let lastPos = after.pos;
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline && mute) {
      const s = await stateSnap();
      if (!s) break;
      if (s.pos < lastPos - 0.05) monotonic = false;
      lastPos = s.pos;
      if (s.pos >= mute.start + 0.2 && s.pos < mute.end - 0.15) {
        if (s.state !== 'playing' || (s.stalled !== null && s.stalled !== 'decode')) mutedOk = false;
        if (heldTs === null) heldTs = s.renderedTs;
        else if (s.renderedTs !== heldTs) videoHeld = false;
      }
      if (s.pos >= mute.end + 0.3) {
        if (s.renderedTs !== null && s.renderedTs !== heldTs) resumed = true;
        if (resumed) break;
      }
      await sleep(100);
    }
    const waitEvents = await newEvents();
    const stalls = waitEvents.filter((e) => e.k === 'stall');
    const badStalls = stalls.filter((e) => e.reason !== 'decode');
    const errors = waitEvents.filter((e) => e.k === 'error');
    check('picture holds the last frame during the muted range', mutedOk && videoHeld && heldTs !== null, `heldTs=${heldTs}`);
    check('picture resumes after the muted range', resumed);
    check('no non-decode stall while waiting for the late interrupt', badStalls.length === 0, JSON.stringify(stalls));
    check('no error while waiting for the late interrupt', errors.length === 0, JSON.stringify(errors));
    check('position stayed monotonic (no jumps)', monotonic);
  }

  // ---- 2. Late insert: duration updates at once, playback does not reset ----
  {
    const s0 = await stateSnap();
    const p0 = s0.pos;
    await evaluate(
      `window.__yume.applySchedule([{ type: 'insert', at: ${Math.round((p0 + 0.5) * 100) / 100}, sourceId: 'clip', in: 0, out: 2 }], { replace: true })`,
    );
    const plan = await waitUntil('plan update for late insert', async () => {
      const s = await stateSnap();
      return s && s.epoch > s0.epoch && s.pieces === 3 && Math.abs(s.dur - 41.77) < 0.1 ? s : null;
    }, 8000);
    const piece = plan ? plan.pieces : 0;
    check('late insert updates duration and timeline pieces', !!plan && piece === 3, plan && `dur=${plan.dur} pieces=${plan.pieces}`);
    const after = await waitUntil('late insert playback advances', async () => {
      const s = await stateSnap();
      return s && s.state === 'playing' && !s.buffering && s.pos > p0 + 0.4 ? s : null;
    }, 10000) ?? (await stateSnap());
    const ev = await newEvents();
    const stalls = ev.filter((e) => e.k === 'stall');
    const badStalls = stalls.filter((e) => e.reason !== 'decode');
    const errors = ev.filter((e) => e.k === 'error');
    check('late insert keeps playing forward without reset', after.state === 'playing' && !after.buffering && after.pos > p0 + 0.4, `before=${p0} after=${after.pos}`);
    check('late insert causes no non-decode stall or error', badStalls.length === 0 && errors.length === 0, JSON.stringify({ stalls, errors }));
    // A future instruction stays pending; clear removes it without a reset.
    await new Promise((r) => setTimeout(r, 400));
    await evaluate(
      `window.__yume.applySchedule([{ type: 'mute', track: 'audio', sourceId: 'main', from: 30, to: 32 }], { replace: false })`,
    );
    const pending = await waitUntil('future mute plan update', async () => {
      const s = await stateSnap();
      return s && s.mutes.some((m) => m.track === 'audio' && Math.abs(m.start - 32) < 0.05) ? s : null;
    }, 8000);
    check('future mute stays pending (output 32 after the insert)', !!pending);
    await evaluate(`window.__yume.applySchedule([], { replace: true })`);
    const clearedPlan = await waitUntil('clear plan update', async () => {
      const s = await stateSnap();
      return s && !s.mutes.some((m) => m.track === 'audio' && Math.abs(m.start - 32) < 0.05) ? s : null;
    }, 8000);
    const cleared = await waitUntil('clear playback running', async () => {
      const s = await stateSnap();
      return s && s.state === 'playing' && !s.buffering && s.stalled === null ? s : null;
    }, 10000) ?? clearedPlan;
    check('clear removes the pending future mute without reset', !!clearedPlan && !!cleared && cleared.state === 'playing' && !cleared.buffering, cleared && `pos=${cleared.pos}`);
    const clearEvents = await newEvents();
    const clearBad = clearEvents.filter((e) => e.k === 'error' || (e.k === 'stall' && e.reason !== 'decode'));
    check('clear causes no non-decode stall or error', clearBad.length === 0, JSON.stringify(clearEvents));
  }

  const finalEvents = await newEvents();
  check('no client errors during interrupt tests', finalEvents.filter((e) => e.k === 'error').length === 0, JSON.stringify(finalEvents));
} catch (err) {
  console.error('check failed with exception:', err);
  failures++;
} finally {
  ws.close();
  chrome.kill('SIGKILL');
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
