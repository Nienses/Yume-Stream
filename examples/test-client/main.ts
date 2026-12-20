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
const statusLabel = document.querySelector<HTMLParagraphElement>('#status')!;
const logBox = document.querySelector<HTMLPreElement>('#log')!;

const WS_URL = `ws://${location.hostname}:8080/ws`;

function log(message: string): void {
  const now = new Date().toLocaleTimeString();
  logBox.textContent += `[${now}] ${message}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

function updateStatus(): void {
  const state = player.state;
  const backend = player.backend ?? 'none';
  statusLabel.textContent = `state: ${state} · renderer: ${backend} · stream: demo`;
  playButton.textContent = state === 'playing' ? 'Pause' : state === 'ended' ? 'Restart' : 'Play';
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
  updateStatus();
});

player.on('state', (state) => {
  log(`state -> ${state}`);
  updateStatus();
});

player.on('ended', () => log('stream ended'));

player.on('error', (error) => {
  log(`ERROR: ${error.message}`);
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
