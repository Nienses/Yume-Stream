// Shared CDN source metadata for the controller-only server checks.
// The server never fetches media; the fixtures only describe HLS packages.

export function mainSource({ duration = 6, label = 'Test video' } = {}) {
  return {
    label,
    duration,
    video: { width: 640, height: 360, frameRate: 30 },
    audio: { codec: 'mp4a.40.2', sampleRate: 48000, channels: 2 },
    // Deliberately highest first: the server sorts renditions by bitrate.
    renditions: [
      { width: 640, height: 360, bitrate: 800000, codec: 'avc1.64001e', uri: 'https://cdn.example/main/360p/index.m3u8' },
      { width: 320, height: 180, bitrate: 250000, codec: 'avc1.64000d', uri: 'https://cdn.example/main/180p/index.m3u8' },
    ],
    audioUri: 'https://cdn.example/main/audio/index.m3u8',
  };
}

export function clipSource({ duration = 3, label = 'Insert clip' } = {}) {
  return {
    label,
    duration,
    video: { width: 640, height: 360, frameRate: 30 },
    audio: { codec: 'mp4a.40.2', sampleRate: 48000, channels: 2 },
    renditions: [
      { width: 320, height: 180, bitrate: 250000, codec: 'avc1.64000d', uri: 'https://cdn.example/clip/180p/index.m3u8' },
    ],
    audioUri: 'https://cdn.example/clip/audio/index.m3u8',
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(fn, label, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = fn();
    if (value) return value;
    await sleep(20);
  }
  throw new Error(`Timeout waiting for ${label}`);
}
