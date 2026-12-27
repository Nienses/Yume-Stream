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

The HLS packager is a CLI in this repository ([packages/packager](packages/packager/README.md)):

```bash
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

Local requirements: Node.js 24+, `ffmpeg` and `ffprobe` in `PATH` (with
`libx264` and the native AAC encoder), and a Chromium browser with WebCodecs.
WebGPU is used when it is available; otherwise the client uses WebGL2. Both
run the video filters.

## Known limitations

Yume-Stream is early development. These limits are known and not fixed yet:

- **No authentication or Origin check.** The server accepts every WebSocket
  connection and does not check the `Origin` header. Any client that can
  reach the port can connect and play. Run the server on localhost or on a
  trusted network. Do not expose it to the internet.
- **No session limit.** Each connection creates a session, and the server
  has no cap on the number of sessions and no rate limit.
- **The server has no built-in TLS.** Use it behind a reverse proxy if you
  need HTTPS, or the `--https` flag of the demo server for local tests.

### How it works (client-side media)

A viewer connects one WebSocket per stream. The server is a controller: it
keeps the stream plan (timeline pieces, interrupts, mutes) and sends JSON
control messages (`welcome`, `info`, `plan`, `interrupt`, `error`). No media
bytes pass through it, so 1000 viewers on different streams do not load it
with video encoding or bandwidth.

The browser reads the stream info, finds the CDN URLs of the HLS playlists
for the current rendition and the shared AAC audio playlist, downloads and
demuxes the fMP4 segments itself, and feeds Annex-B H.264 and AAC access
units to WebCodecs. It buffers about 12 s ahead while playing (1.5 s while
paused). Interrupts work the same way as before: a `schedule`, `cancel` or
stream rule change bumps the epoch and sends `interrupt`/`plan`; the client
applies the new plan from its buffer frontier and fetches the interrupt
source (for example a clip) from the CDN at the planned time. Seek and
quality switches are local operations (new CDN fetches, same epoch); a late
interrupt still starts at the end of the buffered media, with no seek back.

## Features

- Node.js controller server, browser client and HLS packager, TypeScript on
  both sides.
- HLS VOD (m3u8 + fMP4) on a separate CDN: H.264 video per rendition and
  one shared AAC-LC audio playlist (audio group), packaged by `yume-package`.
- Client-side fetch, fMP4 demux, WebCodecs decode (H.264 + AAC) and
  WebGPU render (WebGL2 fallback). Quality ladder with ABR.
- Play, pause, seek, volume, pitch-preserving playback rate (0.25x - 4x),
  video on/off and manual quality selection.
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
- See [docs/architecture.md](docs/architecture.md) for how it works.

## Performance

The measurements in [docs/performance.md](docs/performance.md) were taken on
the earlier design where the server encoded and sent media over WebSocket.
They do not describe the client-side HLS design and are kept as a history
note. The new architecture has not been benchmarked yet.

## Roadmap

- [x] **Step 0:** plan, README, license, monorepo skeleton, protocol types.
- [x] **Step 1:** server core: HTTP + WebSocket server, streams and sessions,
  ffmpeg pipeline (H.264 + Opus), packetization; small test server.
- [x] **Step 2:** client core: WebSocket transport, WebCodecs decode,
  WebGPU render, WebGL2 fallback; small test page.
- [x] **Step 3:** playback controls (rate, video on/off), quality ladder, shared segment cache and ABR.
- [x] **Step 4:** interrupt engine: video-level rules and session schedules.
- [x] **Step 5:** subtitles: ASS (SubtitlesOctopus), SRT/VTT renderer, cue API.
- [x] **Step 6:** subtitles overlay composition, post-processing filters
  (WGSL + WebGL2 fallback), screenshot with or without subtitles.
- [x] **HLS / client-side media:** HLS VOD package on a CDN, controller-only
  server, client-side fMP4 demux and WebCodecs decode (H.264 + AAC),
  `yume-package` CLI, local seek and quality switch, same interrupt behavior.
- [ ] **Step 7:** more examples and docs (in progress).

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
