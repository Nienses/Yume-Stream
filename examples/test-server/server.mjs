/**
 * Yume-Stream test server.
 *
 * Starts:
 *   1. a Yume-Stream control server (HTTP + WebSocket) on port 8080: plan,
 *      interrupts and session messages only; it never handles media bytes
 *   2. a static file server for the test page on port 8081, which also serves
 *      the HLS packages (m3u8 + fMP4) as the test CDN under /cdn/
 *
 * Before the servers start, the test video and clip are packaged into HLS
 * (tmp/example-cdn/) so the client can fetch and decode them directly.
 *
 * Run:  npm run example
 * Open: http://localhost:8081
 *
 * Run on the local network:  npm run example -- --host --https
 * Open: https://<this-machine-ip>:8081
 *
 * WebCodecs and AudioWorklet need a secure context. Browsers only allow them
 * on localhost or HTTPS, so use --https for other devices.
 *
 * Env:
 *   PORT       media server port (default 8080)
 *   PAGE_PORT  test page port  (default 8081)
 *   MEDIA      path to the source video (default media/test4.mp4, auto-created)
 *   HOST       listen address (default 127.0.0.1)
 *
 * Args:
 *   --host            listen on all interfaces (0.0.0.0)
 *   --host=<address>  listen on a specific address
 *   --https           serve the test page and WebSocket over HTTPS/WSS
 *                     (self-signed certificate, generated with openssl)
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect as connectTcp } from 'node:net';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createYumeServer } from '@yume-stream/server';
import { packageHls } from '@yume-stream/packager';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const clientDir = path.resolve(here, '../test-client');

const port = Number(process.env.PORT ?? 8080);
const pagePort = Number(process.env.PAGE_PORT ?? 8081);
const mediaPath = path.resolve(root, process.env.MEDIA ?? 'media/test4.mp4');

// Listen address: --host (all interfaces), --host=<address>, or the HOST env.
let host = process.env.HOST ?? '127.0.0.1';
{
  const args = process.argv.slice(2);
  const i = args.indexOf('--host');
  const eq = args.find((a) => a.startsWith('--host='));
  if (eq) host = eq.slice('--host='.length) || '0.0.0.0';
  else if (i !== -1) {
    const next = args[i + 1];
    host = next && !next.startsWith('-') ? next : '0.0.0.0';
  }
}
const exposed = host === '0.0.0.0' || host === '::';
const useHttps = process.argv.includes('--https');

// Create a test video when there is none, so the example works on a fresh clone.
if (!existsSync(mediaPath)) {
  console.log(`No test video at ${mediaPath}, generating one with ffmpeg...`);
  mkdirSync(path.dirname(mediaPath), { recursive: true });
  const result = spawnSync(
    'ffmpeg',
    [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1024x576:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-vf', "lutrgb=r='val/3':g='val/3':b='val/3'",
      '-t', '39.775',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ac', '2',
      mediaPath,
    ],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    console.error('ffmpeg is required to generate the test video.');
    process.exit(1);
  }
}

// Short clip used by the test page's interrupt buttons (insert, cut).
const clipPath = path.resolve(root, 'media/clip.mp4');
if (!existsSync(clipPath)) {
  console.log(`No clip at ${clipPath}, generating one with ffmpeg...`);
  mkdirSync(path.dirname(clipPath), { recursive: true });
  const result = spawnSync(
    'ffmpeg',
    [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1024x576:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
      '-t', '6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      clipPath,
    ],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) {
    console.error('ffmpeg is required to generate the test clip.');
    process.exit(1);
  }
}

// Sample subtitle tracks used by the test page (SRT, WebVTT and ASS).
// They cover the first seconds and cues at 20 s and 30 s of the test video.
const subtitleDir = path.join(root, 'media');
const sampleSubtitles = {
  srt: path.join(subtitleDir, 'sub-en.srt'),
  vtt: path.join(subtitleDir, 'sub-tr.vtt'),
  ass: path.join(subtitleDir, 'sub-en.ass'),
};
if (!existsSync(sampleSubtitles.srt) || !existsSync(sampleSubtitles.vtt) || !existsSync(sampleSubtitles.ass)) {
  mkdirSync(subtitleDir, { recursive: true });
  if (!existsSync(sampleSubtitles.srt)) {
    writeFileSync(
      sampleSubtitles.srt,
      [
        '1',
        '00:00:00,500 --> 00:00:02,500',
        'CUE1 EN SRT',
        '',
        '2',
        '00:00:02,500 --> 00:00:04,500',
        'CUE2 EN SRT two lines',
        'second line',
        '',
        '3',
        '00:00:04,500 --> 00:00:06,500',
        'CUE3 İstanbul ğüşiöç',
        '',
        '4',
        '00:00:20,000 --> 00:00:22,000',
        'CUE4 20 seconds',
        '',
        '5',
        '00:00:30,000 --> 00:00:32,000',
        'CUE5 30 seconds',
        '',
      ].join('\n'),
    );
  }
  if (!existsSync(sampleSubtitles.vtt)) {
    writeFileSync(
      sampleSubtitles.vtt,
      [
        'WEBVTT',
        '',
        'cue1',
        '00:00:00.500 --> 00:00:02.500',
        'CUE1 TR VTT',
        '',
        'cue2',
        '00:00:02.500 --> 00:00:04.500',
        'CUE2 Türkçe WebVTT',
        'satır iki',
        '',
        'cue3',
        '00:00:04.500 --> 00:00:06.500',
        'CUE3 ĞÜŞİÖÇ',
        '',
        'cue4',
        '00:00:20.000 --> 00:00:22.000',
        'CUE4 20 saniye',
        '',
      ].join('\n'),
    );
  }
  if (!existsSync(sampleSubtitles.ass)) {
    writeFileSync(
      sampleSubtitles.ass,
      [
        '[Script Info]',
        'ScriptType: v4.00+',
        'PlayResX: 1280',
        'PlayResY: 720',
        'WrapStyle: 0',
        '',
        '[V4+ Styles]',
        'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
        'Style: Default,Liberation Sans,56,&H00FFFFFF,&H000000FF,&H00101010,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,36,1',
        '',
        '[Events]',
        'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
        'Dialogue: 0,0:00:00.50,0:00:02.50,Default,,0,0,0,,CUE1 ASS',
        'Dialogue: 0,0:00:02.50,0:00:04.50,Default,,0,0,0,,{\\an8}CUE2 ASS top',
        'Dialogue: 0,0:00:04.50,0:00:06.50,Default,,0,0,0,,{\\c&H00FFFF&}CUE3 ASS ğüşiöç',
        'Dialogue: 0,0:00:20.00,0:00:22.00,Default,,0,0,0,,CUE4 ASS 20s',
        'Dialogue: 0,0:00:30.00,0:00:32.00,Default,,0,0,0,,CUE5 ASS 30s',
        '',
      ].join('\n'),
    );
  }
}

// Font file for the ASS sample track. SubtitlesOctopus loads it in its worker.
const testFontPath = path.join(subtitleDir, 'test-font.ttf');
if (!existsSync(testFontPath)) {
  const fontCandidates = [
    '/usr/share/fonts/liberation/LiberationSans-Regular.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    '/usr/share/fonts/liberation2/LiberationSans-Regular.ttf',
    '/usr/share/fonts/noto/NotoSans-Regular.ttf',
    '/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/Library/Fonts/Arial.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
    'C:\\Windows\\Fonts\\arial.ttf',
  ];
  for (const candidate of fontCandidates) {
    if (!existsSync(candidate)) continue;
    copyFileSync(candidate, testFontPath);
    break;
  }
  if (!existsSync(testFontPath)) {
    console.warn('No system font found for the ASS sample; using the SubtitlesOctopus fallback font.');
  }
}

// ---- HLS packages served by the test CDN (page server /cdn/) ----
// The control server never touches media. Each source is packaged once into
// tmp/example-cdn/<key>/ (HLS m3u8 + fMP4) and served as static files.
const cdnRoot = path.join(root, 'tmp/example-cdn');
mkdirSync(cdnRoot, { recursive: true });
const ladder = [
  { height: 180, videoBitrate: 250000 },
  { height: 240, videoBitrate: 450000 },
  { height: 360, videoBitrate: 900000 },
  { height: 1080, videoBitrate: 6000000 },
];
const packageKey = (sourceId, file) => {
  const st = statSync(file);
  const ladderKey = ladder.map((r) => `${r.height}:${r.videoBitrate}`).join('_');
  return `${sourceId}-${path.basename(file)}-${st.size}-${Math.round(st.mtimeMs)}-${ladderKey}-ultrafast-v1`;
};
const cdnPackages = new Map();
async function ensureSourcePackage(sourceId, file) {
  const dirName = packageKey(sourceId, file);
  const dir = path.join(cdnRoot, dirName);
  const metaPath = path.join(dir, 'metadata.json');
  let metadata;
  if (existsSync(metaPath)) {
    metadata = JSON.parse(readFileSync(metaPath, 'utf8'));
  } else {
    console.log(`Packaging "${sourceId}" into HLS for the test CDN...`);
    mkdirSync(dir, { recursive: true });
    metadata = await packageHls(file, dir, { renditions: ladder, preset: 'ultrafast', audioBitrate: 128000 });
  }
  cdnPackages.set(dirName, dir);
  const base = `/cdn/${dirName}`;
  return {
    duration: metadata.duration,
    video: { width: metadata.video.width, height: metadata.video.height, frameRate: metadata.video.frameRate },
    audio: metadata.audio,
    renditions: metadata.renditions.map((r) => ({
      width: r.width,
      height: r.height,
      bitrate: r.bitrate,
      codec: r.codec,
      uri: `${base}/${r.uri}`,
    })),
    audioUri: metadata.audioUri ? `${base}/${metadata.audioUri}` : null,
  };
}
const mainSource = await ensureSourcePackage('main', mediaPath);
const clipSource = await ensureSourcePackage('clip', clipPath);

// Subtitle files are served under the CDN path too.
const subtitleFiles = new Map([
  ['sub-en.srt', sampleSubtitles.srt],
  ['sub-tr.vtt', sampleSubtitles.vtt],
  ['sub-en.ass', sampleSubtitles.ass],
]);

// ---- Yume-Stream control server ----
const yume = await createYumeServer({ port, host });
yume.addSource('main', { ...mainSource, label: 'Test video' });
yume.addSource('clip', { ...clipSource, label: 'Insert clip' });
yume.createStream({
  id: 'demo',
  sourceId: 'main',
  title: 'Yume-Stream demo',
  // Small quality ladder so quality switching and ABR can be tried with the test video.
  // The 1080p step is upscaled from the test source and uses a high bitrate.
  subtitles: [
    { id: 'en-srt', label: 'English (SRT)', language: 'en', uri: '/cdn/subs/sub-en.srt' },
    { id: 'tr-vtt', label: 'Türkçe (VTT)', language: 'tr', uri: '/cdn/subs/sub-tr.vtt' },
    { id: 'en-ass', label: 'English (ASS)', language: 'en', uri: '/cdn/subs/sub-en.ass' },
  ],
});
console.log(`Source "main": ${mainSource.duration.toFixed(1)}s, ${mainSource.video.width}x${mainSource.video.height} @ ${mainSource.video.frameRate}fps`);
const demo = yume.getStreams().find((s) => s.attributes.streamId === 'demo');
if (demo) {
  const ladderText = demo.attributes.renditions
    .map((r) => `${r.index}: ${r.width}x${r.height} @ ${Math.round(r.bitrate / 1000)} kbps (${r.codec})`)
    .join(', ');
  console.log(`Renditions:         ${ladderText}`);
}
const shownHost = exposed ? '<this-machine-ip>' : host;
const lanAddresses = Object.values(networkInterfaces())
  .flat()
  .filter((a) => a && a.family === 'IPv4' && !a.internal)
  .map((a) => a.address);
const httpProto = useHttps ? 'https' : 'http';
console.log(`Yume-Stream server: ws://${shownHost}:${yume.port}/ws  (stream id: "demo")`);
console.log(`Stream list:        http://${shownHost}:${yume.port}/streams`);
console.log(`Test CDN:           ${httpProto}://${shownHost}:${pagePort}/cdn/  (HLS packages on the page origin)`);
if (exposed) {
  for (const address of lanAddresses) {
    if (useHttps) {
      console.log(`LAN: page https://${address}:${pagePort}  ·  ws wss://${address}:${pagePort}/ws (same port as page)`);
    } else {
      console.log(`LAN: page http://${address}:${pagePort}  ·  ws ws://${address}:${yume.port}/ws`);
    }
  }
}

// Self-signed certificate for HTTPS (WebCodecs needs a secure context).
function makeCertificate() {
  const dir = path.join(root, 'media');
  mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, 'test-server-key.pem');
  const certPath = path.join(dir, 'test-server-cert.pem');
  const san = ['DNS:localhost', 'IP:127.0.0.1', ...lanAddresses.map((a) => `IP:${a}`)].join(',');
  const result = spawnSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '30',
      '-keyout', keyPath, '-out', certPath,
      '-subj', '/CN=yume-stream-test', '-addext', `subjectAltName=${san}`,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' },
  );
  if (result.status !== 0) {
    console.error('openssl is required for --https. Error:', result.stderr ?? result.error);
    process.exit(1);
  }
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
}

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
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff2': 'font/woff2',
};

// SubtitlesOctopus files, served from the libass-wasm dev dependency for the
// test page's ASS track. Apps that use the client library host these files
// themselves and pass their URLs in subtitles.octopus.
const octopusDir = path.join(root, 'node_modules/libass-wasm/dist/js');
const octopusFiles = new Set([
  'subtitles-octopus.js',
  'subtitles-octopus-worker.js',
  'subtitles-octopus-worker-legacy.js',
  'subtitles-octopus-worker.wasm',
]);

// Diagnostic log lines sent by clients (page /diag POST). Kept in memory so
// the server owner can read them with GET /diag while debugging a device.
const MAX_DIAG_ENTRIES = 2000;
const diagLog = [];

const pageHandler = (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const urlPath = url.pathname;
  if (urlPath === '/diag') {
    if (req.method === 'POST') {
      let body = '';
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size <= 512 * 1024) body += chunk.toString('utf8');
      });
      req.on('end', () => {
        try {
          const data = JSON.parse(body);
          const session = typeof data.session === 'string' ? data.session.slice(0, 32) : 'unknown';
          const entries = Array.isArray(data.entries) ? data.entries : [];
          const receivedAt = Date.now();
          for (const entry of entries) {
            if (!entry || typeof entry.msg !== 'string') continue;
            diagLog.push({
              receivedAt,
              t: typeof entry.t === 'number' ? entry.t : receivedAt,
              session,
              level: typeof entry.level === 'string' ? entry.level.slice(0, 8) : 'info',
              msg: entry.msg.slice(0, 4000),
            });
          }
          while (diagLog.length > MAX_DIAG_ENTRIES) diagLog.shift();
        } catch {
          // Ignore malformed diagnostic bodies.
        }
        res.writeHead(204);
        res.end();
      });
      return;
    }
    if (req.method === 'GET') {
      if (url.searchParams.has('clear')) diagLog.length = 0;
      const limit = Number(url.searchParams.get('limit') ?? 500);
      const entries = diagLog.slice(-Math.min(Math.max(1, limit), MAX_DIAG_ENTRIES));
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ count: diagLog.length, now: Date.now(), entries }, null, 2));
      return;
    }
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return;
  }
  if (urlPath.startsWith('/cdn/')) {
    const rest = urlPath.slice('/cdn/'.length);
    let filePath = null;
    if (rest.startsWith('subs/')) {
      filePath = subtitleFiles.get(rest.slice('subs/'.length)) ?? null;
    } else {
      const slash = rest.indexOf('/');
      const dirName = slash < 0 ? '' : rest.slice(0, slash);
      const rel = slash < 0 ? '' : rest.slice(slash + 1);
      const dir = cdnPackages.get(dirName);
      if (dir && rel) {
        const candidate = path.resolve(dir, rel);
        if (candidate.startsWith(dir + path.sep) && existsSync(candidate) && statSync(candidate).isFile()) {
          filePath = candidate;
        }
      }
    }
    if (!filePath) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*' });
      res.end('Not found');
      return;
    }
    const CDN_MIME = {
      '.m3u8': 'application/vnd.apple.mpegurl',
      '.m4s': 'video/iso.segment',
      '.mp4': 'video/mp4',
      '.json': 'application/json',
      '.srt': 'text/plain; charset=utf-8',
      '.vtt': 'text/vtt; charset=utf-8',
      '.ass': 'text/plain; charset=utf-8',
    };
    res.writeHead(200, {
      'content-type': CDN_MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    });
    createReadStream(filePath).pipe(res);
    return;
  }
  if (urlPath.startsWith('/octopus/')) {
    const name = urlPath.slice('/octopus/'.length);
    const filePath = path.join(octopusDir, name);
    if (!octopusFiles.has(name) || !existsSync(filePath)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    createReadStream(filePath).pipe(res);
    return;
  }
  if (urlPath === '/fonts/test-font.ttf') {
    const filePath = path.join(root, 'media/test-font.ttf');
    if (!existsSync(filePath)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'font/ttf', 'cache-control': 'no-store' });
    createReadStream(filePath).pipe(res);
    return;
  }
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
};

const pageServer = useHttps ? createHttpsServer(makeCertificate(), pageHandler) : createServer(pageHandler);

// With --https the page and the WebSocket share one origin and port.
// Forward /ws upgrades on the page server to the Yume-Stream media server.
if (useHttps) {
  pageServer.on('upgrade', (req, socket, head) => {
    const urlPath = new URL(req.url ?? '/', 'https://localhost').pathname;
    if (urlPath !== '/ws') {
      socket.destroy();
      return;
    }
    const upstream = connectTcp(yume.port, exposed ? '127.0.0.1' : host, () => {
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      raw += '\r\n';
      upstream.write(raw);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
}

pageServer.listen(pagePort, host, () => {
  console.log(`Test page:          ${httpProto}://${exposed ? 'localhost' : host}:${pagePort}`);
  console.log(`Client diagnostics: ${httpProto}://${exposed ? 'localhost' : host}:${pagePort}/diag  (GET to read, ?clear=1 to reset)`);
  if (useHttps) {
    console.log('HTTPS uses a self-signed certificate: accept the browser warning once.');
  }
});

const shutdown = () => {
  pageServer.close();
  void yume.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
