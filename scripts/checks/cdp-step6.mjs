// Browser check for Step 6 video filters and screenshots (headless Chrome, CDP).
// Page: the test server, https://localhost:8081/ by default.
import { launchChrome } from './chrome.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9341;
const PAGE_URL = process.argv[2] ?? process.env.PAGE_URL ?? 'https://localhost:8081/';
const chrome = await launchChrome({ port: PORT, name: 'step6' });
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
    const text = await evaluate(`(async () => JSON.stringify(await (${expression})))()`);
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
  window.__s6err = [];
  p.on('error', (e) => window.__s6err.push(String((e && e.message) || e)));
  const canvas = document.querySelector('#video');
  const ctx = canvas.getContext('2d');
  const regions = {
    top: [0.2, 0.02, 0.8, 0.25],
    mid: [0.2, 0.35, 0.8, 0.65],
    bottom: [0.15, 0.78, 0.85, 0.98],
  };
  const store = {};
  let ref = null;

  function analyze(c, name) {
    const r = regions[name] || [0, 0, 1, 1];
    const cx = c.getContext('2d');
    const x = Math.floor(c.width * r[0]);
    const y = Math.floor(c.height * r[1]);
    const w = Math.max(1, Math.floor(c.width * (r[2] - r[0])));
    const h = Math.max(1, Math.floor(c.height * (r[3] - r[1])));
    const d = cx.getImageData(x, y, w, h).data;
    let bright = 0, sum = 0, rSum = 0, gSum = 0, bSum = 0, grad = 0, pairs = 0, maxDiff = 0;
    let hash = 2166136261;
    for (let yy = 0; yy < h; yy++) {
      for (let xx = 0; xx < w; xx++) {
        const i = (yy * w + xx) * 4;
        const R = d[i], G = d[i + 1], B = d[i + 2];
        const lum = R * 0.299 + G * 0.587 + B * 0.114;
        if (lum > 210) bright++;
        sum += lum; rSum += R; gSum += G; bSum += B;
        const md = Math.max(Math.abs(R - G), Math.abs(G - B), Math.abs(R - B));
        if (md > maxDiff) maxDiff = md;
        hash = Math.imul(hash ^ R, 16777619);
        hash = Math.imul(hash ^ G, 16777619);
        hash = Math.imul(hash ^ B, 16777619);
        if (xx + 1 < w) {
          const j = i + 4;
          grad += Math.abs(R - d[j]) + Math.abs(G - d[j + 1]) + Math.abs(B - d[j + 2]);
          pairs++;
        }
        if (yy + 1 < h) {
          const j = i + w * 4;
          grad += Math.abs(R - d[j]) + Math.abs(G - d[j + 1]) + Math.abs(B - d[j + 2]);
          pairs++;
        }
      }
    }
    const n = w * h;
    return {
      w, h, bright,
      sum: Math.round(sum),
      r: +(rSum / n).toFixed(2), g: +(gSum / n).toFixed(2), b: +(bSum / n).toFixed(2),
      grad: pairs ? +(grad / pairs).toFixed(3) : 0,
      maxDiff, hash: hash >>> 0,
    };
  }

  function sample(c, name, step = 32) {
    const cx = c.getContext('2d');
    let x0 = 0, y0 = 0, w = c.width, h = c.height;
    if (name && regions[name]) {
      const r = regions[name];
      x0 = Math.floor(c.width * r[0]);
      y0 = Math.floor(c.height * r[1]);
      w = Math.max(1, Math.floor(c.width * (r[2] - r[0])));
      h = Math.max(1, Math.floor(c.height * (r[3] - r[1])));
    }
    const d = cx.getImageData(x0, y0, w, h).data;
    const out = [];
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4;
        out.push(d[i], d[i + 1], d[i + 2]);
      }
    }
    return out;
  }

  function compare(a, b, invert = false) {
    let max = 0, sum = 0, bad = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const refValue = invert ? 255 - b[i] : b[i];
      const e = Math.abs(a[i] - refValue);
      if (e > max) max = e;
      sum += e;
      if (e > 8) bad++;
    }
    return { values: n, max: Math.round(max), mean: n ? +(sum / n).toFixed(2) : 0, bad };
  }

  function channelSpread(s) {
    let max = 0, sum = 0, r = 0, g = 0, b = 0;
    const n = s.length / 3;
    for (let i = 0; i < s.length; i += 3) {
      const R = s[i], G = s[i + 1], B = s[i + 2];
      max = Math.max(max, Math.abs(R - G), Math.abs(G - B), Math.abs(R - B));
      sum += Math.max(Math.abs(R - G), Math.abs(G - B), Math.abs(R - B));
      r += R; g += G; b += B;
    }
    const chroma = sum / n;
    return { max, chroma: +chroma.toFixed(2), r: +(r / n).toFixed(2), g: +(g / n).toFixed(2), b: +(b / n).toFixed(2) };
  }

  window.__s6 = {
    info: () => ({
      backend: p.backend, filter: p.filter, diagFilter: p.getDiagnostics().filter,
      w: canvas.width, h: canvas.height,
    }),
    stats: (name) => analyze(canvas, name),
    setRef: () => {
      ref = {
        full: sample(canvas),
        top: sample(canvas, 'top'),
        bottom: sample(canvas, 'bottom'),
        stats: {
          top: analyze(canvas, 'top'),
          mid: analyze(canvas, 'mid'),
          bottom: analyze(canvas, 'bottom'),
          all: analyze(canvas),
        },
      };
      return ref.stats;
    },
    cmpRef: (invert = false, region = 'full') =>
      compare(sample(canvas, region === 'full' ? null : region), ref[region], invert),
    spread: () => channelSpread(sample(canvas)),
    gradRatio: () => analyze(canvas).grad / ref.stats.all.grad,
    store: (key) => {
      store[key] = ctx.getImageData(0, 0, canvas.width, canvas.height);
      return { w: canvas.width, h: canvas.height };
    },
    subtitleCheck: () => {
      const off = store.noneOff, on = store.noneOn;
      const now = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (!off || !on || off.width !== now.width || off.height !== now.height || on.width !== now.width) return null;
      const a = off.data, b = on.data, d = now.data;
      let mask = 0, white = 0, whiteKept = 0, whiteInverted = 0, worstWhite = 0, changed = 0;
      for (let i = 0; i < a.length; i += 4) {
        const diff = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
        if (diff <= 45) continue;
        mask++;
        if (b[i] >= 250 && b[i + 1] >= 250 && b[i + 2] >= 250) {
          white++;
          const err = Math.max(Math.abs(d[i] - b[i]), Math.abs(d[i + 1] - b[i + 1]), Math.abs(d[i + 2] - b[i + 2]));
          if (err > worstWhite) worstWhite = err;
          if (err <= 8) whiteKept++;
          if (d[i] <= 10 && d[i + 1] <= 10 && d[i + 2] <= 10) whiteInverted++;
        }
        if (Math.abs(d[i] - b[i]) + Math.abs(d[i + 1] - b[i + 1]) + Math.abs(d[i + 2] - b[i + 2]) > 45) changed++;
      }
      return { mask, white, whiteKept, whiteInverted, worstWhite, changed };
    },
    shot: async (options) => {
      const blob = await p.screenshot(options);
      const bitmap = await createImageBitmap(blob);
      const out = { type: blob.type, size: blob.size, w: bitmap.width, h: bitmap.height };
      const c = document.createElement('canvas');
      c.width = bitmap.width;
      c.height = bitmap.height;
      c.getContext('2d').drawImage(bitmap, 0, 0);
      bitmap.close();
      out.top = analyze(c, 'top');
      out.bottom = analyze(c, 'bottom');
      out.cmp = compare(sample(c), sample(canvas));
      return out;
    },
  };
  return true;
})()`);

const snap = () =>
  c.json(`(() => { const p = window.__yume; if (!p) return null; const d = p.getDiagnostics(); return {
    state: p.state, pos: Number(p.position.toFixed(3)), dur: Number(p.duration.toFixed(3)),
    epoch: p.streamInfo?.attributes.epoch ?? 0, backend: p.backend ?? null,
    filter: p.filter, diagFilter: d.filter, lastRender: d.lastRenderAgeMs,
    subtitleTrack: p.subtitleTrack, subtitleLoaded: p.subtitleTrackLoaded,
    activeCues: p.getActiveCues().map((x) => x.text),
    renderedTs: p.renderedFrame ? p.renderedFrame.tsUs : null,
    err: d.lastError,
    canvasW: document.querySelector('#video').width, canvasH: document.querySelector('#video').height,
  }; })()`);

async function seekWait(t, label) {
  const before = await snap();
  await c.evaluate(`window.__yume.seek(${t})`);
  const s = await waitUntil(label ?? `seek ${t}`, async () => {
    const x = await snap();
    // Local seek: the epoch does not change; the position jumps and a frame
    // for the new position is rendered.
    if (!x || x.epoch !== (before?.epoch ?? 0)) return null;
    if (Math.abs(x.pos - t) > 0.35) return null;
    if (x.lastRender === null || x.renderedTs === null) return null;
    if (Math.abs(x.renderedTs / 1e6 - x.pos) > 0.7) return null;
    return x;
  }, 20000);
  await sleep(250);
  return s;
}

async function selectFilter(filter) {
  await c.evaluate(`(() => {
    const sel = document.querySelector('#filter');
    sel.value = ${JSON.stringify(filter)};
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return sel.value;
  })()`);
}
async function waitFilter(name) {
  return waitUntil(`filter ${name}`, async () => {
    const s = await snap();
    return s && s.filter === name && s.diagFilter === name ? s : null;
  }, 5000);
}
async function selectSubtitle(id) {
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

try {
  // 1. Connect and page controls
  const connected = await waitUntil('connected', async () => {
    const s = await snap();
    return s && s.epoch === 1 && s.dur > 39 ? s : null;
  }, 25000);
  check('connect: stream info arrived', !!connected, connected && `dur=${connected.dur} backend=${connected.backend} canvas=${connected.canvasW}x${connected.canvasH}`);
  check(
    'renderer backend is webgl2 or webgpu',
    connected?.backend === 'webgl2' || connected?.backend === 'webgpu',
    String(connected?.backend),
  );
  const filterOptions = await c.json(`Array.from(document.querySelectorAll('#filter option')).map((o) => o.value)`);
  check(
    'page filter select lists none, grayscale, sepia, invert, blur, saturation',
    JSON.stringify(filterOptions) === JSON.stringify(['none', 'grayscale', 'sepia', 'invert', 'blur', 'saturation']),
    JSON.stringify(filterOptions),
  );
  const shotButtons = await c.json(
    `({ withSubs: document.querySelector('#screenshot-subs')?.textContent, plain: document.querySelector('#screenshot')?.textContent })`,
  );
  check(
    'page has screenshot buttons with and without subtitles',
    shotButtons?.withSubs === 'Screenshot (with subtitles)' && shotButtons?.plain === 'Screenshot (no subtitles)',
    JSON.stringify(shotButtons),
  );
  const initial = await snap();
  check(
    'default filter is none (getter and diagnostics)',
    initial?.filter === 'none' && initial?.diagFilter === 'none',
    `filter=${initial?.filter} diag=${initial?.diagFilter}`,
  );
  await waitUntil('first frame rendered', async () => {
    const s = await snap();
    return s && s.lastRender !== null ? s : null;
  }, 20000);

  // 2. Fixed frame at 1.0 s (CUE1), subtitles off, baseline with filter none
  await seekWait(1.0, 'seek 1.0 for filters');
  await sleep(200);
  const base = await c.json('window.__s6.setRef()');
  const info = await c.json('window.__s6.info()');
  check('baseline frame has detail for the blur check', base && base.mid.grad > 0 && base.all.grad > 0, base && `grad mid=${base.mid.grad} all=${base.all.grad}`);
  const baseSpread = await c.json('window.__s6.spread()');

  const invalid = await c.evaluate(
    `(() => { try { window.__yume.setFilter('sketch'); return 'no error'; } catch (e) { return String(e && e.message ? e.message : e); } })()`,
  );
  check(
    'setFilter throws on an unknown name',
    typeof invalid === 'string' && invalid.includes('Unknown video filter'),
    String(invalid),
  );
  const badStrength = await c.evaluate(
    `(() => { try { window.__yume.setFilter('saturation', { strength: -1 }); return 'no error'; } catch (e) { return String(e && e.message ? e.message : e); } })()`,
  );
  check(
    'setFilter throws on a negative strength',
    typeof badStrength === 'string' && badStrength.includes('Filter strength'),
    String(badStrength),
  );
  const afterInvalid = await snap();
  check('unknown filter leaves the current filter unchanged', afterInvalid?.filter === 'none');

  // 3. Invert: paused frame redraws, pixel = 255 - original
  await selectFilter('invert');
  const invState = await waitFilter('invert');
  const statusInvert = await c.evaluate(`document.querySelector('#status').textContent`);
  check(
    'filter select sets invert (getter, diagnostics, status line)',
    invState?.filter === 'invert' && invState?.diagFilter === 'invert' && String(statusInvert).includes('filter: invert'),
    String(statusInvert),
  );
  const inv = await waitUntil('inverted frame drawn while paused', async () => {
    const r = await c.json('window.__s6.cmpRef(true)');
    return r && r.max <= 8 ? r : null;
  }, 5000);
  check(
    'invert redraws the paused frame (pixel = 255 - original)',
    !!inv && inv.bad === 0,
    inv && `max=${inv.max} mean=${inv.mean} values=${inv.values}`,
  );
  const invChanged = await c.json('window.__s6.cmpRef(false)');
  check(
    'inverted frame differs from the original frame',
    invChanged && invChanged.max > 50,
    invChanged && `max diff vs original=${invChanged.max}`,
  );

  // 4. Grayscale
  await selectFilter('grayscale');
  await waitFilter('grayscale');
  const gray = await waitUntil('grayscale frame drawn', async () => {
    const s = await c.json('window.__s6.spread()');
    return s && s.max <= 2 ? s : null;
  }, 5000);
  check(
    'grayscale makes R, G and B equal',
    !!gray && gray.max <= 2,
    gray && `max channel diff=${gray.max} mean r=${gray.r} g=${gray.g} b=${gray.b}`,
  );

  // 5. Sepia
  await selectFilter('sepia');
  await waitFilter('sepia');
  const sepia = await waitUntil('sepia frame drawn', async () => {
    const s = await c.json('window.__s6.spread()');
    return s && s.r > s.g + 2 && s.g > s.b + 2 ? s : null;
  }, 5000);
  check('sepia warms the frame (mean R > G > B)', !!sepia, sepia && `r=${sepia.r} g=${sepia.g} b=${sepia.b}`);

  // 5b. Saturation increases the color spread
  await selectFilter('saturation');
  await waitFilter('saturation');
  const sat = await waitUntil('saturated frame drawn', async () => {
    const s = await c.json('window.__s6.spread()');
    return s && baseSpread && s.chroma > baseSpread.chroma * 1.1 ? s : null;
  }, 5000);
  check(
    'saturation boosts color difference',
    !!sat,
    sat && baseSpread && `chroma ${baseSpread.chroma} -> ${sat.chroma}`,
  );

  // 6. Blur lowers neighbor differences
  await selectFilter('blur');
  await waitFilter('blur');
  // The whole frame is used: the mid band alone is too flat on the test
  // pattern and its blur ratio sits near the threshold.
  let lastRatio = null;
  const blurRatio = await waitUntil('blurred frame drawn', async () => {
    const r = await c.json('window.__s6.gradRatio()');
    if (typeof r === 'number' && Number.isFinite(r)) lastRatio = r;
    return typeof r === 'number' && r > 0 && r < 0.85 ? r : null;
  }, 5000);
  check(
    'blur lowers neighbor pixel differences',
    blurRatio !== null,
    lastRatio !== null ? `gradient ratio vs none=${lastRatio.toFixed(2)}` : '',
  );

  // 7. Back to none restores the original frame
  await selectFilter('none');
  await waitFilter('none');
  const restored = await waitUntil('filter none restores the original frame', async () => {
    const r = await c.json('window.__s6.cmpRef(false)');
    return r && r.max <= 8 ? r : null;
  }, 5000);
  check(
    'filter none restores the original frame',
    !!restored && restored.bad === 0,
    restored && `max=${restored.max} mean=${restored.mean}`,
  );

  // 8. Subtitle order: filter the video, then draw the subtitle overlay on top
  await c.evaluate(`window.__s6.store('noneOff')`);
  const topBeforeSubs = await c.json(`window.__s6.stats('top')`);
  await selectSubtitle('en-srt');
  await waitTrack('en-srt');
  const cueState = await waitUntil('CUE1 active at 1.0 s', async () => {
    const s = await snap();
    return s && JSON.stringify(s.activeCues) === JSON.stringify(['CUE1 EN SRT']) ? s : null;
  }, 10000);
  check('subtitles draw at 1.0 s (CUE1 active)', !!cueState, JSON.stringify(cueState?.activeCues));
  await sleep(350);
  await c.evaluate(`window.__s6.store('noneOn')`);
  const topAfterSubs = await c.json(`window.__s6.stats('top')`);
  check('subtitle layer leaves the top band unchanged (filter none)', topAfterSubs?.hash === topBeforeSubs?.hash);

  await selectFilter('invert');
  await waitFilter('invert');
  const topInverted = await waitUntil('inverted video drawn under the subtitles', async () => {
    const r = await c.json(`window.__s6.cmpRef(true, 'top')`);
    return r && r.max <= 8 ? r : null;
  }, 5000);
  check(
    'invert applies to the video under the subtitles (top band inverted)',
    !!topInverted && topInverted.bad === 0,
    topInverted && `max=${topInverted.max} mean=${topInverted.mean}`,
  );
  const subCheck = await c.json('window.__s6.subtitleCheck()');
  check(
    'subtitles are not filtered (white subtitle pixels stay white under invert)',
    subCheck &&
      subCheck.mask > 300 &&
      subCheck.white > 100 &&
      subCheck.whiteKept >= Math.floor(subCheck.white * 0.98) &&
      subCheck.whiteInverted === 0 &&
      subCheck.worstWhite <= 8,
    JSON.stringify(subCheck),
  );

  // 9. Screenshots: filter always included; subtitles optional (default true)
  const shotOn = await c.json(`window.__s6.shot({ includeSubtitles: true })`);
  const shotDefault = await c.json(`window.__s6.shot()`);
  const shotOff = await c.json(`window.__s6.shot({ includeSubtitles: false })`);
  check(
    'screenshot returns a PNG at the video size',
    shotOn && shotOn.type === 'image/png' && shotOn.size > 5000 && shotOn.w === info.w && shotOn.h === info.h,
    shotOn && `type=${shotOn.type} size=${shotOn.size} ${shotOn.w}x${shotOn.h} (canvas ${info.w}x${info.h})`,
  );
  check(
    'screenshot with subtitles matches the visible frame (filter + subtitle layer)',
    shotOn && shotOn.cmp.max <= 2 && shotOn.cmp.bad === 0,
    shotOn && `max=${shotOn.cmp.max} mean=${shotOn.cmp.mean}`,
  );
  check(
    'screenshot defaults to subtitles included',
    shotDefault &&
      shotDefault.bottom.hash === shotOn.bottom.hash &&
      shotDefault.top.hash === shotOn.top.hash &&
      shotDefault.w === shotOn.w &&
      shotDefault.h === shotOn.h,
    shotDefault && `size=${shotDefault.size}`,
  );
  check(
    'screenshot without subtitles keeps the filtered video and drops the subtitle layer',
    shotOff && shotOff.top.hash === shotOn.top.hash && shotOff.bottom.hash !== shotOn.bottom.hash,
    shotOff && `top same=${shotOff.top.hash === shotOn.top.hash} bottom differ=${shotOff.bottom.hash !== shotOn.bottom.hash}`,
  );

  await selectSubtitle('');
  await waitTrack(null);
  await sleep(300);
  const shotClean = await c.json(`window.__s6.shot({ includeSubtitles: false })`);
  check(
    'screenshot without subtitles matches the clean visible frame',
    shotClean && shotClean.cmp.max <= 2 && shotClean.cmp.bad === 0,
    shotClean && `max=${shotClean.cmp.max} bad=${shotClean.cmp.bad}`,
  );
  check(
    'clean screenshot equals the earlier no-subtitle screenshot (same filtered frame)',
    shotClean && shotOff && shotClean.bottom.hash === shotOff.bottom.hash && shotClean.top.hash === shotOff.top.hash,
    shotClean && `bottom same=${shotClean.bottom.hash === shotOff.bottom.hash}`,
  );
  const jpeg = await c.json(`window.__s6.shot({ includeSubtitles: false, type: 'image/jpeg', quality: 0.8 })`);
  check(
    'screenshot accepts type and quality (JPEG)',
    jpeg && jpeg.type === 'image/jpeg' && jpeg.size > 1000 && jpeg.w === info.w,
    jpeg && `type=${jpeg.type} size=${jpeg.size}`,
  );

  // 10. Page buttons save PNG files with and without subtitles
  await selectSubtitle('en-srt');
  await waitTrack('en-srt');
  await sleep(300);
  await c.evaluate(`(() => {
    window.__s6downloads = [];
    window.__s6anchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { window.__s6downloads.push(this.download); };
    return true;
  })()`);
  await c.evaluate(`document.querySelector('#screenshot-subs').click()`);
  const savedSubs = await waitUntil('with-subtitles screenshot button saved', async () => {
    const t = await c.evaluate(`document.querySelector('#screenshot-subs').textContent`);
    return t === 'Saved' ? t : null;
  }, 5000);
  check('screenshot button (with subtitles) saves and shows feedback', savedSubs === 'Saved');
  await c.evaluate(`document.querySelector('#screenshot').click()`);
  const savedPlain = await waitUntil('no-subtitles screenshot button saved', async () => {
    const t = await c.evaluate(`document.querySelector('#screenshot').textContent`);
    return t === 'Saved' ? t : null;
  }, 5000);
  check('screenshot button (no subtitles) saves and shows feedback', savedPlain === 'Saved');
  const downloads = await waitUntil('two screenshot downloads', async () => {
    const list = await c.json('window.__s6downloads.slice()');
    return list && list.length >= 2 ? list : null;
  }, 5000);
  check(
    'screenshot buttons use the right file names',
    downloads?.[0] === 'yume-screenshot-subtitles.png' && downloads?.[1] === 'yume-screenshot.png',
    JSON.stringify(downloads),
  );
  await c.evaluate(`HTMLAnchorElement.prototype.click = window.__s6anchorClick`);

  const logText = await c.evaluate(`document.querySelector('#log').textContent`);
  check(
    'page log records both screenshots with the active filter',
    String(logText).includes('screenshot (with subtitles) filter=invert') &&
      /screenshot filter=invert/.test(String(logText)),
  );
  const report = await c.evaluate('window.__yumeReport()');
  check('Copy report includes the active filter', String(report ?? '').includes('filter: invert'));

  // 11. Reset back to none and subtitles off
  await selectFilter('none');
  await waitFilter('none');
  await selectSubtitle('');
  await waitTrack(null);
  await sleep(350);
  const reset = await waitUntil('baseline frame restored after reset', async () => {
    const r = await c.json('window.__s6.cmpRef(false)');
    return r && r.max <= 8 ? r : null;
  }, 5000);
  check('filter none with subtitles off restores the baseline frame', !!reset && reset.bad === 0, reset && `max=${reset.max}`);

  // 12. No errors on the client or in the page log
  const errors = await c.json('window.__s6err');
  check('no client errors', Array.isArray(errors) && errors.length === 0, JSON.stringify(errors));
  const logEnd = await c.evaluate(`document.querySelector('#log').textContent`);
  const errorLines = String(logEnd ?? '').split('\n').filter((line) => line.includes('ERROR '));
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
