# Architecture

This document describes how Yume-Stream works: the protocol, the controller
server, the HLS packages, the browser client, the quality and buffer logic,
and the design decisions for v2. For a quick overview, see the
[README](../README.md).

> **Status:** Steps 0-6 are implemented (subtitles, filters and screenshot).
> Media delivery is now client-side HLS VOD from a CDN; the server is a
> controller only.

## Overview

```
 Viewer browser                      Yume-Stream server (control)       CDN (static files)
 ┌────────────────────┐  WebSocket   ┌──────────────────────────┐      ┌──────────────────┐
 │ @yume-stream/client│◄────────────►│ @yume-stream/server      │      │ HLS VOD package  │
 │ HLS fetch + demux  │ JSON control │ streams, sessions        │      │ master.m3u8      │
 │ WebCodecs decode   │ (no media)   │ timeline plan engine     │      │ <h>p/index.m3u8  │
 │ WebGPU / WebGL     │              │ buffer frontier, epochs  │      │ audio/index.m3u8 │
 │ canvas + subtitles │              └──────────────────────────┘      │ init.mp4, *.m4s  │
 └─────────┬──────────┘                                                └────────▲─────────┘
           │            HTTP(S) GET playlists, init and fMP4 segments          │
           └──────────────────────────────────────────────────────────────────┘
```

Media is packaged ahead of time with the repository's HLS packager
(`@yume-stream/packager`, CLI `yume-package`):

```
media/test4.mp4 ──ffmpeg──► cdn/main/
                              master.m3u8            audio group + variants
                              180p/index.m3u8 ...    video-only fMP4, 2 s segments
                              180p/init.mp4, seg_*.m4s
                              audio/index.m3u8       shared AAC-LC fMP4
                              audio/init.mp4, seg_*.m4s
                              metadata.json          what addSource() takes
```

The server never downloads media. The owner packs the files, uploads the
directory to a CDN (CORS must allow the viewer's origin) and registers the
source with metadata and playlist URLs (`addSource`). With 1000 viewers on
different streams, the server handles only small JSON control messages and
the CDN serves the media.

## Principles

- **Controller, not media server.** The server owns the stream definition,
  the timeline plan engine, interrupts and per-session state. It sends no
  media bytes.
- **Full control over playback.** Playback controls, quality, subtitles,
  video filters and screenshot are part of the library API today.
- **Interrupts at two scopes.**
  - **Video-level:** a persistent rule stored on the stream. Every viewer
    meets it when playback reaches that point.
  - **Session-level:** an instruction from one client. It changes only that
    viewer's session, not the stream and not other viewers.
- **Interrupts behave the same in the player.** Planned interrupts keep
  their main-timeline time. A late interrupt starts after the media already
  buffered, with no seek back and no re-buffer.
- **Every viewer watches on their own.** Yume-Stream is a VOD stream, not a
  live broadcast. Each viewer has a separate position, session schedule,
  CDN fetches and decoder state.
- **Open source.** MIT license. Small dependencies whose code we can read
  and understand.

## Server (`@yume-stream/server`)

- Opens its own HTTP + WebSocket server (`createYumeServer`). HTTP serves
  `/streams` (stream list JSON) and `/`; WebSocket serves `/ws`.
- A **source** is registered with `addSource(id, options)`: duration, top
  video size/frame rate, optional audio info (`codec`, `sampleRate`,
  `channels`), a quality ladder `renditions: [{ width, height, bitrate,
  codec, uri }]` (sorted by bitrate, lowest first; each URI is the HLS media
  playlist URL) and `audioUri` (the shared audio playlist URL). No file is
  read or probed; URLs may be absolute CDN links or relative same-origin
  paths. Missing or invalid metadata throws.
- A **stream** is created with `createStream({ id, sourceId, title?,
  subtitles? })`. Its rendition ladder comes from the main source. Subtitle
  tracks are given as CDN URLs: `{ id?, label, language, uri, format? }`
  (format from the extension unless set: `.ass`, `.ssa`, `.srt`, `.vtt`;
  unique IDs, default IDs `sub-1`, `sub-2`, ...). Attributes (`id`, `label`,
  `language`, `format`, `uri`) are in `info.attributes.subtitles`; the client
  fetches the text from the URI itself. The server never reads the file.
- A viewer connects with a WebSocket. Each connection is one **session**.
  Active streams can list their attributes to their owner (`getStreams`).
- Clients refer to sources by ID only and can not give file paths or URLs.
- The **plan engine** (`plan.ts`) turns stream rules and one session's
  instructions into the effective plan: output timeline pieces, per-track
  **runs** (output range mapped to a source and source in-point) and muted
  ranges. `info` and `plan` messages carry the plan: timeline, `videoRuns`,
  `audioRuns`, mutes, interrupts, the source list (main first, then every
  source the plan uses, with its HLS URLs) and the rendition ladder.
- Interrupts are validated against the registered sources at schedule time
  (source exists, in/out inside the source, range inside the main timeline).
  An invalid instruction returns an `invalid_instruction` error and does
  not change the plan.
- **Flow control / buffer frontier:** the client sends `progress { time,
  paused, buffered }`. `buffered` is the end of the media it has fetched
  (output timeline, seconds). The server uses `max(buffered, time)` as the
  client's **buffer frontier**.
- A plan change (schedule, cancel or a stream rule change) during playback
  does not reset the client. It bumps the epoch, sends the `interrupt`
  message(s) and a `plan` message with the new info. `plan.info.attributes.
  startTime` is the buffer frontier: media before it stays valid, the client
  applies the new runs from there on and trims anything after it. If the
  frontier is not known yet (no `progress`), the server sends a full `info`
  reset instead.
- A **late instruction** (its point is behind the buffer frontier) moves
  forward to the frontier and keeps its length. A future instruction keeps
  its main-timeline time.

## Protocol (`@yume-stream/protocol`, version 2)

The WebSocket carries JSON control messages only. There are no binary
packets (the old `packet.ts` is removed).

Client to server:

| Message | Fields | Meaning |
|---|---|---|
| `hello` | `protocol: 2`, `streamId`, `startTime?` | Open the session. |
| `schedule` | `schedule: { scope: 'session', replace, instructions }` | Session instructions. |
| `cancelInstruction` | `id` | Cancel one session instruction. |
| `progress` | `time`, `paused`, `buffered?` | Playhead, pause state, buffer frontier. |

Server to client: `welcome` (`sessionId`), `info` (full stream state, new
epoch), `plan` (mid-stream plan change, new epoch), `interrupt` (one
interrupt entry, active/scheduled/cancelled), `error` (`code`, `message`).

## Interrupts

All instruction times are in seconds on the main source's timeline.
Tracks are `video` or `audio`.

| Instruction | Effect | Duration |
|---|---|---|
| `mute` | Turn a track of the main source off from `from` to `to`. Audio is silence, video holds its last frame. | Same |
| `insert` (splice) | Play another source at `at` (optionally `in`/`out`). The main timeline waits at `at` and continues after the insert. | Grows by the insert length |
| `cut` | Replace the range `[at, at + duration)` of a track with another source (`with.sourceId`, `with.in`). The main source keeps running under it. | Same |

Interrupts run at two scopes:

- **Video-level rules** belong to the stream. The server owner adds and
  removes them with `addVideoInterrupt(streamId, instruction)`,
  `removeVideoInterrupt(streamId, id)` and lists them with
  `getVideoInterrupts(streamId)`. Every session of the stream gets the new
  plan (new epoch) at its current position.
- **Session instructions** come from one client with
  `applySchedule(instructions, { replace })` (the `schedule` message) and
  `cancelInstruction(id)`. They change only that session. `cancelInstruction`
  removes a session instruction, not a stream rule.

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

Session instructions that arrive in advance keep their point on the main
timeline. An instruction that arrives when its point is already behind the
buffer frontier (a late interrupt, e.g. a button press while 12 s are
buffered) is moved to the frontier: it starts from the first media not
fetched yet and keeps its length. The client sees it after the buffered
media is used up, with no seek back and no re-buffer.

For a mid-stream change, `schedule` with `replace: true` replaces only
instructions that have not started yet. A splice (`insert`) that already
started stays in the plan so the output timeline stays continuous; past
mutes and cuts are dropped. `cancelInstruction` on a started splice returns
`instruction_passed`. The client keeps buffered mute ranges from dropped
instructions (clamped to the buffered media, ahead of the playhead) when a
`plan` message arrives, so the picture holds the frame and does not stall on
the gap.

Each plan change increases the **epoch** and sends an `interrupt` message
(the added, scheduled or cancelled interrupt with status and `outputTime`).
A full reset (`info`) happens on connect, when the server has no frontier
yet, or on a rare fallback (a removed past splice at the end). A mid-stream
change sends `plan`: the client replaces its stream info and epoch, keeps
buffered media up to `startTime`, trims after it and restarts its media
pumps from there. The client exposes the change as the `info`/`interrupt`
events and in `streamInfo`.

The test page has buttons to try an insert, a video cut, an audio mute and
a video mute on session level, plus a clear button. A late press appears
when the current buffer runs out. It also lists the stream's subtitle tracks
in a select (Off by default), has a filter select and two screenshot buttons
(with and without subtitles).

## Client (`@yume-stream/client`)

- Import the package, create the client with a server URL, a stream ID
  and a canvas, then call methods such as `connect`, `play`, `pause`,
  `seek`, `setVolume`, `setPlaybackRate`, `setQuality`, `setVideoEnabled`,
  `setFilter`, `setGpuEffect`, `screenshot`, `setSubtitleTrack` and
  `applySchedule`.
- Every action is an API call with a result. The developer connects it
  to their own buttons.
- **Transport:** WebSocket JSON control only (`transport.ts`). Media comes
  from the CDN URLs in `info.attributes.sources`.
- **HLS fetch and demux:**
  - `hls.ts` parses VOD media playlists (m3u8 + fMP4: `EXT-X-MAP`,
    `EXTINF`, segments, `ENDLIST`) and picks the segment for a time.
  - `media-loader.ts` fetches playlists, init segments and media segments
    with an in-memory cache (LRU) and resolves relative URLs against the
    page URL. Relative CDN paths work on the same origin; absolute URLs
    point at an external CDN (CORS required).
  - `mp4.ts` parses the fMP4 init segment (`avcC` → codec string, size,
    SPS/PPS; `esds` → AAC AudioSpecificConfig) and media segments
    (`moof` + `mdat` sample tables). Video samples are converted to
    Annex-B with SPS/PPS injected before keyframes; audio samples are raw
    AAC access units.
- **Media pumps:** two async pumps (video and audio) walk the plan's
  `videoRuns` / `audioRuns`. Each maps output time to a source and source
  in-point, fetches the needed segment from the CDN for the current
  rendition (or the shared audio playlist for the audio source), demuxes it
  and queues config + samples. The pump keeps `playing` lead at 12 s
  (paused 1.5 s). When the source segment starts before the run start
  (seek or cut into the middle of a GOP), earlier frames are decoded as
  negative-timestamp pre-roll and dropped in `onVideoFrame`, so decoding
  starts on a keyframe.
- **Interrupts:** `applySchedule(instructions, { replace })` and
  `cancelInstruction(id)` send session instructions. A mid-stream `plan`
  message updates info, epoch and duration from `startTime` (the buffer
  frontier): frames, packets, audio and decoded output after the frontier
  are trimmed and both pumps restart there with the new runs. Buffered
  media before the frontier stays. `info` resets the client completely
  (connect and fallback).
- **Seek and quality are local:** `seek` restarts the pumps at the target
  position with new CDN fetches; `setQuality` restarts the video pump with
  the new rendition's playlist. Neither bumps the server epoch. The client
  requests a keyframe-start segment and uses pre-roll decode for an exact
  position.
- **Buffering and end:** while playing the pumps fetch up to 12 s ahead of
  the playhead (1.5 s paused). When both pumps reach the plan end, the
  client marks the stream ended after the remaining buffer plays; the audio
  output gets an end marker and the `ended` event fires at the duration.
- **Muted ranges:** `info.mutes` lists output ranges where a track has no
  media. The buffer gate counts a muted range as available media. During
  a video mute the player holds the last rendered frame and keeps the audio
  clock running without a stall. During an audio mute it keeps playing
  video with silence on the audio track.
- **Video configs in order:** config entries (avcC) enter the video queue
  and are applied when the decoder reaches them. Earlier queued packets from
  the old source still decode; packets at or after the config time are
  dropped. This lets a cut or insert switch sources mid-stream without
  losing the frames between the decode horizon and the cut point.
- **Decode:** WebCodecs (`VideoDecoder` for H.264 Annex-B, `AudioDecoder`
  for AAC-LC with the AudioSpecificConfig description).
- **Render:** the video renderer draws to an offscreen video canvas.
  SRT/VTT text and ASS draw to separate transparent overlay canvases. The
  compositor copies the video canvas and at most one subtitle layer to the
  visible canvas; the same copy can write to another 2D canvas for a
  screenshot. Because the filter runs in the video renderer, it applies to
  the video image only and never to the subtitle layer.
  - WebGPU available: the WebGPU renderer is used. An optional external GPU
    effect runs first, then the filter runs in the WGSL fragment shader
    before composition.
  - No WebGPU: WebGL2 fallback. The same filters run in the GLSL fragment
    shader; external GPU effects are skipped.
- **Filters:** `setFilter(name, options?)` selects `'none'`, `'grayscale'`,
  `'sepia'`, `'invert'`, `'blur'` or `'saturation'`; `filter` returns the
  current name and the diagnostics carry it. `options.strength` scales the
  filter: for saturation 0 = grayscale, 1 = unchanged, above 1 = stronger
  colors (default 1.5); for blur it multiplies the radius; other filters
  ignore it. A negative or non-finite strength throws. The blur radius
  follows the frame height, so it looks the same at every rendition. A
  filter change redraws the current frame, also while paused. Order is
  fixed: effect and filter on the video, then the subtitle overlay on top,
  so subtitles are not filtered.
- **External GPU effects (WebGPU only):** `setGpuEffect(descriptor | null)`
  runs a multi-pass WGSL chain for each frame, for example an Anime4K
  upscaler. The descriptor has `name`, an optional `outputSize` and
  `create(context)`, which returns a pipeline with `pass(encoder)`,
  `getOutputTexture()` and an optional `destroy()`. The context gives the
  device, an rgba16float `inputTexture` with the current frame, `inputSize`
  and `outputSize`. The output texture size becomes the render output size,
  so the video canvas, the compositor, subtitle overlay and screenshot all
  follow it (for example 3840x2160 from a 1080p rendition). The built-in
  filter runs after the effect. On the WebGL2 fallback `setGpuEffect` logs
  one warning and keeps the normal video size. Up to two effect frames may
  be in flight; a frame that arrives while the GPU is still busy is dropped
  (the player keeps the audio clock). Diagnostics report `gpuEffect`,
  `gpuEffectActive`, `outputWidth`, `outputHeight`, `gpuRenderMs` (smoothed
  time from submit to GPU completion, including the queue),
  `gpuSkippedFrames` and `gpuFrames` (frames finished on the GPU).
- **Subtitles:** `setSubtitleTrack(id | null)` picks a track or turns them
  off (off by default). Track text is fetched once from `attributes.
  subtitles[i].uri` (the CDN) and cached; `subtitleTrackLoaded` tells when
  it is ready. Events: `subtitleTrack` (selection or loaded state) and `cue`
  (active cue set changed). Cue API: `getSubtitleCues(trackId?)` returns
  timed text cues `{ start, end, text, index }` in seconds on the effective
  timeline (loads the track if needed); `getActiveCues()` returns the cues at
  the current position.
  - **Time base:** subtitle files are timed on the main source timeline. The
    client maps the output position through `info.timeline`: on a main piece
    it uses `piece.in + (output - piece.start)`; on an inserted clip it hides
    main subtitles. Inserted clips shift later cues on the output timeline; a
    cue that spans an insert becomes two output cues with the same `index`.
    `plan` updates (insert added or removed) re-map cues without a reload.
  - **SRT/VTT:** the built-in 2D renderer strips inline tags, wraps text and
    outlines it. `subtitles.style` sets the font, colors and margins. Cues
    stack at the bottom center by default. Horizontal WebVTT cues can use
    `line` (row 0 at the top, -1 at the bottom, or a percentage),
    `position` (horizontal percentage) and `align` (text within the cue box).
    For example, `line:5% position:10% align:start` puts left-to-right text
    near the top left. Automatic lines stack above occupied rows. Regions,
    vertical writing and `size` are ignored.
  - **ASS/SSA:** SubtitlesOctopus (libass in a Web Worker). The app hosts
    `subtitles-octopus.js`, the worker, WASM and fonts and passes their URLs
    in `subtitles.octopus` (`scriptUrl`, `workerUrl`, `legacyWorkerUrl`,
    `fallbackFont`, `fonts`, `availableFonts`, `targetFps`); the script is
    loaded on demand. SubtitlesOctopus draws asynchronously on its own
    overlay canvas and the compositor copies it when it paints. On a seek,
    plan change, resize, track switch or an inserted clip, the ASS canvas is
    cleared and the layer stays hidden until the worker paints for the new
    time, so a stale subtitle frame can not appear. Plain-text cues for ASS
    come from `Dialogue:` lines (override tags removed, drawing events
    skipped); styling stays with libass.
- **Screenshot:** `screenshot({ includeSubtitles, type, quality })` returns
  a `Blob` (PNG by default) of the current frame at the video size. The
  active filter is always included. `includeSubtitles` (default true) adds
  the selected subtitle layer; `false` gives the clean video. The image is
  cut from the virtual-canvas inputs, not from the physical canvas.
- **Quality:** `setQuality(index)` picks a rendition, `setQuality('auto')`
  turns on ABR. ABR watches the media lead (fetched/decoded media ahead of
  the playhead): it steps down one rendition when the lead is under 1.2 s
  and probes one step up after 6 s with a lead of 3 s or more. The probe
  hold time doubles after each step down (up to 30 s). A switch restarts
  the video pump on the new playlist from the current position.
- **Quality switch signal:** `on('qualitySwitch', ...)` reports a rendition
  switch with `phase` (`pending`, `applying`, `waiting`, `done`,
  `cancelled`), the `from` and target `rendition`, `auto`, and `gapMs` on
  `done` (time between the last old frame and the first new frame).
  `active` is true only in `waiting`: the old frames are used up and no new
  frame has been on screen for about 100 ms. Shorter gaps are frame jitter
  and only appear in `gapMs`. A developer can show a spinner while `active`
  is true; `qualitySwitching` is true from request until `done` (or
  `cancelled`).
- **Stall signal:** `on('stall', ...)` reports any stopped picture, not only
  quality switches. `active` is true when the stall starts (buffer gate, no
  frame rendered for about 100 ms while playing, or a rendition switch) and
  false when playback runs again after the buffer is ready; `reason` is
  `buffering` (start, seek or resume wait for the buffer), `quality-switch`,
  `network` (segments missing or late, with the playback rate in `detail`),
  `decode`, or `unknown`. The event carries `detail`, `position`,
  `playbackRate`, and `gapMs` on the end event. The `stalled` getter returns
  the active stall or null. The test page spinner is driven by this event and
  shows the reason.
- **Buffer gate:** the player starts or resumes video (start, seek, quality
  switch, recovery from a stall) only when 10 s of media (or the rest of the
  stream) is buffered ahead of the playhead and the frame at the playhead is
  decoded. Until then it is in a `buffering` stall: audio is paused and the
  progress position is held at the same point. The client queues fetched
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
  window and aligns each block to the previous waveform by correlation. It
  is fed only a little ahead of the clock, so trimmed segment tails reach it
  clean (no padding or silence at the 2 s grid).
- **Background tabs:** `requestAnimationFrame` stops and main-thread timers
  are throttled when a tab is hidden. Audio scheduling, progress messages,
  ABR and end detection run from a tiny Worker timer (20 ticks per second),
  so audio keeps playing in the background; video rendering resumes when the
  tab is visible again.
- **Video on/off:** `setVideoEnabled(false)` ignores video packets and frees
  decoded frames; audio keeps playing. Turning video on again restarts the
  video pump locally from the current position, so decoding starts from a
  keyframe at once, and waits for the video buffer like any other start.
- **Stream info:** the server sends the stream info unchanged. The client
  shows past, active and planned interrupts only if the developer asks.
- **Controls:** volume/mute, playback rate, pause/resume, seek, rendition
  selection, video on/off, subtitles, filters and screenshot work today.

## Repository layout

```
yume-stream/
├── README.md
├── LICENSE                  MIT
├── package.json             npm workspaces, build/test scripts
├── tsconfig.base.json
├── .github/
│   └── workflows/checks.yml CI: typecheck and npm test on push and pull requests
├── docs/
│   ├── architecture.md      this document
│   └── performance.md       measurements from the earlier server-encoding design
├── scripts/
│   └── checks/              controller, packager and browser (CDP) checks, fixtures.mjs, run.mjs
├── packages/
│   ├── protocol/                @yume-stream/protocol
│   │   └── src/
│   │       ├── ids.ts           ID types
│   │       ├── timeline.ts      instructions, rules, timeline pieces, track runs
│   │       ├── attributes.ts    stream/source/rendition attributes, stream info
│   │       ├── messages.ts      JSON control messages (v2)
│   │       └── index.ts
│   ├── packager/                @yume-stream/packager (CLI: yume-package)
│   │   ├── README.md            CLI, options, output layout, CDN setup
│   │   └── src/
│   │       ├── index.ts         packageHls: ffmpeg HLS fMP4 package + metadata.json
│   │       └── cli.ts           yume-package command line
│   ├── server/                  @yume-stream/server
│   │   └── src/
│   │       ├── server.ts        YumeServer, createYumeServer, sources and streams
│   │       ├── session.ts       one WebSocket session, plan updates, progress, frontier
│   │       ├── plan.ts          interrupt plan engine (insert/cut/mute, runs, mutes)
│   │       ├── ws.ts            minimal WebSocket server connection (RFC 6455)
│   │       ├── stream.ts        stream state, source attributes, stream info builder
│   │       └── index.ts
│   └── client/                  @yume-stream/client
│       └── src/
│           ├── index.ts         YumeStream (connect, play, pause, seek, quality, subtitles, events)
│           ├── transport.ts     WebSocket control transport (JSON only)
│           ├── hls.ts           VOD m3u8 parser
│           ├── mp4.ts           fMP4 init/segment demuxer (avcC, esds/AAC, Annex-B)
│           ├── media-loader.ts  playlist/init/segment fetch + cache
│           ├── abr.ts           ABR controller (media lead water marks)
│           ├── audio.ts         audio output, playback clock and rate (AAC)
│           ├── stretch.ts       WSOLA pitch-preserving time stretcher
│           ├── renderer.ts      WebGPU renderer, WebGL2 fallback, filters
│           ├── filters.ts       video filter names and shader modes
│           ├── compositor.ts    video + subtitle overlay composition to the visible canvas
│           ├── subtitle-controller.ts  track selection, cue map, overlay state
│           ├── subtitle-parse.ts       SRT/VTT/ASS parsers, timeline mapping
│           ├── subtitle-render.ts      built-in SRT/VTT text renderer and style
│           └── subtitle-octopus.ts     SubtitlesOctopus loader and wrapper
└── examples/
    ├── test-server/server.mjs   controller + static page server; packages test media into a test CDN
    └── test-client/             index.html + main.ts test page
```

## Design decisions (v2)

- Media: HLS VOD (`m3u8` + fMP4) on a CDN. Video is H.264 per rendition
  (no B-frames, IDR every 2 s segment, Constrained Baseline/High); audio is
  AAC-LC 48 kHz in a separate audio playlist shared by all variants
  (`EXT-X-MEDIA` audio group). VOD only for now.
- Source definition comes from the caller (`addSource` metadata + URLs); the
  server never touches the CDN.
- Transport: WebSocket carries JSON control messages only. Media is fetched
  by the client over HTTP(S) from the CDN, which must allow CORS.
- The server is a controller: plan, interrupts, buffer frontier, epochs.
  Interrupt behavior in the player is unchanged; a late interrupt starts at
  the buffer frontier, a planned one at its main-timeline time.
- Seek and quality changes are local client operations: new CDN fetches,
  same epoch, keyframe-start segments with pre-roll decode.
- Packager: `yume-package` (ffmpeg `libx264` + AAC, fMP4, 2 s segments,
  metadata.json) in this repository.
- ASS/SSA via SubtitlesOctopus (app-hosted files); SRT/VTT via a built-in
  text renderer. Subtitles are fetched from CDN URIs, timed on the main
  source timeline and follow inserts; plain-text cues are available for
  every format.
- Post-processing filters in the video renderer (WGSL on WebGPU, GLSL on
  WebGL2) before the subtitle overlay, and optional multi-pass external GPU
  effects on WebGPU (output size sets the canvas size); screenshot from
  virtual-canvas inputs as a Blob, with or without subtitles.
- Packages: `@yume-stream/protocol`, `@yume-stream/packager`,
  `@yume-stream/server`, `@yume-stream/client`.
- Out of scope for now: HLS live playlists, encrypted HLS, full
  Firefox/Safari support (best effort only).
