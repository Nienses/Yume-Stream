# Yume-Stream

An open-source, interruptable media streaming library with a Node.js server and a browser client.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Status: early development](https://img.shields.io/badge/status-early%20development-orange.svg)](#roadmap)

> **Early development.** Yume-Stream is not ready for use as a product yet.
> The API, the protocol and the behavior can change at any time.
> Parts of this project were developed with help from AI tools.

![Yume-Stream test page](docs/demo-placeholder.svg)

<!-- Replace the image above with the live demo GIF when it is ready. -->

## Why?

HLS and DASH are designed around a fixed manifest. Live changes are
possible, but they need extra infrastructure. In Yume-Stream, the timeline
plan and interrupts are the core model:

- **Interrupts while playing.** Add, replace or mute parts of the stream
  (mute, insert, cut) without a reload or a restart.
- **Two scopes.** A rule on the stream applies to every viewer. A session
  instruction changes only one viewer.
- **Media control in the player API.** Quality with ABR and pitch-preserving
  playback rate work today. Filters, subtitles and screenshot are planned.
- **No MSE or fMP4.** The server sends packets over WebSocket and the client
  decodes them with WebCodecs (H.264 + Opus). Each viewer has their own
  position; sessions share one encode cache per stream.

## Quick start

```bash
npm install
npm run build
npm run example
```

Open <http://localhost:8081> in Chrome or Edge. The test server uses
`media/test4.mp4` as stream `demo`, and creates the test video and a small
`media/clip.mp4` for the interrupt buttons with ffmpeg if they do not exist.
It listens on port 8080 (`ws://localhost:8080/ws`). Use `PORT`, `PAGE_PORT`
and `MEDIA` environment variables to change the ports or the source file.

Requirements: Node.js 20+, `ffmpeg` and `ffprobe` in `PATH` (with `libx264`
and `libopus`), and a Chromium browser with WebCodecs. WebGPU will enable
post-processing.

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
- Playback keeps running in a hidden tab (Worker timer).
- See [docs/architecture.md](docs/architecture.md) for how it works.

## Planned

- Subtitles: ASS/SSA with SubtitlesOctopus, SRT/VTT with a built-in renderer,
  and a cue API.
- Post-processing filters with WGSL, screenshot, and subtitle overlay
  composition.

## Roadmap

- [x] **Step 0:** plan, README, license, monorepo skeleton, protocol types.
- [x] **Step 1:** server core: HTTP + WebSocket server, streams and sessions,
  ffmpeg pipeline (H.264 + Opus), packetization; small test server.
- [x] **Step 2:** client core: WebSocket transport, WebCodecs decode,
  WebGPU render, WebGL2 fallback; small test page.
- [x] **Step 3:** playback controls (rate, video on/off), quality ladder, shared segment cache and ABR.
- [x] **Step 4:** interrupt engine: video-level rules and session schedules.
- [ ] **Step 5:** subtitles: ASS (SubtitlesOctopus), SRT/VTT renderer, cue API.
- [ ] **Step 6:** post-processing filters, screenshot, subtitles overlay composition.
- [ ] **Step 7:** examples, tests, HLS support (later stage).

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup,
tests, code style and the pull request steps. For questions and ideas, use
[GitHub Discussions](https://github.com/RidvanKr/Yume-Stream/discussions).
To report a security problem, read [SECURITY.md](SECURITY.md). All
participants follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Credits

- [SubtitlesOctopus](https://github.com/libass/JavascriptSubtitlesOctopus)
  (MIT) for ASS/SSA rendering, uses libass compiled to WebAssembly.
- [ffmpeg](https://ffmpeg.org/) as an external system tool (not bundled).

## License

MIT. See [LICENSE](LICENSE).
