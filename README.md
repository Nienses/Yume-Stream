# Yume-Stream

Yume-Stream is an open-source, interruptable media streaming library.
The server is a Node.js library. The client is a browser library.
The code is TypeScript for both sides.

The main idea: Yume-Stream does not play a fixed manifest.
The server builds the media stream live from a timeline plan.
A plan change (an *interrupt*) can add, replace or mute parts of the stream
while playback continues. A viewer does not need a reload or a restart.

## Status

**Steps 0-3 are done: server pipeline, browser client, quality ladder and ABR.**

- The server registers a video file as a source and creates a stream with a
  rendition ladder (built from the source height, or given as
  `renditions`). Media is encoded by ffmpeg (H.264 libx264 + Opus libopus)
  into independent segments and kept in a shared per-stream segment cache, so
  two sessions of the same stream share one encode. A seek starts a new epoch
  at the new position.
- The browser client connects, decodes with WebCodecs and renders on the
  canvas with WebGPU when available (WebGL2 fallback). It supports play,
  pause, seek, volume, pitch-preserving playback rate, video on/off, manual
  quality selection and ABR (automatic quality from the buffered media lead).
  A small Worker timer keeps audio scheduling and progress reporting running
  when the tab is hidden in the background.
- `examples/` holds a small test server (with a 4-step ladder: 180p, 240p, 360p and a high-bitrate 1080p step) and test page.

The other features (interrupts, subtitles, post-processing, screenshot) are
built in the next steps listed under [Roadmap](#roadmap).

## Principles

- **Live, interruptable stream.** Media data is produced as it is requested.
  The stream is not a pre-cut playlist.
- **Full control over the media.** Playback controls, quality, subtitles,
  filters and screenshot are part of the library API.
- **Open source.** MIT license. Small dependencies whose code we can read
  and understand.
- **Interrupts at two scopes.**
  - **Video-level:** a persistent rule stored on the stream. Every viewer
    meets it when playback reaches that point.
  - **Session-level:** an instruction from one client. It changes only that
    viewer's session, not the stream and not other viewers.
- **Every viewer watches on their own.** Yume-Stream v1 is a normal video
  stream (like a video on demand site), not a live broadcast. Each viewer
  has a separate position and a separate session schedule.
- **Modular.** Each part (protocol, server, client, subtitles, renderer,
  filters) is a small module with a clear job, so more can be added later.

## How it works

```
 Viewer browser                      Yume-Stream server                     ffmpeg
 ┌───────────────────┐   WebSocket   ┌───────────────────────┐   pipes    ┌────────────┐
 │ @yume-stream/client│◄────────────►│ @yume-stream/server   │◄──────────►│ libx264    │
 │ WebCodecs decode   │ JSON control  │ streams, sessions      │  H.264    │ libopus    │
 │ WebGPU / WebGL     │ binary media  │ timeline plan engine   │  Opus     │ ffprobe    │
 │ canvas + subtitles │               │ encode cache, ladder   │           └────────────┘
 └───────────────────┘               └───────────────────────┘
```

### Server (`@yume-stream/server`)

- Opens its own HTTP + WebSocket server (`createYumeServer`).
- A **stream** has an ID, a main video source, a shared **rendition ladder**
  (e.g. 1080p / 720p / 480p) and zero or more subtitle tracks.
- A viewer connects with a WebSocket. Each connection is one **session**.
  Active streams can list their attributes to their owner.
- Media sources are files registered on the server by the owner. Clients
  refer to sources by ID only and can not give file paths or URLs.
- ffmpeg (system dependency, `libx264` + `libopus`) probes, encodes and
  produces H.264 access units and Opus packets. No MSE/fMP4 is used.
- Media is encoded in independent segments: one GOP of video (always starting
  with an IDR frame) and 20 ms Opus packets of audio, on a shared time grid.
  Segments live in a per-stream cache (`cache.ts`), so sessions share them.
  Every rendition uses the same frame grid.
- Each audio segment is encoded on its own, so it starts with its own OpusHead
  and pre-skip. The server sends the audio config packet before every audio
  segment. The client flushes its audio decoder, reconfigures it with the new
  OpusHead and queues packets that arrive during the flush. This keeps the
  segment boundaries clean (no click or drop at the 2 s grid).
- A rendition switch does not bump the epoch and does not restart audio: the
  server restarts only the video cursor at the client's position with the new
  rendition and sends a fresh video config packet (avcC). The client drops
  the old-rendition packets on that config, switches its video decoder and
  holds playback until the new rendition has enough buffer.
- Flow control: the client sends its playhead with `progress`. The server
  sends media only 12 s ahead of the playhead while playing (1.5 s while
  paused). Without `progress` messages the server sends without a lead limit.
  The 12 s lead lets the client fill its start/resume buffer while it holds
  the clock.
- A track (audio or video) can be **muted, replaced or extended** on a
  buffer (ring-buffer style) without stopping the stream or restarting it.
- Stream attributes (duration, quality list, tracks, timeline pieces and
  interrupts) are computed at stream start and again at every interrupt,
  and sent to clients.

### Interrupts

All instruction times are in seconds on the main source's timeline.
Tracks are `video` or `audio`.

| Instruction | Effect | Duration |
|---|---|---|
| `mute` | Turn a track of a source off from `from` to `to`. Audio is silence, video holds its last frame. | Same |
| `insert` (splice) | Play another source at `at`. The main timeline waits at `at` and continues after the insert. | Grows by the insert length |
| `cut` | Replace the range `[at, at + duration)` of a track with another source. The main source keeps running under it. | Same |

Example session schedule from a client:

```json
{
  "instructions": [
    { "type": "mute", "track": "audio", "sourceId": "main", "from": 720, "to": 780 },
    { "type": "insert", "at": 1020, "sourceId": "clip-a" },
    { "type": "cut", "track": "video", "sourceId": "main", "at": 1500, "duration": 10,
      "with": { "sourceId": "clip-b", "in": 5 } }
  ]
}
```

Session instructions must arrive before playback reaches their point.
If one arrives late, the server encodes the extra source on demand;
this causes a short delay.

Each plan change increases the **epoch**. Media packets carry the epoch
they belong to. On a change, the client drops buffered packets from the
old epoch and continues with the new plan at once.

### Client (`@yume-stream/client`)

- Import the package, create the client with a server URL, a stream ID
  and a canvas, then call methods such as `connect`, `play`, `pause`,
  `seek`, `setVolume`, `setPlaybackRate`, `setQuality`, `setVideoEnabled`,
  `setSubtitleTrack`, `addFilter`, `postProcess`, `screenshot` and
  `applySchedule`.
- Every action is an API call with a result. The developer connects it
  to their own buttons.
- **Transport:** WebSocket. Control messages are JSON. Media packets are
  binary frames with a 32-byte header (see `@yume-stream/protocol`).
- **Decode:** WebCodecs (`VideoDecoder` for H.264, `AudioDecoder` for Opus).
- **Render:** the video frame, optional WGSL post-processing on WebGPU,
  then subtitles on a virtual canvas, then one copy to the real canvas.
  - WebGPU available: post-processing runs before the frame is drawn.
  - No WebGPU: WebGL fallback. Video and subtitles work; post-processing
    is disabled.
- **Post-processing:** `postProcess('wgsl', ...)` takes WGSL code.
  Built-in filters (`saturation`, `brightness`, `contrast`, ...) are in
  the core. GLSL is not used.
- **Subtitles:** ASS/SSA with SubtitlesOctopus (libass in a Web Worker),
  SRT and VTT with a small built-in renderer. Several tracks per stream,
  chosen by the client. Subtitles are also available as timed text cues.
- **Screenshot:** returns base64. Option `includeSubtitles` selects with or
  without subtitles. The image is taken from the virtual-canvas inputs,
  not from the physical canvas.
- **Quality:** `setQuality(index)` picks a rendition, `setQuality('auto')`
  turns on ABR. ABR watches the media lead (received media ahead of the
  playhead): it steps down one rendition when the lead is under 1.2 s and
  probes one step up after 6 s with a lead of 3 s or more. The probe hold
  time doubles after each step down (up to 30 s).
- **Quality switch signal:** `on('qualitySwitch', ...)` reports a rendition
  switch with `phase` (`pending`, `applying`, `waiting`, `done`, `cancelled`),
  the `from` and target `rendition`, `auto`, and `gapMs` on `done` (time
  between the last old frame and the first new frame). `active` is true only
  in `waiting`: the old frames are used up and no new frame has been on
  screen for about 100 ms. Shorter gaps are frame jitter and only appear in
  `gapMs`. A developer can show a spinner while `active` is true;
  `qualitySwitching` is true from request until `done` (or `cancelled`).
- **Stall signal:** `on('stall', ...)` reports any stopped picture, not only
  quality switches. `active` is true when the stall starts (buffer gate, no
  frame rendered for about 100 ms while playing, or a rendition switch) and
  false when playback runs again after the buffer is ready; `reason` is
  `buffering` (start, seek or resume wait for the buffer), `quality-switch`,
  `network` (packets missing or late, with the playback rate in `detail`),
  `decode`, or `unknown`. The event carries `detail`, `position`,
  `playbackRate`, and `gapMs` on the end event. The `stalled` getter returns
  the active stall or null. The test page spinner is driven by this event and
  shows the reason.
- **Buffer gate:** the player starts or resumes video (start, seek, quality
  switch, recovery from a stall) only when 10 s of media (or the rest of the
  stream) is buffered ahead of the playhead and the frame at the playhead is
  decoded. Until then it is in a `buffering` stall: audio is paused and the
  progress position is held at the same point. The client keeps the received
  packets encoded in memory and decodes only about 2 s ahead of the playhead,
  so a 10 s network buffer does not become a 10 s buffer of decoded frames.
- **Stall holds the clock:** when a stall starts for any reason, the player
  freezes the playback clock at the stall position: audio stops and the
  progress position does not move, so video never skips ahead to catch up.
  Playback continues from the same point when the buffer is ready again.
- **Playback rate:** `setPlaybackRate(0.25 .. 4)`. Video and audio follow the
  rate. The audio pitch stays the same: rates other than 1x go through a
  built-in WSOLA time stretcher (`stretch.ts`), while 1x plays the decoded
  chunks directly. The stretcher works on 20 ms output blocks with a 60 ms
  window and aligns each block to the previous waveform by correlation.
- **Background tabs:** `requestAnimationFrame` stops and main-thread timers
  are throttled when a tab is hidden. Audio scheduling, progress messages,
  ABR and end detection run from a tiny Worker timer (20 ticks per second),
  so audio keeps playing in the background; video rendering resumes when the
  tab is visible again.
- **Video on/off:** `setVideoEnabled(false)` ignores video packets and frees
  decoded frames; audio keeps playing. Turning video on again asks the server
  to restart video from the current position, so decoding starts from a
  keyframe at once, and waits for the video buffer like any other start.
- **Stream info:** the server sends the stream info unchanged. The client
  shows past, active and planned interrupts only if the developer asks.
- **Controls:** volume/mute, playback rate, pause/resume, seek, rendition
  selection, video on/off, and filters.

## Repository layout

```
yume-stream/
├── README.md
├── LICENSE                  MIT
├── package.json             npm workspaces
├── tsconfig.base.json
├── packages/
│   ├── protocol/                @yume-stream/protocol
│   │   └── src/
│   │       ├── ids.ts           ID types
│   │       ├── timeline.ts      instructions, rules, timeline pieces
│   │       ├── attributes.ts    stream/source/rendition attributes, stream info
│   │       ├── packet.ts        binary packet header encode/decode
│   │       ├── messages.ts      JSON control messages
│   │       └── index.ts
│   ├── server/                  @yume-stream/server
│   │   └── src/
│   │       ├── server.ts        YumeServer, createYumeServer, sources and streams
│   │       ├── session.ts       one WebSocket session, pump, seek and quality switch
│   │       ├── encoder.ts       ffmpeg pipeline (libx264 + libopus), packets
│   │       ├── cache.ts         shared segment cache (video per rendition, audio once)
│   │       ├── probe.ts         ffprobe metadata
│   │       ├── avc.ts           Annex B splitter, SPS/PPS -> avcC, codec string
│   │       ├── ogg.ts           Ogg Opus reader, OpusHead, packet durations
│   │       ├── ws.ts            minimal WebSocket server connection (RFC 6455)
│   │       ├── stream.ts        stream state, rendition ladder types, attributes builder
│   │       └── index.ts
│   └── client/                  @yume-stream/client
│       └── src/
│           ├── index.ts         YumeStream (connect, play, pause, seek, quality, events)
│           ├── abr.ts           ABR controller (media lead water marks)
│           ├── transport.ts     WebSocket transport
│           ├── audio.ts         audio output, playback clock and rate
│           ├── stretch.ts       WSOLA pitch-preserving time stretcher
│           └── renderer.ts      WebGPU renderer, WebGL2 fallback
└── examples/
    ├── test-server/server.mjs   test media server + static page server
    └── test-client/             index.html + main.ts test page
```

## Getting started

```bash
npm install
npm run build
```

### Try the example

```bash
npm run example
```

Then open <http://localhost:8081> in Chrome or Edge. The test server listens
on port 8080 (`ws://localhost:8080/ws`, stream id `demo`) and creates
`media/test.mp4` with ffmpeg if the file does not exist. Use `PORT`,
`PAGE_PORT` and `MEDIA` environment variables to change the ports or the
source file.

### Requirements

- Node.js 20 or newer (tested on Node 26).
- `ffmpeg` and `ffprobe` in `PATH`, with `libx264` and `libopus`.
- A Chromium browser (Chrome or Edge) with WebCodecs. WebGPU enables
  post-processing.

## Roadmap

- [x] **Step 0:** plan, README, license, monorepo skeleton, protocol types.
- [x] **Step 1:** server core: HTTP + WebSocket server, streams and sessions,
  ffmpeg pipeline (H.264 + Opus), packetization; small test server.
- [x] **Step 2:** client core: WebSocket transport, WebCodecs decode,
  WebGPU render, WebGL2 fallback; small test page.
- [x] **Step 3:** playback controls (rate, video on/off), quality ladder, shared segment cache and ABR.
- [ ] **Step 4:** interrupt engine: video-level rules and session schedules.
- [ ] **Step 5:** subtitles: ASS (SubtitlesOctopus), SRT/VTT renderer, cue API.
- [ ] **Step 6:** post-processing filters, screenshot, subtitles overlay composition.
- [ ] **Step 7:** examples, tests, HLS support (later stage).

## Design decisions (v1)

- Codec: H.264 video (no B-frames, IDR forced at known interrupt points),
  Opus audio at 48 kHz.
- Quality: shared rendition ladder, shared encode and cache; sessions have
  independent positions.
- Transport: WebSocket binary; control messages are JSON; media packets use
  the binary header in `packages/protocol/src/packet.ts`.
- Session instructions arrive in advance; late ones trigger on-demand
  encoding of the extra source.
- ASS/SSA via SubtitlesOctopus; SRT/VTT via a built-in renderer.
- Screenshot from virtual-canvas inputs, base64 result.
- Packages: `@yume-stream/protocol`, `@yume-stream/server`,
  `@yume-stream/client`.
- Out of scope for v1: HLS input/output, live sources, full Firefox/Safari
  support (best effort only).

## Credits and third-party code

- [SubtitlesOctopus](https://github.com/libass/JavascriptSubtitlesOctopus)
  (MIT) for ASS/SSA rendering, uses libass compiled to WebAssembly.
- [ffmpeg](https://ffmpeg.org/) as an external system tool (not bundled).

## License

MIT. See [LICENSE](LICENSE).
