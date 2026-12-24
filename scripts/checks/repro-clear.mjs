// Regression check: late video mute, then clear (replace:true) before the playhead reaches it.
import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9336;
const PAGE_URL = process.argv[2] ?? process.env.PAGE_URL ?? 'https://localhost:8081/';
const CHROME_BIN = process.env.CHROME_BIN ?? 'google-chrome-stable';
const chrome = spawn(
  CHROME_BIN,
  [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/yume-chrome-repro',
    '--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required',
    '--enable-unsafe-swiftshader', '--window-size=1280,1000', 'about:blank',
  ],
  { stdio: 'ignore' },
);
for (let i = 0; i < 50; i++) {
  try {
    if ((await fetch(`http://127.0.0.1:${PORT}/json/version`)).ok) break;
  } catch {}
  await sleep(200);
}
const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(PAGE_URL)}`, { method: 'PUT' })).json();
await fetch(`http://127.0.0.1:${PORT}/json/activate/${target.id}`);
const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
};
const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
await new Promise((r) => (ws.onopen = r));
await send('Runtime.enable');
const evaluate = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;
const json = async (expr) => { const t = await evaluate(`JSON.stringify(${expr})`); return t ? JSON.parse(t) : null; };

let connected = false;
for (let i = 0; i < 200; i++) {
  if (await evaluate('!!(window.__yume && window.__yume.streamInfo)')) { connected = true; break; }
  await sleep(100);
}
if (!connected) { console.log('no connect'); chrome.kill('SIGKILL'); process.exit(1); }
await evaluate(`(() => { window.__ev = []; const p = window.__yume;
  p.on('error', (e) => __ev.push({ t: performance.now(), k: 'error', msg: e.message }));
  p.on('stall', (s) => __ev.push({ t: performance.now(), k: 'stall', active: s.active, reason: s.reason, pos: Number(s.position.toFixed(2)), detail: s.detail }));
})()`);

await evaluate("document.querySelector('#play').click()");
for (let i = 0; i < 300; i++) {
  const st = await json('(() => { const p = window.__yume; return { st: p.state, b: p.getDiagnostics().buffering, pos: p.position }; })()');
  if (st.st === 'playing' && !st.b) break;
  await sleep(100);
}
await sleep(1000);
await evaluate('window.__ev.length = 0');
const p0 = await evaluate('window.__yume.position');
const from = Math.round((p0 + 0.5) * 100) / 100;
const to = Math.round((p0 + 2.5) * 100) / 100;
console.log(`scheduling late video mute requested ${from}..${to} at pos ${p0.toFixed(2)}`);
await evaluate(`window.__yume.applySchedule([{ type: 'mute', track: 'video', sourceId: 'main', from: ${from}, to: ${to} }], { replace: true })`);
await sleep(500);
const s1 = await json(`(() => { const p = window.__yume; const d = p.getDiagnostics(); return { pos: Number(p.position.toFixed(2)), epoch: p.streamInfo.attributes.epoch, mutes: p.streamInfo.mutes, leadV: d.mediaEndLeadUs.video, renderedTs: p.renderedFrame?.tsUs ?? null, frames: d.framesBuffered }; })()`);
console.log('after mute plan:', JSON.stringify(s1));
const mute = s1.mutes.find((m) => m.track === 'video');

// Wait until the server has sent video past the mute range, so the buffered
// video really has the gap from the mute before we clear it. On a slow
// machine the video pump can lag behind the audio pump and the frontier.
let s2 = null;
for (let i = 0; i < 300; i++) {
  s2 = await json(`(() => { const p = window.__yume; const d = p.getDiagnostics(); return { pos: Number(p.position.toFixed(2)), epoch: p.streamInfo.attributes.epoch, mutes: p.streamInfo.mutes, leadV: d.mediaEndLeadUs.video, renderedTs: p.renderedFrame?.tsUs ?? null, frames: d.framesBuffered }; })()`);
  if (mute && s2 && s2.pos + (s2.leadV ?? 0) / 1e6 > mute.end + 0.2) break;
  await sleep(100);
}
console.log('before clear:', JSON.stringify(s2));

// Clear all session instructions (replace:true) before the playhead reaches the muted range.
await evaluate(`window.__yume.applySchedule([], { replace: true })`);
let s3 = null;
for (let i = 0; i < 50; i++) {
  s3 = await json(`(() => { const p = window.__yume; const d = p.getDiagnostics(); return { pos: Number(p.position.toFixed(2)), epoch: p.streamInfo.attributes.epoch, mutes: p.streamInfo.mutes, leadV: d.mediaEndLeadUs.video, renderedTs: p.renderedFrame?.tsUs ?? null, frames: d.framesBuffered, q: d.videoDecodeQueue }; })()`);
  if (s3 && s2 && s3.epoch > s2.epoch) break;
  await sleep(100);
}
console.log('after clear:', JSON.stringify(s3));

// Watch until the playhead passes the muted range.
let lastLog = 0;
let stalledAt = null;
let passed = false;
let lastState = null;
for (let i = 0; i < 300; i++) {
  const st = await json(`(() => { const p = window.__yume; const d = p.getDiagnostics(); return { state: p.state, pos: Number(p.position.toFixed(2)), epoch: p.streamInfo.attributes.epoch, mutes: p.streamInfo.mutes, stalled: p.stalled ? { reason: p.stalled.reason, pos: Number(p.stalled.position.toFixed(2)), detail: p.stalled.detail } : null, renderedTs: p.renderedFrame?.tsUs ?? null, frames: d.framesBuffered, q: d.videoDecodeQueue }; })()`);
  lastState = st.state;
  const t = Date.now();
  if (t - lastLog > 1000) {
    console.log(`t+${i * 100}ms`, JSON.stringify(st));
    lastLog = t;
  }
  if (st.stalled && st.stalled.reason !== 'decode' && !stalledAt) stalledAt = st;
  if (mute && st.pos > mute.end + 1) {
    passed = true;
    console.log('passed the mute range');
    break;
  }
  await sleep(100);
}
const ev = await json('window.__ev');
console.log('events:', JSON.stringify(ev));
console.log('stalled:', JSON.stringify(stalledAt));
const errors = ev.filter((e) => e.k === 'error');
const badStalls = ev.filter((e) => e.k === 'stall' && e.reason !== 'decode');
const checks = [
  ['buffered video mute is kept after clear', !!mute && !!s3 && s3.mutes.some((m) => m.track === 'video')],
  ['playhead passes the muted range', passed],
  ['playback stays running', lastState === 'playing'],
  ['no non-decode stall during the mute and clear', badStalls.length === 0 && stalledAt === null],
  ['no client errors', errors.length === 0],
];
let failures = 0;
for (const [label, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
  if (!ok) failures++;
}
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`);
ws.close();
chrome.kill('SIGKILL');
process.exit(failures === 0 ? 0 : 1);
