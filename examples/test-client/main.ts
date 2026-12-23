/**
 * Small test page for the browser client.
 * Connects to the test server stream "demo" and shows the video with
 * minimal controls (play/pause, seek, volume) and an event log.
 *
 * Diagnostics: timing lines and stall warnings go to the page log, the
 * browser console (vConsole on mobile) and the test server's /diag endpoint.
 */

import { YumeStream, type StallReason, type YumeDiagnostics } from '@yume-stream/client';

const canvas = document.querySelector<HTMLCanvasElement>('#video')!;
const playButton = document.querySelector<HTMLButtonElement>('#play')!;
const seekSlider = document.querySelector<HTMLInputElement>('#seek')!;
const timeLabel = document.querySelector<HTMLSpanElement>('#time')!;
const volumeSlider = document.querySelector<HTMLInputElement>('#volume')!;
const qualitySelect = document.querySelector<HTMLSelectElement>('#quality')!;
const subtitlesSelect = document.querySelector<HTMLSelectElement>('#subtitles')!;
const rateSelect = document.querySelector<HTMLSelectElement>('#rate')!;
const videoCheckbox = document.querySelector<HTMLInputElement>('#video-enabled')!;
const statusLabel = document.querySelector<HTMLParagraphElement>('#status')!;
const logBox = document.querySelector<HTMLPreElement>('#log')!;
const spinner = document.querySelector<HTMLDivElement>('#spinner')!;
const spinnerText = document.querySelector<HTMLSpanElement>('#spinner-text')!;
const insertButton = document.querySelector<HTMLButtonElement>('#int-insert')!;
const cutButton = document.querySelector<HTMLButtonElement>('#int-cut')!;
const muteAudioButton = document.querySelector<HTMLButtonElement>('#int-mute-audio')!;
const muteVideoButton = document.querySelector<HTMLButtonElement>('#int-mute-video')!;
const clearInterruptsButton = document.querySelector<HTMLButtonElement>('#int-clear')!;

// Under HTTPS the test server proxies /ws on the page's own origin.
const WS_URL =
  location.protocol === 'https:' ? `wss://${location.host}/ws` : `ws://${location.hostname}:8080/ws`;

// ---- vConsole for mobile debugging ----
// The local bundle is served from dist/vconsole.min.js. Open it on touch
// devices, or force it with ?vconsole=1 / turn it off with ?vconsole=0.
const vconsoleCtor = (window as unknown as {
  VConsole?: new (options?: { maxLogNumber?: number; theme?: string }) => unknown;
}).VConsole;
const urlParams = new URLSearchParams(location.search);
const vconsoleParam = urlParams.get('vconsole');
const isMobile =
  /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || navigator.maxTouchPoints > 0;
const vconsoleEnabled = vconsoleParam === null ? isMobile : vconsoleParam !== '0';
let vconsoleActive = false;
if (vconsoleEnabled && vconsoleCtor) {
  try {
    new vconsoleCtor({ maxLogNumber: 1000, theme: 'dark' });
    vconsoleActive = true;
  } catch {
    // vConsole failed to start; the page still works without it.
  }
}

// ---- Log + remote diagnostics ----
type LogLevel = 'info' | 'warn' | 'error';

const SESSION = Math.random().toString(36).slice(2, 8);
const diagQueue: Array<{ t: number; level: LogLevel; msg: string }> = [];
const logLines: string[] = [];
let diagSending = false;

function flushDiag(): void {
  if (diagSending || diagQueue.length === 0) return;
  diagSending = true;
  const entries = diagQueue.splice(0, diagQueue.length);
  const body = JSON.stringify({ session: SESSION, entries });
  fetch('./diag', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    keepalive: true,
  })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      diagSending = false;
    })
    .catch(() => {
      // Keep the lines and try again on the next tick (network hiccup, server down).
      diagQueue.unshift(...entries);
      while (diagQueue.length > 500) diagQueue.shift();
      diagSending = false;
    });
}

function log(message: string, level: LogLevel = 'info'): void {
  const now = new Date();
  const time = now.toLocaleTimeString();
  const prefix = level === 'warn' ? 'WARN ' : level === 'error' ? 'ERROR ' : '';
  const line = `[${time}] ${prefix}${message}`;
  logLines.push(line);
  while (logLines.length > 400) logLines.shift();
  logBox.textContent = logLines.join('\n') + '\n';
  logBox.scrollTop = logBox.scrollHeight;
  if (level === 'error') console.error(message);
  else if (level === 'warn') console.warn(message);
  else console.log(message);
  diagQueue.push({ t: now.getTime(), level, msg: message });
  if (diagQueue.length >= 10) flushDiag();
}

setInterval(flushDiag, 500);
window.addEventListener('pagehide', flushDiag);

function fmtLead(value: number | null): string {
  return value === null ? '-' : `${(value / 1_000_000).toFixed(2)}s`;
}

function fmtAge(value: number | null): string {
  return value === null ? '-' : `${Math.round(value)}ms`;
}

function formatDiag(d: YumeDiagnostics): string {
  const a = d.audio;
  return [
    `st=${d.state}`,
    `pos=${(d.positionUs / 1_000_000).toFixed(2)}/${(d.durationUs / 1_000_000).toFixed(1)}`,
    `ep=${d.epoch}`,
    `rend=${d.activeRendition ?? '-'}/${d.targetRendition ?? '-'}`,
    `q=${d.quality}`,
    `rate=${d.rate}`,
    `vis=${d.visibility}`,
    `ctx=${a.contextState ?? 'none'}@${a.contextTime ?? '-'}s`,
    `clock=${a.clockUs === null ? '-' : (a.clockUs / 1_000_000).toFixed(2)}s`,
    `hold=${d.buffering ? 1 : 0}`,
    `leadV=${fmtLead(d.mediaEndLeadUs.video)}`,
    `leadA=${fmtLead(d.mediaEndLeadUs.audio)}`,
    `leadR=${fmtLead(d.renditionLeadUs)}`,
    `frames=${d.framesBuffered}`,
    `vpkt=${d.videoPacketsQueued}`,
    `vq=${d.videoDecodeQueue}`,
    `aq=${d.audioDecodeQueue}`,
    `vCfg=${d.videoConfigured ? 1 : 0}`,
    `aCfg=${d.audioConfigured ? 1 : 0}`,
    `audioQ=${d.audioQueue}`,
    `audCh=${a.queuedChunks}`,
    `audEnd=${a.decodedEndUs === null ? '-' : (a.decodedEndUs / 1_000_000).toFixed(2)}s`,
    `pktV=${fmtAge(d.lastVideoPacketAgeMs)}`,
    `pktK=${fmtAge(d.lastVideoKeyframeAgeMs)}`,
    `pktA=${fmtAge(d.lastAudioPacketAgeMs)}`,
    `cfgA=${fmtAge(d.lastAudioConfigAgeMs)}`,
    `frameV=${fmtAge(d.lastVideoFrameAgeMs)}`,
    `dataA=${fmtAge(d.lastAudioDataAgeMs)}`,
    `render=${fmtAge(d.lastRenderAgeMs)}`,
    `ws=${d.wsReadyState ?? '-'}/${d.wsBufferedAmount}`,
    `err=${d.lastError ?? 'none'}`,
  ].join(' ');
}

function updateStatus(): void {
  const state = player.state;
  const backend = player.backend ?? 'none';
  const rendition = player.activeRendition ?? '-';
  const quality = player.quality;
  statusLabel.textContent =
    `state: ${state} · renderer: ${backend} · rendition: ${rendition} · quality: ${quality} · ` +
    `subtitles: ${player.subtitleTrack ?? 'off'} · rate: ${player.playbackRate}x · ` +
    `video: ${player.videoEnabled ? 'on' : 'off'} · stream: demo`;
  playButton.textContent = state === 'playing' ? 'Pause' : state === 'ended' ? 'Restart' : 'Play';
}

function syncQualitySelect(): void {
  const quality = player.quality;
  qualitySelect.value = quality === 'auto' ? 'auto' : String(quality);
}

// Absolute URLs: the SubtitlesOctopus worker loads its WASM and fonts relative to itself.
const assetBase = location.origin;
const player = new YumeStream({
  url: WS_URL,
  streamId: 'demo',
  canvas,
  subtitles: {
    octopus: {
      scriptUrl: `${assetBase}/octopus/subtitles-octopus.js`,
      workerUrl: `${assetBase}/octopus/subtitles-octopus-worker.js`,
      legacyWorkerUrl: `${assetBase}/octopus/subtitles-octopus-worker-legacy.js`,
      fallbackFont: `${assetBase}/fonts/test-font.ttf`,
      fonts: [`${assetBase}/fonts/test-font.ttf`],
    },
  },
});

// Debug hook for the browser console and tests.
(window as unknown as { __yume?: YumeStream }).__yume = player;

player.on('info', (info) => {
  const a = info.attributes;
  log(
    `info epoch=${a.epoch} duration=${a.duration.toFixed(2)}s start=${a.startTime.toFixed(2)}s ` +
      `codec=${a.video.codec} ${a.video.width}x${a.video.height}@${a.video.frameRate} ` +
      `pieces=${info.timeline.length} interrupts=${info.interrupts.length} mutes=${info.mutes.length}`,
  );
  seekSlider.max = String(a.duration);
  seekSlider.value = String(player.position);

  // Fill the quality list from the stream's rendition ladder.
  const current = player.quality;
  qualitySelect.replaceChildren(new Option('Auto', 'auto'));
  for (const r of a.renditions) {
    qualitySelect.add(new Option(`${r.width}x${r.height} · ${Math.round(r.bitrate / 1000)} kbps`, String(r.index)));
  }
  qualitySelect.value = current === 'auto' ? 'auto' : String(current);

  // Fill the subtitle list from the stream's subtitle tracks.
  const currentSubtitle = player.subtitleTrack;
  subtitlesSelect.replaceChildren(new Option('Off', ''));
  for (const track of a.subtitles) {
    subtitlesSelect.add(new Option(`${track.label} · ${track.format.toUpperCase()}`, track.id));
  }
  subtitlesSelect.value = currentSubtitle ?? '';
  updateStatus();
});

player.on('quality', (q) => {
  log(`quality -> rendition ${q.rendition} (${Math.round(q.bitrate / 1000)} kbps, ${q.auto ? 'auto' : 'manual'})`);
  syncQualitySelect();
  updateStatus();
});

player.on('qualitySwitch', (s) => {
  const rendition = player.streamInfo?.attributes.renditions.find((r) => r.index === s.rendition);
  const label = rendition
    ? `${rendition.width}x${rendition.height}`
    : `rendition ${s.rendition}`;
  if (s.phase === 'done') {
    log(`qualitySwitch done -> ${label} (${s.auto ? 'auto' : 'manual'}, gap=${s.gapMs ?? 0}ms)`);
  } else if (s.phase === 'cancelled') {
    log(`qualitySwitch cancelled -> ${label}`);
  } else {
    log(`qualitySwitch ${s.phase} from ${s.from ?? '-'} -> ${label}`);
  }
});

// Spinner example for any picture stall (quality switch, slow network, decode
// delay, ...). The reason is shown on the spinner and in the log.
const stallLabels: Record<StallReason, string> = {
  buffering: 'Arabellek dolduruluyor',
  'quality-switch': 'Kalite değişiyor',
  network: 'Paketler gecikiyor',
  decode: 'Video çözülüyor',
  unknown: 'Video bekleniyor',
};
player.on('stall', (s) => {
  spinner.hidden = !s.active;
  if (s.active) {
    spinnerText.textContent = `${stallLabels[s.reason]}…`;
    log(
      `stall start reason=${s.reason} detail="${s.detail}" ` +
        `pos=${s.position.toFixed(2)}s rate=${s.playbackRate}x`,
      'warn',
    );
  } else {
    log(
      `stall end reason=${s.reason} gap=${s.gapMs ?? 0}ms ` +
        `pos=${s.position.toFixed(2)}s rate=${s.playbackRate}x`,
    );
  }
});

player.on('state', (state) => {
  log(`state -> ${state}`);
  updateStatus();
});

player.on('interrupt', (i) => {
  const at = i.outputTime !== undefined ? ` at ${i.outputTime.toFixed(1)}s` : '';
  log(`interrupt ${i.status} ${i.scope} ${i.instruction.type} id=${i.id}${at}`);
});

player.on('subtitleTrack', (s) => {
  log(`subtitle track ${s.trackId ?? 'off'}${s.format ? ` (${s.format})` : ''} loaded=${s.loaded}`);
  updateStatus();
});

player.on('cue', (c) => {
  const text = c.cues.map((cue) => cue.text.replace(/\n/g, ' / ')).join(' | ');
  log(`cue ${c.trackId ?? '-'} -> ${text || '(none)'}`);
});

player.on('ended', () => log('stream ended'));

player.on('error', (error) => {
  log(`${error.message}`, 'error');
  log(`diag ${formatDiag(player.getDiagnostics())}`);
  if (!window.isSecureContext) {
    log(
      `Insecure context (${location.protocol}//${location.host}). Open https://${location.hostname}:${location.port || 8081}/ and accept the certificate warning.`,
      'warn',
    );
  }
  updateStatus();
});

playButton.addEventListener('click', async () => {
  if (player.state === 'playing') {
    player.pause();
  } else {
    await player.play().catch((err: unknown) => log(`play failed: ${String(err)}`, 'error'));
  }
});

let dragging = false;
seekSlider.addEventListener('input', () => {
  dragging = true;
});
seekSlider.addEventListener('change', () => {
  dragging = false;
  const target = Number(seekSlider.value);
  log(`seek -> ${target.toFixed(2)}s`);
  player.seek(target);
});

volumeSlider.addEventListener('input', () => {
  player.setVolume(Number(volumeSlider.value));
});

qualitySelect.addEventListener('change', () => {
  const value = qualitySelect.value === 'auto' ? 'auto' : Number(qualitySelect.value);
  log(`quality select -> ${value}`);
  try {
    player.setQuality(value);
  } catch (err) {
    log(`setQuality failed: ${String(err)}`, 'warn');
  }
  updateStatus();
});

subtitlesSelect.addEventListener('change', () => {
  const trackId = subtitlesSelect.value || null;
  log(`subtitle select -> ${trackId ?? 'off'}`);
  player
    .setSubtitleTrack(trackId)
    .then(() => log(`subtitle ready: ${trackId ?? 'off'}`))
    .catch((err: unknown) => log(`setSubtitleTrack failed: ${String(err)}`, 'error'));
});

rateSelect.addEventListener('change', () => {
  const rate = Number(rateSelect.value);
  player.setPlaybackRate(rate);
  log(`rate -> ${rate}x`);
  updateStatus();
});

videoCheckbox.addEventListener('change', () => {
  player.setVideoEnabled(videoCheckbox.checked);
  log(`video -> ${videoCheckbox.checked ? 'on' : 'off'}`);
  updateStatus();
});

// ---- Interrupt demo buttons (session schedule, source "clip") ----
// Each button replaces the session schedule with one instruction just ahead
// of the current position, so the plan change starts at once.
function interruptTarget(duration: number): number {
  const mainDuration = player.streamInfo?.attributes.originalDuration ?? player.duration;
  const maxAt = Math.max(0, mainDuration - duration - 0.1);
  return Math.round(Math.min(Math.max(player.position + 0.5, 0), maxAt) * 100) / 100;
}

insertButton.addEventListener('click', () => {
  const at = interruptTarget(3);
  player.applySchedule([{ type: 'insert', at, sourceId: 'clip', in: 0, out: 3 }], { replace: true });
  log(`schedule insert clip at ${at.toFixed(2)}s`);
});

cutButton.addEventListener('click', () => {
  const at = interruptTarget(3);
  player.applySchedule(
    [{ type: 'cut', track: 'video', sourceId: 'main', at, duration: 3, with: { sourceId: 'clip', in: 0 } }],
    { replace: true },
  );
  log(`schedule cut video at ${at.toFixed(2)}s`);
});

muteAudioButton.addEventListener('click', () => {
  const from = interruptTarget(3);
  player.applySchedule(
    [{ type: 'mute', track: 'audio', sourceId: 'main', from, to: from + 3 }],
    { replace: true },
  );
  log(`schedule mute audio ${from.toFixed(2)}-${(from + 3).toFixed(2)}s`);
});

muteVideoButton.addEventListener('click', () => {
  const from = interruptTarget(3);
  player.applySchedule(
    [{ type: 'mute', track: 'video', sourceId: 'main', from, to: from + 3 }],
    { replace: true },
  );
  log(`schedule mute video ${from.toFixed(2)}-${(from + 3).toFixed(2)}s`);
});

clearInterruptsButton.addEventListener('click', () => {
  player.applySchedule([], { replace: true });
  log('schedule cleared');
});

document.addEventListener('visibilitychange', () => {
  const level: LogLevel = document.visibilityState === 'hidden' ? 'warn' : 'info';
  log(`visibility -> ${document.visibilityState} | ${formatDiag(player.getDiagnostics())}`, level);
});

window.addEventListener('error', (event) => {
  log(`window error: ${event.message} @ ${event.filename}:${event.lineno}`, 'error');
});
window.addEventListener('unhandledrejection', (event) => {
  log(`unhandled rejection: ${String(event.reason)}`, 'error');
});

// ---- Periodic diagnostics + stall watchdog ----
let tickCount = 0;
let watchPosUs = -1;
let watchPosAtMs = performance.now();
let lastState = player.state;
let stateSinceMs = performance.now();
let clockStallLogged = false;
let clockStallWarnAtMs = 0;
let videoFrozenLogged = false;
let videoFrozenWarnAtMs = 0;
let lastQueueWarnMs = 0;
let lastAudioWarnMs = 0;
let prevCtxState: string | null | undefined;

function checkWatchdog(d: YumeDiagnostics, summary: string): void {
  const now = d.nowMs;
  const playing = d.state === 'playing';
  if (d.state !== lastState) {
    lastState = d.state;
    stateSinceMs = now;
    if (playing) {
      watchPosUs = d.positionUs;
      watchPosAtMs = now;
    }
  }

  // Playback clock: while playing, the position must move.
  if (!playing) {
    watchPosUs = d.positionUs;
    watchPosAtMs = now;
    clockStallLogged = false;
  } else if (d.positionUs !== watchPosUs) {
    if (clockStallLogged) log(`clock moving again at ${(d.positionUs / 1_000_000).toFixed(2)}s`);
    watchPosUs = d.positionUs;
    watchPosAtMs = now;
    clockStallLogged = false;
  } else if (now - watchPosAtMs > 1500 && (!clockStallLogged || now - clockStallWarnAtMs > 5000)) {
    clockStallLogged = true;
    clockStallWarnAtMs = now;
    log(
      `STALL clock: position stuck at ${(d.positionUs / 1_000_000).toFixed(2)}s for ${Math.round(now - watchPosAtMs)}ms | ${summary}`,
      'warn',
    );
  }

  // Video image: on a visible page a playing stream must render new frames.
  if (playing && d.visibility === 'visible') {
    const renderAge = d.lastRenderAgeMs;
    const noFrameYet = renderAge === null && now - stateSinceMs > 2500;
    const frozen = noFrameYet || (renderAge !== null && renderAge > 1500);
    if (frozen) {
      if (!videoFrozenLogged || now - videoFrozenWarnAtMs > 5000) {
        videoFrozenLogged = true;
        videoFrozenWarnAtMs = now;
        log(
          `STALL video: no rendered frame for ${renderAge === null ? 'never' : `${Math.round(renderAge)}ms`} | ${summary}`,
          'warn',
        );
      }
    } else if (videoFrozenLogged) {
      videoFrozenLogged = false;
      log(`video frames again (last render ${renderAge ?? 0}ms ago) | ${summary}`);
    }
  } else if (!playing) {
    videoFrozenLogged = false;
  }

  // AudioContext state changes: a suspended context freezes the clock.
  const ctxState = d.audio.contextState;
  if (ctxState !== prevCtxState) {
    if (prevCtxState !== undefined) {
      const warn = playing && ctxState !== 'running';
      log(
        `audio ctx state ${prevCtxState} -> ${ctxState} (st=${d.state}, vis=${d.visibility}) | ${summary}`,
        warn ? 'warn' : 'info',
      );
    }
    prevCtxState = ctxState;
  }

  // Decoder backlog. Large bursts of packets arrive at once to fill the 10 s
  // buffer, so the audio queue can spike while it decodes a burst.
  if ((d.videoDecodeQueue > 32 || d.audioDecodeQueue > 200) && now - lastQueueWarnMs > 3000) {
    lastQueueWarnMs = now;
    log(`decode queue high (video=${d.videoDecodeQueue}, audio=${d.audioDecodeQueue}) | ${summary}`, 'warn');
  }

  // Audio decode output.
  if (playing && d.lastAudioDataAgeMs !== null && d.lastAudioDataAgeMs > 3000 && now - lastAudioWarnMs > 5000) {
    lastAudioWarnMs = now;
    log(`no audio decoded for ${Math.round(d.lastAudioDataAgeMs)}ms | ${summary}`, 'warn');
  }
}

setInterval(() => {
  tickCount++;
  const d = player.getDiagnostics();
  const summary = formatDiag(d);
  if (d.state === 'playing' || tickCount % 5 === 0) log(`diag ${summary}`);
  checkWatchdog(d, summary);
}, 1000);

function updateTimeDisplay(): void {
  const pos = player.position;
  const dur = player.duration;
  if (!dragging) seekSlider.value = String(pos);
  timeLabel.textContent = `${pos.toFixed(2)} / ${dur.toFixed(2)}`;
  requestAnimationFrame(updateTimeDisplay);
}

window.addEventListener('beforeunload', () => player.destroy());

updateStatus();
requestAnimationFrame(updateTimeDisplay);

const net = (navigator as unknown as {
  connection?: { effectiveType?: string; downlink?: number; rtt?: number; saveData?: boolean };
}).connection;
const netText = net
  ? `${net.effectiveType ?? '?'} dl=${net.downlink ?? '?'}Mbps rtt=${net.rtt ?? '?'}ms save=${net.saveData ?? '?'}`
  : 'n/a';
const memoryGb = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
log(
  `page ${location.protocol}//${location.host} · session=${SESSION} · secure=${window.isSecureContext} · ` +
    `VideoDecoder=${'VideoDecoder' in window} · WebGPU=${'gpu' in navigator} · vconsole=${vconsoleActive ? 'on' : 'off'}`,
);
log(
  `env ua="${navigator.userAgent}" screen=${screen.width}x${screen.height} dpr=${window.devicePixelRatio} ` +
    `cores=${navigator.hardwareConcurrency ?? '?'} mem=${memoryGb ?? '?'}GB net=${netText}`,
);
if (!window.isSecureContext) {
  statusLabel.textContent = `https://${location.hostname}:${location.port || 8081}/ adresini açın (güvenli bağlam gerekli).`;
}

player
  .connect()
  .then(() => {
    log('connected');
    updateStatus();
  })
  .catch((err: unknown) => {
    log(`connect failed: ${String(err)}`, 'error');
    statusLabel.textContent = 'Connection failed. Is the test server running?';
  });
