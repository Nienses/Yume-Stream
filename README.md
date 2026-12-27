# Yume-Stream

An open-source, interruptable media streaming library with a Node.js server and a browser client.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Status: early development](https://img.shields.io/badge/status-early%20development-orange.svg)](#roadmap)
[![Checks](https://github.com/Nienses/Yume-Stream/actions/workflows/checks.yml/badge.svg)](https://github.com/Nienses/Yume-Stream/actions/workflows/checks.yml)

> **Early development.** Yume-Stream is not ready for use as a product yet.
> The API, the protocol and the behavior can change at any time.
> Parts of this project were developed with help from AI tools.

![Yume-Stream interrupt test](docs/interrupt-test.gif)

## Why?

HLS and DASH are designed around a fixed manifest. Live changes are
possible, but they need extra infrastructure. In Yume-Stream, the timeline
plan and interrupts are the core model:

- **Interrupts while playing.** Add, replace or mute parts of the stream
  (mute, insert, cut) without a reload or a restart.
- **Two scopes.** A rule on the stream applies to every viewer. A session
  instruction changes only one viewer.
- **Media control in the player API.** Quality with ABR, pitch-preserving
  playback rate, subtitles (ASS, SRT, WebVTT), video filters and screenshot
  work today.
- **HLS on a CDN, client-side decode.** Media is HLS VOD (m3u8 + fMP4) on a
  CDN. The viewer's browser fetches and decodes it with WebCodecs (H.264 +
  AAC). The server is a controller only: it keeps the timeline plan and
  sends small JSON control messages over WebSocket. Each viewer has their
  own position.

## Quick start

### Docker (one command)

New to Docker? These steps do the whole setup.

1. **Install Docker.** On Windows and macOS, install
   [Docker Desktop](https://www.docker.com/products/docker-desktop/) and
   start it. On Linux, install Docker Engine and add your user to the
   `docker` group. To check that it works, run:

   ```bash
   docker --version
   ```

   On Linux, a `permission denied` error on `docker` means the group change
   is not active yet. Log out and log in again.

2. **Get the code.** Clone the repository and go into its folder:

   ```bash
   git clone https://github.com/Nienses/Yume-Stream.git
   cd Yume-Stream
   ```

3. **Build the image and start the test server.** Run this in the project
   folder:

   ```bash
   docker build -t yume-stream . && docker run --rm -p 8080:8080 -p 8081:8081 yume-stream
   ```

   The first build downloads the base image and the packages, so it can take
   a few minutes. Later builds use the cache. The run command keeps the
   terminal busy while the server runs.

4. **Open the test page.** In Chrome or Edge, open
   <http://localhost:8081>. The page connects to port 8080. Press play, and
   try the interrupt buttons, the subtitle and filter selects and the
   screenshot buttons.

5. **Stop the server.** Press `Ctrl+C` in the terminal. The container is
   removed when it stops.

6. **Run the automated checks (optional).** With the image built, this
   starts a container, runs the checks and removes the container:

   ```bash
   docker run --rm yume-stream npm test
   ```

The image includes Node.js 24, ffmpeg (`libx264` + AAC) and Chromium, so
nothing else is needed on the host. The test server creates the test videos
and subtitles in `media/` on the first run, packages them into HLS under
`tmp/example-cdn/` and serves those files as the test CDN on `/cdn/`.

### Local

```bash
npm install
npm run build
npm run example
```

Open <http://localhost:8081> in Chrome or Edge. The test server uses
`media/test4.mp4` as stream `demo`, and creates the test video and a small
`media/clip.mp4` for the interrupt buttons with ffmpeg if they do not exist.
It packages both sources into HLS (m3u8 + fMP4, 180p/240p/360p/1080p and one
shared AAC audio playlist) into `tmp/example-cdn/` on the first run and
serves them with CORS headers as the test CDN (`/cdn/`). The page server
also serves sample subtitle files (SRT, WebVTT and ASS) from the same path
and the SubtitlesOctopus files from the `libass-wasm` dev dependency.
The control server listens on port 8080 (`ws://localhost:8080/ws`) and sends
only JSON control messages; the browser fetches all media from the CDN.
Use `PORT`, `PAGE_PORT` and `MEDIA` to change the ports or the source file.

The HLS packager is a CLI in this repository ([packages/packager](packages/packager/README.md)). One command turns a media file into a CDN-ready package:

```bash
npx yume-package media/test4.mp4
# writes media/test4-hls/ with the default 1080p/720p/480p/360p ladder

npx yume-package media/test4.mp4 /path/to/cdn/main \
  --renditions 180p:250k,240p:450k,360p:900k,1080p:6000k
```

It writes `master.m3u8`, one video playlist per rendition, one shared audio
playlist (AAC-LC, separate audio group), fMP4 init/segments and
`metadata.json` for `addSource`. Run `npx yume-package --help` for all
options (`--segment`, `--audio-bitrate`, `--preset`, `--json`,
`--no-overwrite`). Upload the directory to any static CDN (CORS must allow
the page origin). The example server shows the `addSource` call with those
URLs.

The test page has a **Copy report** button. It copies a text report with the
browser and version, OS, GPU, WebCodecs/WebGPU support, decode time, stall
count, selected quality, filter, subtitles and diagnostics. Paste it into a
GitHub issue when something goes wrong.

The filter select shows grayscale, sepia, invert, blur and saturation on the
video only; subtitles stay unfiltered. The two screenshot buttons save a PNG
with or without the selected subtitles.

Local requirements: Node.js 24+ and a Chromium browser with WebCodecs.
`ffmpeg` and `ffprobe` in `PATH` (with `libx264` and the native AAC
encoder) are needed by the `yume-package` CLI and the example test server to
create HLS packages and test fixtures; the library server does not run
ffmpeg. WebGPU is used when it is available; otherwise the client uses
WebGL2. Both run the video filters.

## How it works

### Earlier design (replaced)

In the earlier steps the Node server handled the media. It ran ffmpeg,
probed and encoded the sources, kept a shared segment cache, packetized
H.264 video and Opus audio, and sent the media over the same WebSocket as
the control messages. The clients received media from the server.

### Current design (client-side media)

Media is now packaged ahead of time into HLS VOD (`m3u8` + fMP4) and served
from a CDN:

- **Server: controller only.** The server package has no ffmpeg pipeline, no
  encoder and no media cache. It keeps the stream plan (timeline pieces,
  interrupts, mutes) and the source metadata with CDN URLs. Over WebSocket it
  sends small JSON control messages (`welcome`, `info`, `plan`, `interrupt`,
  `error`). It does not fetch, encode, decode or send media bytes.
- **Client: fetch and decode.** The browser reads the stream info, downloads
  the HLS playlists and fMP4 segments for the current rendition and the
  shared AAC audio playlist from the CDN, demuxes the fMP4 segments itself,
  and decodes H.264 with WebCodecs `VideoDecoder` and AAC with
  `AudioDecoder`. It buffers about 12 s ahead while playing (1.5 s while
  paused) and draws frames with the WebGPU/WebGL2 renderer.
- **Interrupts behave the same as before.** A `schedule`, `cancel` or a
  stream rule change bumps the epoch and sends `interrupt`/`plan`. The
  client applies the new plan from its buffer frontier and fetches the
  interrupt source (for example a clip) from the CDN. A late interrupt
  starts at the end of the buffered media, with no seek back.
- **Seek and quality switches are local.** They restart the client pumps in
  the same epoch with new CDN fetches; the server does not send a new plan
  for them.

The repository does not include a CDN upload tool or a hosted CDN. The
example test server packages the test videos with `yume-package` into
`tmp/example-cdn/` and serves them on its page server under `/cdn/` only as
a local test CDN. The library server itself never touches media.

## Known limitations

Yume-Stream is early development. These limits are known and not fixed yet:

- **HLS VOD only.** Live playlists and encrypted HLS (DRM) are not supported.
  The CDN must allow CORS for the page origin.
- **No authentication or Origin check.** The server accepts every WebSocket
  connection and does not check the `Origin` header. Any client that can
  reach the port can connect and play. Run the server on localhost or on a
  trusted network. Do not expose it to the internet.
- **No session limit.** Each connection creates a session, and the server
  has no cap on the number of sessions and no rate limit.
- **The server has no built-in TLS.** Use it behind a reverse proxy if you
  need HTTPS, or the `--https` flag of the demo server for local tests.
- **The packager needs ffmpeg.** The server runtime does not use ffmpeg, but
  `yume-package` and the example test server need `ffmpeg` and `ffprobe`
  (`libx264` + AAC) to create HLS packages and test videos.

## Features

- Node.js controller server (no media encoding, decoding or caching),
  browser client and HLS packager, TypeScript on both sides.
- HLS VOD (m3u8 + fMP4) on a separate CDN: H.264 video per rendition and
  one shared AAC-LC audio playlist (audio group), packaged by `yume-package`.
- Client-side fetch, fMP4 demux, WebCodecs decode (H.264 + AAC) and
  WebGPU render (WebGL2 fallback). Quality ladder with auto (ABR) and
  manual selection.
- Play, pause, seek, volume, pitch-preserving playback rate (0.25x - 4x)
  and video on/off.
- 10 s buffer gate before start/resume; stalls hold audio, video and
  progress at the same point.
- Interrupts (mute, insert, cut) at video level (stream rules) and session
  level (`applySchedule`, `cancelInstruction`). A late interrupt starts
  after the buffered media, with no seek back.
- Subtitles: SRT and WebVTT with a built-in text renderer, ASS/SSA with
  SubtitlesOctopus (libass in a Worker), several tracks per stream
  (`setSubtitleTrack`), and a timed text cue API (`getSubtitleCues`,
  `getActiveCues`, `cue` event). Subtitles follow the main source timeline
  through inserted clips.
- Video filters (grayscale, sepia, invert, blur, saturation with adjustable
  strength) run in the renderer (WebGPU WGSL, WebGL2 fallback) before the
  subtitle overlay, so subtitles stay unfiltered.
- External GPU effects (`setGpuEffect`): a WebGPU-only multi-pass WGSL chain
  (for example an Anime4K upscaler) runs before the built-in filter. Its
  output size sets the video canvas size, so the picture, subtitles and
  screenshot follow it (for example 1080p to 4K). On the WebGL2 fallback the
  client logs a warning and skips the effect; built-in filters still work.
- Diagnostics include the effect name, output size, GPU time, skipped frames
  and completed GPU frames.
- `screenshot({ includeSubtitles })` returns a PNG blob of the current frame
  with or without the selected subtitles. The filter is always included.
- Playback keeps running in a hidden tab (Worker timer).

## Documentation

- [docs/usage.md](docs/usage.md) — step-by-step usage guide: package a
  video, put it on a CDN, run the controller, add the player to a page,
  and use controls, quality, interrupts, subtitles, filters and
  diagnostics.
- [docs/api.md](docs/api.md) — API reference for the packager CLI and
  `packageHls()`, the server, the browser client, the diagnostics fields
  and the protocol messages.
- [docs/architecture.md](docs/architecture.md) — how the controller, the
  timeline plan, the client and the protocol work.
- [docs/performance.md](docs/performance.md) — measurements for the
  client-side HLS design.

## Performance

Measurements for the client-side HLS design are in
[docs/performance.md](docs/performance.md) (27 December 2026, `main` at
`04f96b6`). The earlier report for the old server-encoding design was
replaced and its numbers no longer describe the code.

Short summary of the new run (one machine, localhost, no real network,
headless Chrome with software WebGL2, 39.775 s 1024x576 source, 180p-1080p
HLS ladder):

- **Controller:** `hello` to `info` latency median 1.6 ms; a late interrupt
  is computed and sent in 0.5 - 0.6 ms (no encoding); 4 sessions used less
  than the 10 ms CPU tick in a 3 s window and +0.2 MB RSS over 1 session; a
  viewer sends about 0.18 KB/s of `progress` JSON and the server sends
  nothing during steady playback.
- **Media from the local test CDN:** Play click to first 1080p frame 170 ms
  (with the 10 s buffer gate reached on localhost); 24 s steady playback
  fetched 18.5 MB in 24 segments (6.1 Mbps average, target 6.13 Mbps), with
  0 stalls and 0 errors and 24.6 rendered fps on software WebGL2. The test
  server process used 0.5% of one core while also serving the CDN files.
- **Local seek and quality switch (same epoch):** seeks inside the cached
  range showed a frame in 66 - 109 ms with 0 CDN requests; a cold seek
  fetched 1.39 MB and showed a frame in 76 ms. Quality switch 1080p -> 180p
  took 148 ms with a 62 ms frame gap; switching back was served from the
  client cache.
- **Late interrupts in the browser:** plan message 83 - 90 ms (the
  controller itself needs 0.5 - 0.6 ms; headless software rendering adds
  main-thread delay), output start at the buffer frontier, no stall and no
  error.
- Chrome CPU was high (about 3.9 cores) and Chrome memory peaked near
  3 GB because there is no GPU: SwiftShader and CPU video decoding do the
  work that a normal browser does on hardware.

## Roadmap

- [x] **Step 0:** plan, README, license, monorepo skeleton, protocol types.
- [x] **Step 1:** server core: HTTP + WebSocket server, streams and sessions,
  ffmpeg pipeline (H.264 + Opus), packetization; small test server. (The
  server media pipeline and packetization were removed later: media is now
  HLS on a CDN and the client decodes it.)
- [x] **Step 2:** client core: WebSocket transport, WebCodecs decode,
  WebGPU render, WebGL2 fallback; small test page.
- [x] **Step 3:** playback controls (rate, video on/off), quality ladder and
  ABR. (The server segment cache was removed later; the client fetches,
  caches and decodes HLS segments now.)
- [x] **Step 4:** interrupt engine: video-level rules and session schedules.
- [x] **Step 5:** subtitles: ASS (SubtitlesOctopus), SRT/VTT renderer, cue API.
- [x] **Step 6:** subtitles overlay composition, post-processing filters
  (WGSL + WebGL2 fallback), screenshot with or without subtitles.
- [x] **HLS / client-side media:** HLS VOD package on a CDN, controller-only
  server (encoder, probe, segment cache and media packets removed),
  client-side HLS fetch, fMP4 demux and WebCodecs decode (H.264 + AAC),
  `yume-package` CLI, local seek and quality switch, same interrupt behavior.
- [ ] **Step 7:** more examples and docs (in progress; the usage guide and
  API reference are in [docs/usage.md](docs/usage.md) and
  [docs/api.md](docs/api.md)).

Automated checks are in `scripts/checks/` and run with `npm test`.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup,
tests, code style and the pull request steps. For questions and ideas, use
[GitHub Discussions](https://github.com/Nienses/Yume-Stream/discussions).
To report a security problem, read [SECURITY.md](SECURITY.md). All
participants follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Credits

- [SubtitlesOctopus](https://github.com/libass/JavascriptSubtitlesOctopus)
  (MIT) for ASS/SSA rendering, uses libass compiled to WebAssembly.
- [ffmpeg](https://ffmpeg.org/) as an external system tool (not bundled).

## License

MIT. See [LICENSE](LICENSE).
