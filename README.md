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
- **No MSE or fMP4.** The server sends packets over WebSocket and the client
  decodes them with WebCodecs (H.264 + Opus). Each viewer has their own
  position; sessions share one encode cache per stream.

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

The image includes Node.js 24, ffmpeg (`libx264` + `libopus`) and Chromium,
so nothing else is needed on the host. The test server creates the test
videos and subtitles in `media/` inside the container on the first run.

### Local

```bash
npm install
npm run build
npm run example
```

Open <http://localhost:8081> in Chrome or Edge. The test server uses
`media/test4.mp4` as stream `demo`, and creates the test video and a small
`media/clip.mp4` for the interrupt buttons with ffmpeg if they do not exist.
It also creates sample subtitle tracks in `media/` (SRT, WebVTT and ASS) and
serves them for the subtitle select on the test page. ASS uses SubtitlesOctopus;
the test server serves its files from the `libass-wasm` dev dependency. It
listens on port 8080 (`ws://localhost:8080/ws`). Use `PORT`, `PAGE_PORT` and
`MEDIA` environment variables to change the ports or the source file.

The test page has a **Copy report** button. It copies a text report with the
browser and version, OS, GPU, WebCodecs/WebGPU support, decode time, stall
count, selected quality, filter, subtitles and diagnostics. Paste it into a
GitHub issue when something goes wrong.

The filter select shows grayscale, sepia, invert, blur and saturation on the
video only; subtitles stay unfiltered. The two screenshot buttons save a PNG
with or without the selected subtitles.

Local requirements: Node.js 24+, `ffmpeg` and `ffprobe` in `PATH` (with
`libx264` and `libopus`), and a Chromium browser with WebCodecs. WebGPU is
used when it is available; otherwise the client uses WebGL2. Both run the
video filters.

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

## Features

- Node.js server and browser client, TypeScript on both sides.
- H.264 video and Opus audio, encoded by ffmpeg into independent segments.
- Shared per-stream segment cache and rendition ladder, with ABR.
- WebCodecs decode and WebGPU render (WebGL2 fallback).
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

Measured on 23 December 2026 for commit `1f62ee1` plus a client fix for
buffered mutes (detail in [docs/performance.md](docs/performance.md)).
Machine: Intel Core i5-12500H (16 threads), 15 GB RAM, Node.js 26, ffmpeg
9.1, headless Chrome 158 with software WebGL2 (no GPU).

- Server: first video packet in 0.10 s (180p) to 0.41 s (1080p); a 10 s
  buffer fills in 0.42 s to 1.30 s.
- 4 viewers share one encode: +1.7% server CPU and +5.6% fill time over
  1 viewer (1.19 s vs 1.17 s CPU for 12 s of 1080p).
- Interrupt plan message: 0.8 - 2.6 ms on the server; a cold insert or cut
  needs 0.39 - 0.40 s to encode the new source.
- Browser 1080p playback (software rendering): 26 fps drawn, median frame
  gap 37 ms, no stalls, 9.7 - 11.9 s video lead; server uses 3% of one
  core, Chrome 3.45 cores (software rendering; a real GPU uses much less).
- Seek shows a frame in 0.11 - 0.37 s. All functional checks pass.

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
- [ ] **Step 7:** examples, HLS support (later stage).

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
