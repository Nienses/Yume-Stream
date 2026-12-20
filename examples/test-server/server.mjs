/**
 * Yume-Stream test server.
 *
 * Starts:
 *   1. a Yume-Stream media server (HTTP + WebSocket) on port 8080
 *   2. a small static file server for the test page on port 8081
 *
 * Run:  npm run example
 * Open: http://localhost:8081
 *
 * Env:
 *   PORT       media server port (default 8080)
 *   PAGE_PORT  test page port  (default 8081)
 *   MEDIA      path to the source video (default media/test.mp4, auto-created)
 */

import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createYumeServer } from '@yume-stream/server';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const clientDir = path.resolve(here, '../test-client');

const port = Number(process.env.PORT ?? 8080);
const pagePort = Number(process.env.PAGE_PORT ?? 8081);
const mediaPath = path.resolve(root, process.env.MEDIA ?? 'media/test.mp4');

// Create a test video when there is none, so the example works on a fresh clone.
if (!existsSync(mediaPath)) {
  console.log(`No test video at ${mediaPath}, generating one with ffmpeg...`);
  mkdirSync(path.dirname(mediaPath), { recursive: true });
  const result = spawnSync(
    'ffmpeg',
    [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      mediaPath,
    ],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    console.error('ffmpeg is required to generate the test video.');
    process.exit(1);
  }
}

// ---- Yume-Stream media server ----
const yume = await createYumeServer({ port, host: '127.0.0.1' });
const source = await yume.addSource('main', mediaPath, { label: 'Test video' });
await yume.createStream({
  id: 'demo',
  sourceId: 'main',
  title: 'Yume-Stream demo',
  // Small quality ladder so quality switching and ABR can be tried with the test video.
  renditions: [
    { height: 360, videoBitrate: '900k' },
    { height: 240, videoBitrate: '450k' },
    { height: 180, videoBitrate: '250k' },
  ],
});
console.log(`Source "main": ${source.duration.toFixed(1)}s, ${source.video.width}x${source.video.height} @ ${source.video.frameRate}fps`);
const demo = yume.getStreams().find((s) => s.attributes.streamId === 'demo');
if (demo) {
  const ladder = demo.attributes.renditions
    .map((r) => `${r.index}: ${r.width}x${r.height} @ ${Math.round(r.bitrate / 1000)} kbps (${r.codec})`)
    .join(', ');
  console.log(`Renditions:         ${ladder}`);
}
console.log(`Yume-Stream server: ws://127.0.0.1:${yume.port}/ws  (stream id: "demo")`);
console.log(`Stream list:        http://127.0.0.1:${yume.port}/streams`);

// ---- Static server for the test page ----
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const pageServer = createServer((req, res) => {
  const urlPath = new URL(req.url ?? '/', 'http://localhost').pathname;
  const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.resolve(clientDir, relative);
  if (!filePath.startsWith(clientDir + path.sep) && filePath !== path.join(clientDir, 'index.html')) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  res.writeHead(200, {
    'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  });
  createReadStream(filePath).pipe(res);
});

pageServer.listen(pagePort, '127.0.0.1', () => {
  console.log(`Test page:          http://localhost:${pagePort}`);
});

const shutdown = () => {
  pageServer.close();
  void yume.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
