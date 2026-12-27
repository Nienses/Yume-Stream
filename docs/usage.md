# Usage guide

This guide shows how to publish one media file with Yume-Stream and play it
in a browser page:

1. Package the media into HLS for a CDN.
2. Upload the package to a static host and allow CORS for your page.
3. Run the Yume-Stream controller server and register the package.
4. Add the browser client to your page and control it from your own UI.

Yume-Stream is early development. The API and the behavior can change at
any time. This guide describes the code at `main` commit `bd1d42e`
(27 December 2026). For every method and type, see the
[API reference](api.md). For the design, see
[docs/architecture.md](architecture.md).

## 1. What you need

- **Node.js 24 or newer.**
- **`ffmpeg` and `ffprobe` in `PATH`** with `libx264` and the native AAC
  encoder. Only packaging uses them. The Yume-Stream server does not run
  ffmpeg.
- **A static file host (CDN)** for the HLS package and subtitle files.
  It must serve the files over HTTP or HTTPS and allow CORS for your page
  origin.
- **A Chromium browser with WebCodecs** (Chrome or Edge). The page must be
  in a secure context: HTTPS, or `http://localhost`. WebCodecs is not
  available on a plain HTTP page from another host. WebGPU is used when the
  browser has it; otherwise the client uses WebGL2.
- **Subtitles for ASS/SSA:** the SubtitlesOctopus files (the script and the
  WebAssembly worker) hosted by you. SRT and WebVTT need no extra files.

The repository contains four npm workspace packages:

| Package | Role |
|---|---|
| `@yume-stream/protocol` | Shared types, timeline instructions, JSON control message shapes. |
| `@yume-stream/packager` | CLI `yume-package` and `packageHls()`: media file to HLS VOD package. |
| `@yume-stream/server` | Node.js controller server: streams, sessions, interrupt plan. No media. |
| `@yume-stream/client` | Browser client: CDN fetch, fMP4 demux, WebCodecs decode, WebGPU/WebGL2 render, controls. |

Install and build the workspace:

```bash
npm install
npm run build
```

The packages are not set up as a published release yet; inside this
repository, import them by their package names after `npm run build`. For
your own page, bundle the client with your usual bundler (the example page
uses esbuild through `npm run build:example`).

## 2. Try the example first

```bash
npm run example
```

Open <http://localhost:8081> in Chrome or Edge and press **Play**.

What the example does:

- Creates `media/test4.mp4` and `media/clip.mp4` with ffmpeg if they do not
  exist.
- Packages both into HLS with `yume-package` logic into `tmp/example-cdn/`
  (180p, 240p, 360p, 1080p, one shared AAC audio playlist).
- Serves the packages as a local test CDN under `/cdn/` with
  `access-control-allow-origin: *`.
- Runs the controller server on port 8080 (`ws://localhost:8080/ws`). The
  stream ID is `demo`, and `clip` exists for the interrupt buttons.
- Serves sample subtitles (SRT, WebVTT, ASS) and the SubtitlesOctopus files
  from the `libass-wasm` dev dependency.

Settings:

| Setting | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Controller server port (HTTP + WebSocket). |
| `PAGE_PORT` | `8081` | Test page and test CDN port. |
| `MEDIA` | `media/test4.mp4` | Source video for the `main` source. |
| `HOST` | `127.0.0.1` | Listen address. |
| `--host` | | Listen on all interfaces (`0.0.0.0`). |
| `--host=<address>` | | Listen on a specific address. |
| `--https` | off | Serve the page and WebSocket over HTTPS/WSS with a self-signed certificate (made with `openssl`). Needed for other devices on the LAN, because WebCodecs needs a secure context. |

The page has controls for play/pause, seek, volume, quality, subtitles,
playback rate, video on/off, video filters, screenshots, and session
interrupts (insert, cut, mute audio, mute video, clear). It also logs
diagnostics. For Docker, see the [README](../README.md).

## 3. Publish your media

### 3.1 Package the video

One command turns one media file into an HLS VOD package for a CDN:

```bash
npx yume-package media/test4.mp4
# writes media/test4-hls/
```

The output directory is optional. Without it, the package goes to
`<input name>-hls` next to the input file. Give the directory and the
quality ladder when you want control:

```bash
npx yume-package media/test4.mp4 /path/to/cdn/main \
  --renditions 180p:250k,240p:450k,360p:900k,1080p:6000k
```

Default behavior:

- **Quality ladder:** the 1080p, 720p, 480p and 360p steps that are not
  larger than the source, plus the source height. The source is never
  cropped, so a 576p source gives 360p, 480p and 576p.
- **Bitrates:** 4 Mbps at 1000p and up, 2.5 Mbps at 700p and up, 1.2 Mbps at
  450p and up, 700 kbps at 330p and up, 400 kbps below that. A bitrate in
  the ladder overrides this.
- **Video:** H.264 High, yuv420p, no B-frames, one IDR keyframe per
  segment. `--preset` defaults to `veryfast`.
- **Audio:** AAC-LC at 48 kHz, stereo (or mono if the source is mono),
  `--audio-bitrate` defaults to `128k`. One audio playlist is shared by all
  video variants (HLS audio group). A source without audio gets no audio
  playlist.
- **Segments:** 2 s segments and keyframes; change with `--segment`.
- **Metadata:** `metadata.json` describes the package in the shape that
  `addSource()` takes.

Output layout:

```
<out>/master.m3u8                 audio group + one variant per rendition
<out>/<height>p/index.m3u8        video-only media playlist
<out>/<height>p/init.mp4          fMP4 init segment (avcC)
<out>/<height>p/seg_00000.m4s ... fMP4 media segments
<out>/audio/index.m3u8            shared audio media playlist
<out>/audio/init.mp4
<out>/audio/seg_00000.m4s ...
<out>/metadata.json               source descriptor for addSource()
```

`metadata.json` example:

```json
{
  "duration": 39.775,
  "video": { "width": 1920, "height": 1080, "frameRate": 30 },
  "audio": { "codec": "mp4a.40.2", "sampleRate": 48000, "channels": 2 },
  "renditions": [
    {
      "index": 0,
      "width": 320,
      "height": 180,
      "bitrate": 378000,
      "codec": "avc1.64000d",
      "uri": "180p/index.m3u8"
    }
  ],
  "audioUri": "audio/index.m3u8",
  "segmentSeconds": 2
}
```

Notes:

- `yume-package` replaces the rendition folders and the audio folder that it
  builds in the output directory. Folders from an older package with a
  different ladder are not deleted.
- `--no-overwrite` makes the command fail when the output directory already
  has `metadata.json` or `master.m3u8`.
- `--json` prints the metadata JSON on stdout instead of the summary.
  Progress lines always go to stderr.
- Subtitle files are not packaged. Host them as separate files (see
  [section 8](#8-subtitles)).
- Run `npx yume-package --help` for all options. The full CLI and API
  reference is in [api.md](api.md#yume-streampackager).

### 3.2 Put the package on a CDN

- Upload the whole output directory as static files, for example to
  `https://cdn.example.com/main/`.
- **CORS:** the page origin must be allowed with
  `Access-Control-Allow-Origin` on every file the client fetches: the video
  and audio playlists (`*.m3u8`), `init.mp4`, the media segments (`*.m4s`),
  and the subtitle files. The client fetches these files with `fetch()`.
- **MIME types:** `.m3u8` as `application/vnd.apple.mpegurl`,
  `.m4s` as `video/iso.segment` (or `video/mp4`), `.mp4` as `video/mp4`.
  The client only needs the bytes, but CDN tools and other players expect
  these types.
- Do not rewrite or minify the playlists. All URIs inside the package are
  relative, so the package works at any CDN path or host.
- **HTTP vs HTTPS:** an HTTPS page can not fetch HTTP media. Serve the CDN
  over HTTPS when the page is HTTPS.
- **URLs in `addSource`:** use absolute URLs when the CDN is on another
  host or path than the page. Relative URLs resolve against the page URL in
  the browser, not against the WebSocket server URL.
- `master.m3u8` is for standard HLS players and CDN tools. The Yume-Stream
  client does not fetch it; it uses the rendition and audio playlist URLs
  from the stream info.
- HLS VOD only: live playlists, byte ranges, playlists without
  `#EXT-X-ENDLIST` and encrypted HLS (`#EXT-X-KEY`) are not supported.

### 3.3 Register the source and stream on the server

The controller server only keeps stream definitions, plan state and session
state. It never fetches or sends media bytes. Register the package with the
contents of `metadata.json` and the CDN base URL:

```js
// server.mjs
import { readFileSync } from 'node:fs';
import { createYumeServer } from '@yume-stream/server';

const cdnBase = 'https://cdn.example.com/main';
const metadata = JSON.parse(readFileSync('./metadata.json', 'utf8'));

const server = await createYumeServer({ port: 8080, host: '127.0.0.1' });

server.addSource('main', {
  ...metadata,
  label: 'My video',
  renditions: metadata.renditions.map((r) => ({
    ...r,
    uri: `${cdnBase}/${r.uri}`,
  })),
  audioUri: metadata.audioUri ? `${cdnBase}/${metadata.audioUri}` : null,
});

server.createStream({
  id: 'demo',
  sourceId: 'main',
  title: 'My stream',
  subtitles: [
    { id: 'en', label: 'English', language: 'en', uri: `${cdnBase}/subs/en.vtt` },
  ],
});

console.log(`control: ws://127.0.0.1:${server.port}/ws  stream: demo`);
```

- `metadata.json` has the exact shape that `addSource()` accepts. Extra
  fields such as `segmentSeconds` are ignored.
- `addSource()` validates the metadata and throws on missing or invalid
  fields. It does not check that the URLs respond.
- `createStream()` copies the quality ladder from the main source at
  creation time. Sources and streams can not be replaced while the server
  runs. To change a source, use a new source ID and a new stream, or restart
  the server.
- The server HTTP endpoints are:
  - `GET /streams` — JSON list of streams with their full attributes
    (`getStreams()`).
  - `GET /` — a short text description.
- The WebSocket endpoint is `ws://<host>:<port>/ws`. Every connection is
  one viewer session.
- **No authentication:** the server accepts every WebSocket connection,
  does not check the `Origin` header, and has no session limit or rate
  limit. The `token` field of the client is sent in `hello` but the current
  server ignores it. Run the server on localhost or a trusted network, or
  put it behind your own proxy that adds authentication and TLS.
- For a video with several sources (for example a clip for interrupts),
  register each package with its own `addSource()` call. `clip` in the
  example is a second source used by the insert and cut instructions.

## 4. Play it in the browser

The client renders into a `<canvas>` that you provide. The client sets the
canvas size to the video size (or to the GPU effect output size).

```html
<!doctype html>
<html>
  <body>
    <canvas id="video"></canvas>
    <button id="play">Play</button>
    <label>
      Quality
      <select id="quality"></select>
    </label>
    <script type="module" src="./main.js"></script>
  </body>
</html>
```

```ts
// main.ts
import { YumeStream } from '@yume-stream/client';

const canvas = document.querySelector<HTMLCanvasElement>('#video')!;
const playButton = document.querySelector<HTMLButtonElement>('#play')!;
const qualitySelect = document.querySelector<HTMLSelectElement>('#quality')!;

const stream = new YumeStream({
  url: 'ws://localhost:8080/ws',
  streamId: 'demo',
  canvas,
});

stream.on('error', (error) => console.error('YumeStream error:', error.message));

stream.on('info', (info) => {
  // Sent on connect and after every plan change (new epoch).
  // Fill the UI from info.attributes.
  qualitySelect.replaceChildren();
  for (const r of info.attributes.renditions) {
    qualitySelect.add(
      new Option(`${r.width}x${r.height} · ${Math.round(r.bitrate / 1000)} kbps`, String(r.index)),
    );
  }
  qualitySelect.value = stream.quality === 'auto' ? 'auto' : String(stream.quality);
  qualitySelect.add(new Option('Auto', 'auto'));
});

stream.on('state', (state) => {
  playButton.textContent = state === 'playing' ? 'Pause' : 'Play';
});

qualitySelect.addEventListener('change', () => {
  const value = qualitySelect.value === 'auto' ? 'auto' : Number(qualitySelect.value);
  stream.setQuality(value);
});

await stream.connect(); // resolves after the server's welcome message
console.log('connected');

playButton.addEventListener('click', async () => {
  if (stream.state === 'playing') {
    stream.pause();
  } else {
    // play() must run from a user gesture: the browser only lets the
    // AudioContext start after a click or key press.
    await stream.play();
  }
});

window.addEventListener('beforeunload', () => stream.destroy());
```

Things to know:

- **`connect()` resolves after `welcome`, not after `info`.** The server
  sends `info` right after `welcome`. Do not call `play()` or read
  `streamInfo`, `duration` or the rendition ladder before `info` arrives:
  `play()` returns without doing anything while `info` is missing. Register
  your `info` listener before `connect()` (as above), or wait for the
  `info` event.
- **`play()` needs a user gesture.** The browser blocks audio until the
  page has a click or key press. Call `play()` directly from your button or
  key handler.
- The page must be served by your web server over HTTPS (or
  `http://localhost` for local tests). A `file://` page does not work.
- The page origin is what the CDN CORS rule must allow.
- The server URL is the control server, not the CDN. If you serve the page
  over HTTPS and the control server has no TLS, use a TLS reverse proxy or
  the example server's `--https` mode.
- The client WebSocket URL can be on another port or host than the page.
  Browsers connect WebSocket connections without CORS preflight, but a page
  on HTTPS may only open `wss://` connections, not `ws://`.

## 5. Playback controls

```ts
await stream.play();            // start or resume; from a user gesture
stream.pause();
stream.seek(12.5);              // seconds on the effective (output) timeline
stream.setVolume(0.8);          // 0..1 (clamped)
stream.setPlaybackRate(1.5);    // 0.25..4 (clamped), audio pitch stays the same
stream.setVideoEnabled(false);  // audio continues; canvas holds the last frame
stream.setVideoEnabled(true);   // video starts again from the current position
```

- **Position and duration** are on the effective timeline in seconds. The
  effective timeline includes inserts (so it is longer than the main video)
  and keeps the length of cuts.
- **Playback state** is `'idle'` (connected, not started), `'playing'`,
  `'paused'` or `'ended'`. `ended` fires once at the end; calling `play()`
  in the ended state restarts from 0.
- **Buffer gate:** the player starts or resumes only when about 10 s of
  media are buffered ahead (or the rest of the stream, when less is left).
  Until then the state is `playing` with a `stall` event
  (`reason: 'buffering'`). While playing, the client fetches about 12 s
  ahead; while paused or idle, about 1.5 s.
- **Stalls:** the `stall` event starts when the picture stops for more than
  about 100 ms and ends when frames move again. `reason` is one of
  `'buffering'`, `'quality-switch'`, `'network'`, `'decode'`, `'unknown'`.
  A stall holds audio, video and `position` at the same point.
- **Seek** is local: the server gets no new plan and the epoch does not
  change. The client drops decoded media and fetches segments from the CDN
  for the new position. It keeps up to 96 MB of downloaded segments in
  memory, so seeks inside the cached range make no new CDN requests. A seek
  while playing keeps playing; while paused it stays paused and shows the
  frame at the new position after buffering.
- **Playback rate** is clamped to 0.25 - 4. The audio pitch stays the same
  (WSOLA time stretch). Video and the position follow the rate.
- **Video off:** `setVideoEnabled(false)` stops video fetching and decoding
  and frees decoded frames. Audio keeps playing and the canvas keeps the last
  image. Turning video on again restarts video from the current position;
  while playing, the clock waits until the video buffer is ready again.
- **Hidden tab:** playback continues when the tab is hidden. A Worker timer
  drives the audio scheduling and progress reports, because browser timers
  and `requestAnimationFrame` are throttled or stopped in hidden tabs.

## 6. Quality and ABR

The quality ladder comes from the stream info
(`streamInfo.attributes.renditions`), lowest index first. Each step has
`index`, `width`, `height`, `bitrate` (video + audio) and `codec`.

```ts
stream.setQuality('auto'); // adaptive bitrate (default)
stream.setQuality(0);      // manual: lowest rendition
stream.setQuality(2);      // manual: throws when rendition 2 does not exist

stream.on('quality', (q) => {
  // The rendition that is now decoded: { rendition, bitrate, auto }
});

stream.on('qualitySwitch', (s) => {
  // pending -> applying -> waiting -> done (or cancelled)
  // s.active is true only during the visible gap; show a spinner then.
});
```

- **Default is `'auto'`.** Auto starts on the highest rendition. Every
  500 ms the ABR checks how many seconds of media are buffered ahead:
  - below 1.2 s: step down one rendition (at most once per 1.2 s),
  - at or above 3 s for 6 s: probe one step up,
  - after a step down, the 6 s wait doubles, up to 30 s.
  ABR does not run while paused, while video is off, during a planned video
  mute, in the last 2 s of the stream, or during the first 2.5 s of a
  buffering hold.
- **Switching is local.** `setQuality()` restarts only the video fetch from
  the current position. Audio keeps playing, the position and the epoch do
  not change. `qualitySwitch` reports `pending`, `applying` (the new video
  config arrived), `waiting` (the old frames are used up and the first new
  frame has not been shown), and `done` with `gapMs` (time between the last
  old frame and the first new frame). A switch can also be `cancelled` (for
  example when video is turned off).
- The `quality` getter returns the choice (`'auto'` or the manual index);
  `activeRendition` returns the rendition that is being decoded;
  `qualitySwitching` is true while a switch is in progress.
- Sources other than the main source (insert and cut sources) are expected
  to have a matching rendition index in their own package. The example
  server packages the clip with the same ladder as the main video.

## 7. Interrupts

An interrupt changes the timeline while playback runs: mute a track, insert
another source, or replace a range with another source. All instruction
times are seconds on the **main source's own timeline**. Source IDs are the
IDs from `addSource()`.

| Instruction | Fields | Effect | Duration |
|---|---|---|---|
| `mute` | `track` (`'video'` or `'audio'`), `sourceId` (main), `from`, `to` | Turn one track of the main source off for `[from, to)`. Audio is silence; video holds its last frame. | Same |
| `insert` | `at`, `sourceId`, `in?`, `out?` | Play another source at `at`. The main timeline waits at `at` and continues after the insert. | Grows by `out - in` |
| `cut` | `track`, `sourceId` (main), `at`, `duration`, `with: { sourceId, in? }` | Replace the range `[at, at + duration)` of one track with the other source. The main source keeps running under it. | Same |

Validation rules (an invalid instruction returns an `invalid_instruction`
error and leaves the plan unchanged):

- `mute`: `sourceId` must be the main source; `0 <= from < to`, inside the
  main source.
- `insert`: `at` inside the main timeline; `sourceId` must be registered;
  `0 <= in < out`, inside the inserted source.
- `cut`: `sourceId` must be the main source; `at >= 0`, `duration > 0`;
  `at + duration` inside the main source; `with.sourceId` must be
  registered; `with.in + duration` inside that source.

There are two scopes:

- **Session instructions** come from one browser client. They change only
  that viewer's session:

  ```ts
  // Insert a 3 s clip 0.5 s ahead of the current position.
  const at = stream.position + 0.5;
  stream.applySchedule(
    [{ type: 'insert', at, sourceId: 'clip', in: 0, out: 3 }],
    { replace: true },
  );

  // Mute audio from 20 s to 23 s, then cancel that instruction by its ID.
  stream.applySchedule(
    [{ type: 'mute', track: 'audio', sourceId: 'main', from: 20, to: 23 }],
    { replace: true },
  );
  // IDs are assigned by the server: read info.interrupts or the
  // `interrupt` event.
  const mute = stream.streamInfo?.interrupts.find(
    (i) => i.scope === 'session' && i.instruction.type === 'mute',
  );
  if (mute) stream.cancelInstruction(mute.id);
  ```

  `applySchedule(instructions, { replace: true })` replaces the session's
  unstarted instructions with the new list. Without `replace` (or with
  `replace: false`) the instructions are appended.

- **Video-level rules** belong to the stream and apply to every viewer. The
  server owner adds and removes them:

  ```js
  const rule = server.addVideoInterrupt('demo', {
    type: 'mute',
    track: 'audio',
    sourceId: 'main',
    from: 10,
    to: 12,
  });
  console.log(rule.id, rule.status);

  server.getVideoInterrupts('demo');
  server.removeVideoInterrupt('demo', rule.id);
  ```

Behavior during playback:

- **Advance instructions** are placed at their main-timeline time. A
  viewer who reaches that point sees the interrupt at that point.
- **Late instructions** (for example a button pressed while 12 s are already
  buffered) are moved forward to the buffer frontier: they start from the
  first media not fetched yet and keep their length. The viewer sees them
  when the buffered media runs out, with no seek back and no re-buffer. For
  a `mute` or `cut`, the length is kept; for an `insert`, the insert point
  moves.
- **The server assigns instruction IDs** (`session-1`, `session-2`, ... for
  session instructions; `rule-...` for stream rules). `cancelInstruction(id)`
  only cancels a session instruction. It returns an `instruction_passed`
  error for an insert that has already started.
- **Mid-stream `replace`** keeps a session insert that has already started
  in the plan, so the output timeline stays continuous with the buffered
  media. Past mutes and cuts are dropped.
- **Plan changes:** every change bumps the epoch. Existing sessions get a
  new plan from their buffer frontier (or a full reset when they have no
  buffered media yet). The client keeps its decoders, position and buffered
  media, and applies the new runs after the frontier.
- **Events:** `interrupt` fires for each added, scheduled or cancelled
  interrupt (`InterruptInfo` with `id`, `scope`, `instruction`, `status`
  and `outputTime` when known). The `info` event fires again with the new
  epoch and the new `info` (timeline, runs, mutes, interrupts).

## 8. Subtitles

Subtitles are registered on the stream with CDN URLs. The server stores the
metadata and never reads the subtitle files. The client fetches the file
when a viewer selects the track (the CDN must allow CORS for the page).

```js
server.createStream({
  id: 'demo',
  sourceId: 'main',
  subtitles: [
    { id: 'en-srt', label: 'English (SRT)', language: 'en', uri: 'https://cdn.example.com/main/subs/en.srt' },
    { id: 'tr-vtt', label: 'Türkçe (VTT)', language: 'tr', uri: 'https://cdn.example.com/main/subs/tr.vtt' },
    { id: 'en-ass', label: 'English (ASS)', language: 'en', uri: 'https://cdn.example.com/main/subs/en.ass' },
  ],
});
```

- **Formats:** `.srt`, `.vtt`, `.ass` and `.ssa`. The format comes from the
  URL extension; `format: 'srt' | 'vtt' | 'ass'` overrides it. IDs are
  unique; if omitted, they are `sub-1`, `sub-2`, ...
- Track metadata is in `streamInfo.attributes.subtitles`
  (`id`, `label`, `language`, `format`, `uri`). Subtitles are off by
  default.

```ts
await stream.setSubtitleTrack('en-vtt'); // null turns subtitles off
stream.subtitleTrack;        // selected track ID or null
stream.subtitleTrackLoaded;  // true when the data is loaded and renderable

stream.on('subtitleTrack', (e) => {
  // { trackId, format, loaded }
});
stream.on('cue', (e) => {
  // { trackId, cues } - active cues at the current position
});

// Timed text API on the effective (output) timeline, seconds:
const cues = await stream.getSubtitleCues(); // selected track
const enCues = await stream.getSubtitleCues('en-vtt');
const active = stream.getActiveCues(); // cues at the current position
```

- **SRT and WebVTT** use the built-in text renderer. It draws centered
  bottom text with an outline. Customize it with `subtitles.style` in the
  client options:

  ```ts
  new YumeStream({
    url, streamId, canvas,
    subtitles: {
      style: {
        fontFamily: '"Noto Sans", Arial, sans-serif',
        fontSize: 0.055,       // fraction of the video height
        color: '#ffffff',
        outlineColor: 'rgba(0,0,0,0.92)',
        outlineWidth: 0.12,    // fraction of the font size
        bottomMargin: 0.06,    // fraction of the height
        maxWidth: 0.9,         // fraction of the width
        lineHeight: 1.25,      // multiple of the font size
      },
    },
  });
  ```

  Plain text only: the built-in renderer removes inline markup instead of
  styling it. Cue settings and positioning from WebVTT are ignored.

- **ASS and SSA** are rendered by SubtitlesOctopus (libass in a Web
  Worker). You must host the SubtitlesOctopus files and pass their URLs.
  The example server serves them from the `libass-wasm` dev dependency; copy
  the files to your page/CDN for your own app. Use absolute URLs: the
  worker loads its WebAssembly and fonts relative to itself.

  ```ts
  new YumeStream({
    url, streamId, canvas,
    subtitles: {
      octopus: {
        scriptUrl: 'https://example.com/octopus/subtitles-octopus.js',
        workerUrl: 'https://example.com/octopus/subtitles-octopus-worker.js',
        legacyWorkerUrl: 'https://example.com/octopus/subtitles-octopus-worker-legacy.js',
        fallbackFont: 'https://example.com/fonts/fallback.ttf',
        fonts: ['https://example.com/fonts/NotoSans.ttf'],
        availableFonts: { 'noto sans': 'https://example.com/fonts/NotoSans.ttf' },
        targetFps: 30,
      },
    },
  });
  ```

  `scriptUrl` is not needed when `subtitles-octopus.js` is already loaded
  on the page (`window.SubtitlesOctopus`). `workerUrl` is required for ASS
  tracks. Selecting an ASS track without `subtitles.octopus` emits an
  `error` event. A subtitle fetch failure rejects `setSubtitleTrack()` and
  also emits `error`.
- **Timeline:** subtitle files use the main source's timeline. On the
  effective timeline, cues move with inserts: a cue that spans an inserted
  clip becomes two cues (one before and one after the clip) with the same
  `index`.
- **Cue API output:** each `SubtitleCue` is `{ start, end, text, index }`
  in seconds. For ASS, the cue text is plain text (override blocks removed);
  use the rendered overlay for full ASS styling.

## 9. Filters, GPU effects and screenshots

### Built-in video filters

```ts
stream.setFilter('grayscale');            // 'none' | 'grayscale' | 'sepia' | 'invert' | 'blur' | 'saturation'
stream.setFilter('saturation', { strength: 2 }); // 1 = unchanged, 0 = grayscale
stream.setFilter('blur', { strength: 1.5 });     // radius multiplier
stream.setFilter('none');
```

- The filter runs in the video renderer (WebGPU or WebGL2 shader) on the
  video image only, **before** the subtitle overlay, so subtitles are never
  filtered.
-   `strength` defaults to 1.5 for `saturation` and 1 for the other filters.
  For `saturation`, 0 is grayscale, 1 is unchanged, above 1 is stronger
  color. `blur` multiplies the radius, which follows the frame height.
  Other filters ignore `strength`.
- Unknown filter names or a negative/non-finite strength throw.
- A filter change redraws the current frame, also while paused.
- `stream.filter` returns the active filter ID.

### External GPU effect (WebGPU only)

`setGpuEffect(descriptor | null)` installs a multi-pass GPU effect chain
that runs for every frame, for example an Anime4K upscaler. It is WebGPU
only: on the WebGL2 fallback the client logs a warning and skips it, while
the built-in filters still work.

```ts
interface GpuEffectDescriptor {
  name: string;                       // logs, warnings, diagnostics
  outputSize?: { width: number; height: number }; // default: input size
  create(context: GpuEffectContext): GpuEffectPipeline;
}

interface GpuEffectContext {
  device: GPUDevice;
  inputTexture: GPUTexture; // rgba16float, current video frame, inputSize pixels
  inputSize: { width: number; height: number };
  outputSize: { width: number; height: number };
}

interface GpuEffectPipeline {
  pass(encoder: GPUCommandEncoder): void; // record this frame's GPU work
  getOutputTexture(): GPUTexture;         // result texture, output size
  destroy?(): void;                       // free resources on replace
}
```

```ts
stream.setGpuEffect({
  name: 'my-upscaler',
  outputSize: { width: 3840, height: 2160 },
  create({ device, inputTexture, inputSize, outputSize }) {
    // Create pipelines and intermediate textures here for this input size.
    // Return { pass(encoder) { /* record work into an output texture */ },
    //          getOutputTexture() { return outputTexture; },
    //          destroy() { /* free resources */ } };
  },
});
stream.setGpuEffect(null); // remove the effect
```

- The effect output size becomes the render output size: the video canvas,
  the subtitle overlay and screenshots all use it (for example 1080p to
  4K).
- The built-in filter runs after the effect, and the subtitle overlay is
  copied on top of both.
- Up to two effect frames can be in flight. A frame that arrives while the
  GPU is still busy is dropped; the audio clock keeps running.
- `stream.effect` returns the effect name or `null`. Diagnostics include
  `gpuEffect`, `gpuEffectActive`, `outputWidth`, `outputHeight`,
  `gpuRenderMs`, `gpuSkippedFrames` and `gpuFrames`.

### Screenshots

```ts
const blob = await stream.screenshot();                          // PNG, with subtitles
const clean = await stream.screenshot({ includeSubtitles: false }); // clean video
const jpeg = await stream.screenshot({ type: 'image/jpeg', quality: 0.9 });
const url = URL.createObjectURL(blob);
```

- Returns a `Blob` of the current frame. `includeSubtitles` defaults to
  `true`.
- The video filter and any GPU effect are always part of the image.
- Throws when there is no video frame yet (before `info` or before the
  first frame is decoded).

## 10. Events and diagnostics

### Events

`stream.on(event, listener)` returns an unsubscribe function. Register
listeners before `connect()` so you do not miss `info`.

| Event | Payload | When |
|---|---|---|
| `info` | `StreamInfo` | On connect and after every plan change (new epoch). |
| `state` | `'idle' \| 'playing' \| 'paused' \| 'ended'` | Playback state changed. |
| `quality` | `{ rendition, bitrate, auto }` | The decoded rendition changed. |
| `qualitySwitch` | `{ rendition, from, auto, active, phase, gapMs? }` | A rendition switch started, reached the decoder, ended or was cancelled. |
| `stall` | `{ active, reason, detail, position, playbackRate, gapMs? }` | The picture stopped or started moving again. |
| `interrupt` | `InterruptInfo` | An interrupt was added, scheduled or cancelled by a plan change. |
| `subtitleTrack` | `{ trackId, format, loaded }` | Track selection or loaded state changed. |
| `cue` | `{ trackId, cues }` | The active timed-text cues changed. |
| `ended` | `undefined` | Playback reached the end. |
| `error` | `Error` | Connection or media error. |

Listener exceptions are caught and logged to the browser console; they do
not stop other listeners.

### Diagnostics

`stream.getDiagnostics()` returns a snapshot object for logs and bug
reports. The test page's **Copy report** button copies a text report with
this data. Key fields:

| Group | Fields |
|---|---|
| Playback | `state`, `positionUs`, `durationUs`, `rate`, `buffering`, `endedReceived`, `epoch` |
| Quality | `quality`, `activeRendition`, `targetRendition`, `videoEnabled`, `filter`, `gpuEffect`, `gpuEffectActive`, `outputWidth`, `outputHeight` |
| Buffers and queues | `framesBuffered`, `videoDecodeQueue`, `audioDecodeQueue`, `audioQueue`, `audioProcessing`, `videoPacketsQueued`, `videoConfigured`, `audioConfigured`, `renditionLeadUs`, `mediaEndLeadUs` (`video`, `audio`) |
| Timing (ms ago) | `lastVideoPacketAgeMs`, `lastVideoKeyframeAgeMs`, `lastAudioPacketAgeMs`, `lastAudioConfigAgeMs`, `lastVideoFrameAgeMs`, `lastAudioDataAgeMs`, `lastRenderAgeMs`, `videoDecodeMs` |
| GPU | `gpuRenderMs`, `gpuSkippedFrames`, `gpuFrames` |
| Network | `wsReadyState`, `wsBufferedAmount` |
| Audio | `audio` (`AudioDiagnostics`: context state, clock anchor, queued/scheduled chunks, decoded end, end of stream, channels, sample rate, stretcher state) |
| Subtitles | `subtitleTrack`, `subtitleLoaded`, `activeCues` |
| Other | `nowMs`, `visibility`, `lastError` |

All times in diagnostics are microseconds unless the field name ends in
`Ms` (then milliseconds). `renditionLeadUs` and `mediaEndLeadUs` are how
much media is fetched ahead of the playhead. The full field list with every
meaning is in the [API reference](api.md#yumediagnostics).

### Error handling

The `error` event gets an `Error` value. Sources of errors:

- Server error messages become `Error("<code>: <message>")`. A server error
  before the welcome message also rejects `connect()`.
- WebSocket close becomes `Error("Connection closed (<code>[: reason])")`.
- HLS fetch, parse or demux failures become `Error("Media fetch failed:
  ...")`.
- Subtitle fetch failures reject `setSubtitleTrack()` and emit `error`.
- Missing SubtitlesOctopus, a bad GPU effect, or a failed GPU init emit
  `error`.

`connect()` rejects when the WebSocket can not connect, the server rejects
`hello` (`protocol_mismatch`, `unknown_stream`, `unknown_source`), or the
connection closes before the welcome message.

## 11. Troubleshooting

| Problem | Likely cause and fix |
|---|---|
| `connect failed` / WebSocket error | Server not running, wrong URL or port, or an HTTPS page trying to open `ws://`. Use `wss://` (a TLS proxy or the example `--https` mode) for HTTPS pages. |
| `error: protocol_mismatch: Server protocol is 2` | Client and server packages are from different versions. Rebuild and use matching versions. |
| `error: unknown_stream: ...` | The `streamId` in `new YumeStream` does not match `createStream({ id })`. Check `GET /streams`. |
| `error: unknown_source: ...` | A stream points at a source ID that is not registered. Register the main source before `createStream`. |
| `WebCodecs (VideoDecoder) is not available` | Not a Chromium browser, or an insecure page. Open the page on HTTPS or `http://localhost`. |
| `play()` does nothing | Called before `info` arrived, or the page is paused at `ended`? Wait for the `info` event. Check `stream.state`. |
| No sound after `play()` | `play()` was not called from a user gesture, so the AudioContext stayed suspended. Call it from a button or key handler. |
| Media fetch failed / HTTP 404 | Wrong CDN base URL in `addSource`, files not uploaded, or relative URIs resolved against the page URL. Use absolute CDN URLs. |
| CORS error in the console | The CDN does not send `Access-Control-Allow-Origin` for the page origin on the playlists, segments or subtitle files. |
| `Only VOD HLS playlists are supported` | The playlist has no `#EXT-X-ENDLIST` (live playlist). Package VOD media with `yume-package`. |
| `Unsupported HLS feature ... EXT-X-KEY` | Encrypted HLS is not supported. |
| ASS subtitles show nothing | SubtitlesOctopus assets are missing. Pass `subtitles.octopus` with `workerUrl` (and `scriptUrl` unless the script is already loaded). |
| SRT/VTT subtitles do not line up after an insert | They follow the main timeline and are remapped to the effective timeline; check that the cue times in the file use the main source's timeline. |
| `yume-package` fails with `Can not start ffmpeg` | `ffmpeg`/`ffprobe` are not in `PATH`. Install them with `libx264` and AAC. |
| Output directory already contains a package | You used `--no-overwrite`. Remove the directory or choose another one. |
| Slow start or high CPU/memory in tests | Starting needs about 10 s of buffer. A machine without GPU acceleration (for example headless Chrome with SwiftShader) decodes video and renders in software; see [docs/performance.md](performance.md). |
| ABR lowers quality on a slow machine | Auto ABR steps down when the buffered lead drops below 1.2 s. Pick a fixed rendition with `setQuality(index)` for a stable test. |

## 12. Current limits

- **HLS VOD only.** No live playlists, no encrypted HLS (DRM), no byte
  ranges.
- **The server is a controller only.** It does not fetch, encode or cache
  media. You package the files, upload them, and configure CORS yourself.
  There is no CDN upload tool in the repository.
- **Packaging needs ffmpeg.** `yume-package` and the example server need
  `ffmpeg` and `ffprobe` with `libx264` and the native AAC encoder. The
  library server runtime does not use ffmpeg.
- **No authentication, Origin check, session limit or rate limit.** The
  `token` client option is sent in `hello` but ignored by the current
  server. Run it on localhost or a trusted network, or add your own proxy.
- **No built-in TLS.** Use a reverse proxy, or the example server's
  `--https` mode for local tests.
- **One shared audio track per source.** All video renditions of a source
  use the same AAC-LC audio playlist.
- **Subtitles are separate files.** The packager does not extract or
  package subtitles. ASS/SSA needs you to host SubtitlesOctopus.
- **Browser support:** Chromium with WebCodecs (Chrome, Edge). Other
  browsers are not checked.
- **WebGPU is optional;** WebGL2 is the fallback. External GPU effects and
  WebGPU-only paths are skipped on WebGL2.
- **Early development:** the API, protocol and behavior can change. The
  earlier server-encoding design was replaced; see the README for that
  history.
