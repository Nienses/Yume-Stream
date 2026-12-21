/**
 * Small test page for the browser client.
 * Connects to the test server stream "demo" and shows the video with
 * minimal controls (play/pause, seek, volume) and an event log.
 */

import { YumeStream } from '@yume-stream/client';

const canvas = document.querySelector<HTMLCanvasElement>('#video')!;
const playButton = document.querySelector<HTMLButtonElement>('#play')!;
const seekSlider = document.querySelector<HTMLInputElement>('#seek')!;
const timeLabel = document.querySelector<HTMLSpanElement>('#time')!;
const volumeSlider = document.querySelector<HTMLInputElement>('#volume')!;
const qualitySelect = document.querySelector<HTMLSelectElement>('#quality')!;
const rateSelect = document.querySelector<HTMLSelectElement>('#rate')!;
const videoCheckbox = document.querySelector<HTMLInputElement>('#video-enabled')!;
const statusLabel = document.querySelector<HTMLParagraphElement>('#status')!;
const logBox = document.querySelector<HTMLPreElement>('#log')!;

// Under HTTPS the test server proxies /ws on the page's own origin.
const WS_URL =
  location.protocol === 'https:' ? `wss://${location.host}/ws` : `ws://${location.hostname}:8080/ws`;

function log(message: string): void {
  const now = new Date().toLocaleTimeString();
  logBox.textContent += `[${now}] ${message}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

function updateStatus(): void {
  const state = player.state;
  const backend = player.backend ?? 'none';
  const rendition = player.activeRendition ?? '-';
  const quality = player.quality;
  statusLabel.textContent =
    `state: ${state} · renderer: ${backend} · rendition: ${rendition} · quality: ${quality} · ` +
    `rate: ${player.playbackRate}x · video: ${player.videoEnabled ? 'on' : 'off'} · stream: demo`;
  playButton.textContent = state === 'playing' ? 'Pause' : state === 'ended' ? 'Restart' : 'Play';
}

function syncQualitySelect(): void {
  const quality = player.quality;
  qualitySelect.value = quality === 'auto' ? 'auto' : String(quality);
}

const player = new YumeStream({ url: WS_URL, streamId: 'demo', canvas });

// Debug hook for the browser console and tests.
(window as unknown as { __yume?: YumeStream }).__yume = player;

player.on('info', (info) => {
  const a = info.attributes;
  log(
    `info epoch=${a.epoch} duration=${a.duration.toFixed(2)}s start=${a.startTime.toFixed(2)}s ` +
      `codec=${a.video.codec} ${a.video.width}x${a.video.height}@${a.video.frameRate}`,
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
  updateStatus();
});

player.on('quality', (q) => {
  log(`quality -> rendition ${q.rendition} (${Math.round(q.bitrate / 1000)} kbps, ${q.auto ? 'auto' : 'manual'})`);
  syncQualitySelect();
  updateStatus();
});

player.on('state', (state) => {
  log(`state -> ${state}`);
  updateStatus();
});

player.on('ended', () => log('stream ended'));

player.on('error', (error) => {
  log(`ERROR: ${error.message}`);
  if (!window.isSecureContext) {
    log(`Insecure context (${location.protocol}//${location.host}). Open https://${location.hostname}:${location.port || 8081}/ and accept the certificate warning.`);
  }
  updateStatus();
});

playButton.addEventListener('click', async () => {
  if (player.state === 'playing') {
    player.pause();
  } else {
    await player.play().catch((err: unknown) => log(`play failed: ${String(err)}`));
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
    log(`setQuality failed: ${String(err)}`);
  }
  updateStatus();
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

log(
  `page ${location.protocol}//${location.host} · secure=${window.isSecureContext} · ` +
    `VideoDecoder=${'VideoDecoder' in window} · WebGPU=${'gpu' in navigator}`,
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
    log(`connect failed: ${String(err)}`);
    statusLabel.textContent = 'Connection failed. Is the test server running?';
  });
