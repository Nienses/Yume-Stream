// Browser check for Step 5 subtitles (headless Chrome, CDP).
// Page: the test server, https://localhost:8081/ by default.
import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9340;
const PAGE_URL = process.argv[2] ?? process.env.PAGE_URL ?? 'https://localhost:8081/';
const CHROME_BIN = process.env.CHROME_BIN ?? 'google-chrome-stable';
const chrome = spawn(
  CHROME_BIN,
  [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    `--remote-debugging-port=${PORT}`, '--user-data-dir=/tmp/yume-chrome-s5',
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
    if (res.result?.exceptionDetails) {
      console.log('EVAL ERROR:', res.result.exceptionDetails.text, res.result.exceptionDetails.exception?.description ?? '');
      return undefined;
    }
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
await activate(target.id);

await waitUntil('page player', async () => await c.evaluate('!!window.__yume'), 20000);
await c.evaluate(`(() => {
  const p = window.__yume;
  window.__s5 = { cues: [], tracks: [], errors: [] };
  p.on('cue', (e) => window.__s5.cues.push({ track: e.trackId, cues: e.cues.map((x) => x.text) }));
  p.on('subtitleTrack', (e) => window.__s5.tracks.push({ ...e }));
  p.on('error', (e) => window.__s5.errors.push(String((e && e.message) || e)));
  return true;
})()`);

const snap = () =>
  c.json(`(() => { const p = window.__yume; if (!p) return null; const d = p.getDiagnostics(); return {
    state: p.state, pos: Number(p.position.toFixed(3)), dur: Number(p.duration.toFixed(3)),
    epoch: p.streamInfo?.attributes.epoch ?? 0, backend: p.backend, buffering: d.buffering,
    active: p.activeRendition, switched: p.qualitySwitching,
    stalled: p.stalled ? p.stalled.reason : null,
    lastRender: d.lastRenderAgeMs, subtitleTrack: p.subtitleTrack, subtitleLoaded: p.subtitleTrackLoaded,
    activeCues: p.getActiveCues().map((x) => x.text),
    subtitles: p.streamInfo?.attributes.subtitles ?? [],
    pieces: p.streamInfo?.timeline?.length ?? 0, effectiveDuration: Number((p.streamInfo?.attributes.duration ?? 0).toFixed(3)),
    err: d.lastError,
    octopus: typeof window.SubtitlesOctopus === 'function',
    canvasW: document.querySelector('#video').width, canvasH: document.querySelector('#video').height,
  }; })()`);

const region = (name) =>
  c.json(`(() => {
    const c = document.querySelector('#video'); const ctx = c.getContext('2d');
    const regions = { bottom: [0.15, 0.78, 0.85, 0.98], top: [0.2, 0.02, 0.8, 0.25], mid: [0.2, 0.35, 0.8, 0.65] };
    const r = regions[${JSON.stringify(name)}];
    const x = Math.floor(c.width * r[0]), y = Math.floor(c.height * r[1]);
    const w = Math.max(1, Math.floor(c.width * (r[2] - r[0]))), h = Math.max(1, Math.floor(c.height * (r[3] - r[1])));
    const d = ctx.getImageData(x, y, w, h).data;
    let bright = 0, sum = 0, hash = 2166136261;
    for (let i = 0; i < d.length; i += 4) {
      const lum = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
      if (lum > 210) bright++;
      sum += lum;
      hash = Math.imul(hash ^ d[i], 16777619);
      hash = Math.imul(hash ^ d[i + 1], 16777619);
      hash = Math.imul(hash ^ d[i + 2], 16777619);
    }
    return { w, h, bright, sum: Math.round(sum), hash: hash >>> 0 };
  })()`);

const cues = async (id) => {
  const text =
    id === undefined
      ? await c.evaluate(`window.__yume.getSubtitleCues().then((cs) => JSON.stringify(cs))`)
      : await c.evaluate(`window.__yume.getSubtitleCues(${JSON.stringify(id)}).then((cs) => JSON.stringify(cs))`);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

async function selectViaUi(id) {
  await c.evaluate(`(() => {
    const sel = document.querySelector('#subtitles');
    sel.value = ${JSON.stringify(id ?? '')};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return sel.value;
  })()`);
}
async function waitTrack(id, timeoutMs = 10000) {
  return waitUntil(`track ${id ?? 'off'}`, async () => {
    const s = await snap();
    if (!s) return null;
    if (id === null) return s.subtitleTrack === null ? s : null;
    return s.subtitleTrack === id && s.subtitleLoaded ? s : null;
  }, timeoutMs);
}
async function seekWait(t, label) {
  const before = await snap();
  await c.evaluate(`window.__yume.seek(${t})`);
  const s = await waitUntil(label ?? `seek ${t}`, async () => {
    const x = await snap();
    if (!x || x.epoch <= (before?.epoch ?? 0)) return null;
    if (Math.abs(x.pos - t) > 0.2) return null;
    if (x.lastRender === null) return null;
    return x;
  }, 20000);
  await sleep(250);
  return s;
}
const closeEnough = (a, b, tol = 0.02) => Math.abs(a - b) <= tol;

try {
  // 1. Connect, info, subtitle track list
  const connected = await waitUntil('connected', async () => {
    const s = await snap();
    return s && s.epoch === 1 && s.dur > 39 ? s : null;
  }, 25000);
  check('connect: stream info arrived', !!connected, connected && `dur=${connected.dur} backend=${connected.backend}`);
  check(
    'info lists 3 subtitle tracks (srt, vtt, ass)',
    connected?.subtitles.length === 3 &&
      connected.subtitles[0]?.id === 'en-srt' &&
      connected.subtitles[0]?.format === 'srt' &&
      connected.subtitles[1]?.id === 'tr-vtt' &&
      connected.subtitles[1]?.format === 'vtt' &&
      connected.subtitles[2]?.id === 'en-ass' &&
      connected.subtitles[2]?.format === 'ass',
    JSON.stringify(connected?.subtitles),
  );
  const options = await c.json(`Array.from(document.querySelectorAll('#subtitles option')).map((o) => ({ value: o.value, text: o.textContent }))`);
  check(
    'page subtitle select lists Off + 3 tracks',
    options?.length === 4 && options[0]?.value === '' && options[1]?.value === 'en-srt' && options[3]?.value === 'en-ass',
    JSON.stringify(options),
  );

  await waitUntil('first frame rendered', async () => {
    const s = await snap();
    return s && s.lastRender !== null ? s : null;
  }, 20000);

  // 2. Cue API for a non-selected track (loads data without selecting)
  const srtCues = await cues('en-srt');
  check('cue API en-srt: 5 cues on the main timeline', srtCues?.length === 5, JSON.stringify(srtCues));
  check(
    'cue API en-srt: times and texts',
    srtCues &&
      closeEnough(srtCues[0].start, 0.5) && closeEnough(srtCues[0].end, 2.5) && srtCues[0].text === 'CUE1 EN SRT' &&
      closeEnough(srtCues[1].start, 2.5) && closeEnough(srtCues[1].end, 4.5) &&
      srtCues[1].text === 'CUE2 EN SRT two lines\nsecond line' &&
      closeEnough(srtCues[2].start, 4.5) && srtCues[2].text === 'CUE3 İstanbul ğüşiöç' &&
      closeEnough(srtCues[3].start, 20) && closeEnough(srtCues[3].end, 22) &&
      closeEnough(srtCues[4].start, 30) && closeEnough(srtCues[4].end, 32),
  );
  const afterCueApi = await snap();
  check('cue API does not change the selected track', afterCueApi?.subtitleTrack === null && afterCueApi?.activeCues.length === 0);

  // 3. SRT text rendering at 1.0 s (CUE1)
  await seekWait(1.0, 'seek 1.0 off');
  const base1 = { bottom: await region('bottom'), top: await region('top') };
  await selectViaUi('en-srt');
  await waitTrack('en-srt');
  await sleep(350);
  const selSrt = await snap();
  check('select en-srt: active cue is CUE1', JSON.stringify(selSrt?.activeCues) === JSON.stringify(['CUE1 EN SRT']), JSON.stringify(selSrt?.activeCues));
  const on1 = { bottom: await region('bottom'), top: await region('top') };
  check(
    'SRT draws in the bottom band (bright pixels and pixels change)',
    on1.bottom.hash !== base1.bottom.hash && on1.bottom.bright > base1.bottom.bright + 30,
    `bright ${base1.bottom.bright}->${on1.bottom.bright}`,
  );
  check('SRT does not change the top band (video frame unchanged)', on1.top.hash === base1.top.hash);

  // 4. Turn subtitles off with the select
  await selectViaUi('');
  await waitTrack(null);
  await sleep(350);
  const off1 = { bottom: await region('bottom'), top: await region('top') };
  check('turn off: canvas returns to the video-only frame', off1.bottom.hash === base1.bottom.hash && off1.top.hash === base1.top.hash);
  const offState = await snap();
  check('turn off: no active cues', offState?.activeCues.length === 0 && offState?.subtitleLoaded === false);

  // 5. Two-line SRT cue at 3.0 s
  await seekWait(3.0, 'seek 3.0 off');
  const base3 = { bottom: await region('bottom'), top: await region('top') };
  await selectViaUi('en-srt');
  await waitTrack('en-srt');
  await sleep(350);
  const at3 = await snap();
  check(
    'SRT at 3.0 s: two-line CUE2 is active',
    JSON.stringify(at3?.activeCues) === JSON.stringify(['CUE2 EN SRT two lines\nsecond line']),
    JSON.stringify(at3?.activeCues),
  );
  const on3 = { bottom: await region('bottom') };
  check('SRT two-line cue draws (bottom band differs)', on3.bottom.hash !== base3.bottom.hash && on3.bottom.bright > base3.bottom.bright + 50);

  // Cue event was emitted for CUE1 and CUE2.
  const cueEvents = await c.json('window.__s5.cues');
  check(
    'cue events carry active cue text',
    cueEvents?.some((e) => e.track === 'en-srt' && e.cues.includes('CUE1 EN SRT')) &&
      cueEvents?.some((e) => e.track === 'en-srt' && e.cues.includes('CUE2 EN SRT two lines\nsecond line')),
    `events=${cueEvents?.length}`,
  );

  // 6. Boundary 2.5 s: first cue ends (exclusive), second starts (inclusive)
  await seekWait(2.5, 'seek 2.5');
  const boundary = await snap();
  check(
    'cue boundary at 2.5 s shows only CUE2',
    JSON.stringify(boundary?.activeCues) === JSON.stringify(['CUE2 EN SRT two lines\nsecond line']),
    JSON.stringify(boundary?.activeCues),
  );

  // 7. WebVTT track
  await seekWait(5.0, 'seek 5.0');
  await selectViaUi('');
  await waitTrack(null);
  await sleep(250);
  const base5 = { bottom: await region('bottom') };
  await selectViaUi('tr-vtt');
  await waitTrack('tr-vtt');
  await sleep(350);
  const vtt5 = await snap();
  check(
    'VTT at 5.0 s: Turkish cue CUE3 is active',
    JSON.stringify(vtt5?.activeCues) === JSON.stringify(['CUE3 ĞÜŞİÖÇ']),
    JSON.stringify(vtt5?.activeCues),
  );
  const on5 = { bottom: await region('bottom') };
  check('VTT draws in the bottom band', on5.bottom.hash !== base5.bottom.hash && on5.bottom.bright > base5.bottom.bright + 30);
  await seekWait(2.5, 'seek 2.5 VTT');
  const vttMulti = await snap();
  check(
    'VTT multi-line cue',
    JSON.stringify(vttMulti?.activeCues) === JSON.stringify(['CUE2 Türkçe WebVTT\nsatır iki']),
    JSON.stringify(vttMulti?.activeCues),
  );
  const vttCues = await cues('tr-vtt');
  check(
    'cue API tr-vtt: 4 cues with times',
    vttCues?.length === 4 && closeEnough(vttCues[3].start, 20) && closeEnough(vttCues[3].end, 22) && vttCues[3].text === 'CUE4 20 saniye',
    JSON.stringify(vttCues),
  );

  // 8. ASS plain cue API does not change the selected track
  const assCues = await cues('en-ass');
  check(
    'cue API en-ass: 5 plain-text cues (tags stripped)',
    assCues?.length === 5 &&
      assCues[0].text === 'CUE1 ASS' &&
      assCues[1].text === 'CUE2 ASS top' &&
      assCues[2].text === 'CUE3 ASS ğüşiöç' &&
      assCues[3].text === 'CUE4 ASS 20s' &&
      assCues[4].text === 'CUE5 ASS 30s',
    JSON.stringify(assCues),
  );
  const selectedAfterAssCues = await snap();
  check('cue API en-ass keeps selected track', selectedAfterAssCues?.subtitleTrack === 'tr-vtt');

  // 9. ASS/SSA with SubtitlesOctopus
  await seekWait(3.0, 'seek 3.0 off for ASS');
  await selectViaUi('');
  await waitTrack(null);
  await sleep(250);
  const baseAss3 = { bottom: await region('bottom'), top: await region('top') };
  await selectViaUi('en-ass');
  await waitTrack('en-ass');
  const assState3 = await snap();
  check('select en-ass: active plain cue is CUE2', JSON.stringify(assState3?.activeCues) === JSON.stringify(['CUE2 ASS top']));
  const assTop = await waitUntil(
    'ASS top subtitle drawn',
    async () => {
      const s = await region('top');
      if (s.hash !== baseAss3.top.hash && s.bright > baseAss3.top.bright + 30) return s;
      return null;
    },
    30000,
  );
  check(
    'ASS \\an8 top cue drawn by SubtitlesOctopus',
    !!assTop,
    assTop && `bright ${baseAss3.top.bright}->${assTop.bright}, sum ${baseAss3.top.sum}->${assTop.sum}`,
  );
  const assBottom3 = await region('bottom');
  check('ASS top cue leaves the bottom band unchanged', assBottom3.hash === baseAss3.bottom.hash);
  check('SubtitlesOctopus script loaded', (await snap())?.octopus === true);

  // ASS bottom cue at 1.0 s (yellow CUE1)
  await seekWait(1.0, 'seek 1.0 ASS');
  const assBottom = await waitUntil(
    'ASS bottom subtitle drawn',
    async () => {
      const s = await region('bottom');
      if (s.hash !== base1.bottom.hash && s.bright > base1.bottom.bright + 30) return s;
      return null;
    },
    20000,
  );
  check(
    'ASS bottom cue drawn at 1.0 s',
    !!assBottom,
    assBottom && `bright ${base1.bottom.bright}->${assBottom.bright}, sum ${base1.bottom.sum}->${assBottom.sum}`,
  );
  const at1Ass = await snap();
  check('ASS at 1.0 s: active cue CUE1', JSON.stringify(at1Ass?.activeCues) === JSON.stringify(['CUE1 ASS']));
  const assTop1 = await region('top');
  check('ASS bottom cue leaves the top band unchanged', assTop1.hash === base1.top.hash);

  // Switching ASS -> SRT disposes Octopus and clears the ASS layer
  await seekWait(3.0, 'seek 3.0 ASS to SRT');
  await selectViaUi('en-srt');
  await waitTrack('en-srt');
  await sleep(350);
  const switchedTop = await region('top');
  const switchedBottom = await region('bottom');
  check('ASS -> SRT: top band returns to the video-only frame', switchedTop.hash === baseAss3.top.hash);
  check('ASS -> SRT: SRT text draws in the bottom band', switchedBottom.hash !== baseAss3.bottom.hash && switchedBottom.bright > baseAss3.bottom.bright + 30);

  // 10. Insert mapping: subtitles follow the main timeline
  const beforeInsert = await snap();
  await c.evaluate(`window.__yume.applySchedule([{ type: 'insert', at: 8, sourceId: 'clip', in: 0, out: 3 }], { replace: true })`);
  const inserted = await waitUntil(
    'insert plan applied',
    async () => {
      const s = await snap();
      if (!s || s.epoch <= (beforeInsert?.epoch ?? 0)) return null;
      if (s.pieces !== 3) return null;
      if (!closeEnough(s.effectiveDuration, 42.775, 0.2)) return null;
      return s;
    },
    15000,
  );
  check('insert at 8 s: 3 pieces, duration 42.775 s', !!inserted, inserted && `pieces=${inserted.pieces} dur=${inserted.effectiveDuration}`);
  const mappedCues = await cues('en-srt');
  check(
    'mapped cues shift after the insert (20-22 -> 23-25, 30-32 -> 33-35)',
    mappedCues?.length === 5 &&
      closeEnough(mappedCues[0].start, 0.5) &&
      closeEnough(mappedCues[3].start, 23) && closeEnough(mappedCues[3].end, 25) &&
      closeEnough(mappedCues[4].start, 33) && closeEnough(mappedCues[4].end, 35),
    JSON.stringify(mappedCues?.map((q) => [q.start, q.end])),
  );

  // During the inserted clip (8..11 s output) no main subtitle is shown.
  await seekWait(8.5, 'seek 8.5 inside insert');
  const inInsert = await snap();
  check('no active cue during the inserted clip', inInsert?.activeCues.length === 0, JSON.stringify(inInsert?.activeCues));
  await sleep(250);
  const onInsert = { bottom: await region('bottom'), top: await region('top') };
  await selectViaUi('');
  await waitTrack(null);
  await sleep(300);
  const offInsert = { bottom: await region('bottom'), top: await region('top') };
  check(
    'SRT overlay is hidden during the inserted clip (canvas equals subtitles-off)',
    onInsert.bottom.hash === offInsert.bottom.hash && onInsert.top.hash === offInsert.top.hash,
  );

  // After the insert the shifted cue plays at 23.5 s output.
  await selectViaUi('en-srt');
  await waitTrack('en-srt');
  await seekWait(23.5, 'seek 23.5 after insert');
  const afterInsert = await snap();
  check('cue after insert at 23.5 s output', JSON.stringify(afterInsert?.activeCues) === JSON.stringify(['CUE4 20 seconds']), JSON.stringify(afterInsert?.activeCues));
  await sleep(250);
  const onAfter = { bottom: await region('bottom') };
  await selectViaUi('');
  await waitTrack(null);
  await sleep(250);
  const offAfter = { bottom: await region('bottom') };
  check('SRT draws after the insert', onAfter.bottom.hash !== offAfter.bottom.hash && onAfter.bottom.bright > offAfter.bottom.bright + 30);

  // ASS overlay is also hidden during the inserted clip.
  await selectViaUi('en-ass');
  await waitTrack('en-ass');
  await seekWait(8.5, 'seek 8.5 ASS insert');
  await sleep(600);
  const assInsertOn = { bottom: await region('bottom'), top: await region('top') };
  await selectViaUi('');
  await waitTrack(null);
  await sleep(300);
  const assInsertOff = { bottom: await region('bottom'), top: await region('top') };
  check(
    'ASS overlay is hidden during the inserted clip',
    assInsertOn.bottom.hash === assInsertOff.bottom.hash && assInsertOn.top.hash === assInsertOff.top.hash,
  );

  // ASS composition after the insert: the layer is visible on a cue and
  // clean on a cue-less main piece (output 12 s = main 9 s), with no stale
  // pixels left from the earlier draw or the inserted clip.
  await seekWait(12.0, 'seek 12.0 after insert off');
  await sleep(250);
  const assNone12Off = { bottom: await region('bottom'), top: await region('top') };
  await selectViaUi('en-ass');
  await waitTrack('en-ass');
  await seekWait(1.0, 'seek 1.0 ASS after insert');
  const assAfterInsert = await waitUntil(
    'ASS cue draws after insert',
    async () => {
      const s = await region('bottom');
      return s.hash !== base1.bottom.hash && s.bright > base1.bottom.bright + 30 ? s : null;
    },
    20000,
  );
  check('ASS cue draws at 1.0 s with the insert plan active', !!assAfterInsert);
  await seekWait(8.5, 'seek 8.5 ASS hidden before main return');
  await sleep(350);
  await seekWait(12.0, 'seek 12.0 ASS cue-less main piece');
  const assNoCue = await snap();
  check(
    'no active ASS cue at output 12.0 s',
    assNoCue?.activeCues.length === 0,
    JSON.stringify(assNoCue?.activeCues),
  );
  const assNone12On = { bottom: await region('bottom'), top: await region('top') };
  check(
    'ASS layer is clean after the insert (canvas equals subtitles-off)',
    assNone12On.bottom.hash === assNone12Off.bottom.hash && assNone12On.top.hash === assNone12Off.top.hash,
  );

  // Clear the schedule again (seek before the insert so the started splice rule does not keep it).
  await seekWait(1.0, 'seek 1.0 before clear');
  const beforeClear = await snap();
  await c.evaluate('window.__yume.applySchedule([], { replace: true })');
  await waitUntil(
    'schedule cleared',
    async () => {
      const s = await snap();
      return s && s.epoch > (beforeClear?.epoch ?? 0) && s.pieces === 1 && closeEnough(s.effectiveDuration, 39.775, 0.15) ? s : null;
    },
    15000,
  );

  // 11. Playback smoke test with SRT subtitles and composition
  await selectViaUi('en-srt');
  await waitTrack('en-srt');
  await seekWait(0.2, 'seek 0.2 before play');
  await c.evaluate('window.__s5.cues.length = 0');
  const beforePlay = await snap();
  await c.evaluate('window.__yume.play()');
  await waitUntil(
    'playback running',
    async () => {
      const s = await snap();
      return s && s.state === 'playing' && s.pos > 0.8 ? s : null;
    },
    20000,
  );
  const playing = await waitUntil(
    'playback advances past the first cues',
    async () => {
      const s = await snap();
      return s && s.state === 'playing' && s.pos > Math.max(beforePlay.pos + 2.0, 3.0) ? s : null;
    },
    20000,
  );
  check(
    'plays with subtitles enabled (position advances)',
    playing?.state === 'playing' && playing.pos > beforePlay.pos + 2.0,
    playing && `pos ${beforePlay.pos}->${playing.pos} state=${playing.state}`,
  );
  const playCues = await c.json('window.__s5.cues');
  const seenDuringPlay = new Set(
    (playCues ?? []).filter((e) => e.track === 'en-srt').flatMap((e) => e.cues),
  );
  check(
    'cue events fire while playing (CUE1 and CUE2 seen)',
    seenDuringPlay.has('CUE1 EN SRT') && seenDuringPlay.has('CUE2 EN SRT two lines\nsecond line'),
    JSON.stringify([...seenDuringPlay]),
  );
  await c.evaluate('window.__yume.pause()');
  await sleep(200);

  // 11b. Rendition switch while ASS is active (Octopus canvas resize)
  await selectViaUi('en-ass');
  await waitTrack('en-ass');
  await seekWait(1.0, 'seek 1.0 ASS before quality switch');
  const assDrawnAt1 = await waitUntil(
    'ASS drawn before quality switch',
    async () => {
      const s = await region('bottom');
      return s.hash !== base1.bottom.hash && s.bright > base1.bottom.bright + 30 ? s : null;
    },
    20000,
  );
  check('ASS drawn at 1080p before the quality switch', !!assDrawnAt1);
  await c.evaluate('window.__yume.setQuality(0)');
  const at180 = await waitUntil(
    'rendition 0 active at 180p',
    async () => {
      const s = await snap();
      return s && s.active === 0 && s.canvasW === 320 && s.canvasH === 180 ? s : null;
    },
    20000,
  );
  await sleep(900);
  const q0On = await region('bottom');
  await selectViaUi('');
  await waitTrack(null);
  await sleep(350);
  const q0Off = await region('bottom');
  check('canvas resized to 320x180 on rendition 0', !!at180, at180 && `${at180.canvasW}x${at180.canvasH}`);
  check(
    'ASS redraws after a rendition switch to 180p',
    q0On.hash !== q0Off.hash && q0On.bright > q0Off.bright + 10,
    `bright ${q0Off.bright}->${q0On.bright}`,
  );
  await c.evaluate('window.__yume.setQuality(3)');
  await waitUntil(
    'rendition 3 active again',
    async () => {
      const s = await snap();
      return s && s.active === 3 && s.switched === false ? s : null;
    },
    20000,
  );
  await sleep(300);

  // 12. No errors on the client or the page log
  const errors = await c.json('window.__s5.errors');
  check('no client errors', Array.isArray(errors) && errors.length === 0, JSON.stringify(errors));
  const logText = await c.evaluate(`document.querySelector('#log').textContent`);
  const errorLines = String(logText ?? '').split('\n').filter((line) => line.includes('ERROR '));
  check('no error lines in the page log', errorLines.length === 0, errorLines.slice(0, 3).join(' || '));
} catch (err) {
  console.log('TEST EXCEPTION:', err?.stack ?? err);
  failures++;
} finally {
  try {
    c.ws.close();
  } catch {}
  try {
    chrome.kill('SIGKILL');
  } catch {}
}

console.log(`\n${passes} PASS, ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
