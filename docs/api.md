# API reference

Reference for the Yume-Stream packages, the `yume-package` CLI and the
control protocol (version 2). The types are defined in
[`packages/protocol/src`](../packages/protocol/src),
[`packages/packager/src`](../packages/packager/src),
[`packages/server/src`](../packages/server/src) and
[`packages/client/src`](../packages/client/src). For step-by-step tasks,
see the [usage guide](usage.md); for the design, see
[architecture.md](architecture.md).

This page matches `main` commit `bd1d42e` (27 December 2026). Yume-Stream
is early development; the API and the protocol can change at any time.

All packages are npm workspaces in this repository, version `0.1.0`,
ES modules (`"type": "module"`), with TypeScript declarations under
`dist/`. After `npm run build`:

- `@yume-stream/protocol` — types, timeline instructions, message shapes.
- `@yume-stream/packager` — `packageHls()` and the `yume-package` binary.
- `@yume-stream/server` — `YumeServer`, `createYumeServer()`.
- `@yume-stream/client` — `YumeStream`.

## @yume-stream/packager

### CLI: `yume-package`

```
Usage: yume-package <input file> [output dir] [options]

Without an output dir it writes to <input name>-hls next to the input file.
```

Turns one media file into an HLS VOD package (`m3u8` + fMP4): master
playlist, one video playlist per rendition, one shared AAC audio playlist,
and `metadata.json` for `YumeServer.addSource()`.

| Option | Default | Meaning |
|---|---|---|
| `<input file>` | required | Any file that `ffprobe` reads and that has a video stream. |
| `[output dir]` | `<input name>-hls` next to the input | Package directory. Created when missing. |
| `-r, --renditions <list>` | 1080p/720p/480p/360p steps that fit the source, plus the source height | Comma-separated ladder. Each entry is a height (`480p`, `480`), a size (`1280x720`), with an optional bitrate after `:` (`720p:2500k`, `1280x720:3M`). Bitrates accept `k`, `M` or bits per second. |
| `-s, --segment <seconds>` | `2` | Segment and keyframe duration; positive number. |
| `-a, --audio-bitrate <rate>` | `128k` | AAC-LC audio bitrate (`128k`, `192k`, `192000`). |
| `-p, --preset <name>` | `veryfast` | x264 preset. |
| `--no-overwrite` | off (`overwrite: true`) | Fail when the output directory already has `metadata.json` or `master.m3u8`. |
| `--json` | off | Print the metadata JSON on stdout instead of the summary. |
| `-h, --help` | | Print usage and exit with code 0. |
| `-V, --version` | | Print the package version and exit with code 0. |

- Progress lines go to stderr (`Probing source...`, `Packaging audio...`,
  `Packaging 720p (2/4)...`, `Writing playlists and metadata...`).
- Exit code 0 on success and for `--help`/`--version`, 1 on a packaging
  error, 2 when the number of positional arguments is wrong.
- Relative paths are resolved against the current working directory.

Output:

```
<out>/master.m3u8                 audio group + one variant per rendition
<out>/<height>p/index.m3u8        video-only media playlist
<out>/<height>p/init.mp4          fMP4 init segment (avcC)
<out>/<height>p/seg_00000.m4s ... fMP4 media segments
<out>/audio/index.m3u8            shared audio media playlist
<out>/audio/init.mp4
<out>/audio/seg_00000.m4s ...
<out>/metadata.json
```

Rendition folders are named `<height>p`. Two renditions with the same height
get the bitrate in the name (`720p-2500k`). `metadata.json` has the shape
below; each `uri` is relative to the package directory.

```ts
interface PackageMetadata {
  duration: number;
  video: { width: number; height: number; frameRate: number };
  audio: { codec: 'mp4a.40.2'; sampleRate: number; channels: number } | null;
  /** Lowest quality first. */
  renditions: Array<{
    index: number;
    width: number;
    height: number;
    /** Target bitrate in bits per second (video + audio). */
    bitrate: number;
    /** WebCodecs codec string of this H.264 variant, e.g. "avc1.64001f". */
    codec: string;
    /** HLS media playlist URL, relative to the package directory. */
    uri: string;
  }>;
  /** Relative audio playlist URL, or null when the source has no audio. */
  audioUri: string | null;
  /** Seconds between keyframes / segment duration used by the package. */
  segmentSeconds: number;
}
```

`metadata.video` is the highest rendition size and the source frame rate.
`audio.codec` is always `mp4a.40.2` (AAC-LC) when audio exists.

### `packageHls(input, outDir, options?)`

```ts
import { packageHls } from '@yume-stream/packager';

const metadata = await packageHls('media/test4.mp4', 'cdn/main', {
  renditions: [{ height: 180, videoBitrate: '250k' }, { height: 1080, videoBitrate: '6000k' }],
  segmentSeconds: 2,
  audioBitrate: '128k',
  preset: 'veryfast',
  overwrite: true,
  onProgress: (step) => console.error(step.stage, step.label ?? ''),
});
```

| Option | Type | Default | Meaning |
|---|---|---|---|
| `renditions` | `Array<{ width?: number; height?: number; videoBitrate?: number \| string }>` | steps that fit the source | Quality ladder. A missing height is computed from `width` and the source aspect; a missing width from the source aspect and `height`; dimensions are rounded to even numbers. A missing bitrate uses `defaultVideoBitrate(height)`. An empty array throws. |
| `segmentSeconds` | `number` | `2` | Segment and keyframe duration; must be > 0. |
| `audioBitrate` | `number \| string` | `128000` | AAC-LC bitrate; must be > 0. |
| `preset` | `string` | `'veryfast'` | x264 preset. |
| `overwrite` | `boolean` | `true` | When `false`, throw if `metadata.json` or `master.m3u8` exists in the output directory. |
| `onProgress` | `(step: PackageProgress) => void` | none | Called before each step. |

`PackageProgress`:

```ts
interface PackageProgress {
  stage: 'probe' | 'audio' | 'video' | 'playlist';
  label?: string;   // rendition name for video steps, e.g. "720p"
  current?: number; // 1-based video rendition number
  total?: number;   // number of video renditions
}
```

Behavior:

- Resolves `input` and `outDir` against the working directory. Throws
  `No input file at <path>` when the input is missing.
- Probes with `ffprobe`: the file must have a video stream with a width and
  height and a finite positive duration. Audio is optional.
- Validates options and the overwrite guard before it writes files. With
  `overwrite: true` it deletes and recreates the `audio` folder and each
  rendition folder it builds. Folders from an older package with a different
  ladder are not deleted.
- Audio, when the source has it: AAC-LC (`-profile:a aac_low`) at 48 kHz,
  channels `min(2, source channels)`, fMP4 HLS VOD segments. One playlist
  for all video renditions.
- Video per rendition: `libx264`, High profile, yuv420p, no B-frames, IDR
  keyframe at every segment boundary (`-g`, `-keyint_min`,
  `-sc_threshold 0`, `-force_key_frames`), `-b:v`/`-maxrate` at the target
  bitrate with a 2x buffer, scaled to the target size, fMP4 HLS VOD.
- Reads the codec string from the `avcC` box of each `init.mp4` with
  `avcCodecFromInit()`.
- Writes `metadata.json` and a `master.m3u8` (audio group via
  `EXT-X-MEDIA`, one `EXT-X-STREAM-INF` per rendition) and returns the
  metadata object.
- Throws when `ffmpeg`/`ffprobe` can not start (`Can not start ...`) or
  exits with a non-zero code (`... failed (code N): <last 600 chars of
  stderr>`).
- HLS VOD only; it writes no live playlists and no encryption.

Other exports:

- `parseBitrate(text: number | string): number` — `"1500k"`, `"2M"` or
  `"1500000"` to bits per second; returns `0` for invalid text.
- `defaultVideoBitrate(height: number): number` — 4 Mbps at 1000p and up,
  2.5 Mbps at 700p and up, 1.2 Mbps at 450p and up, 700 kbps at 330p and
  up, 400 kbps below.
- `avcCodecFromInit(init: Uint8Array): string` — reads the codec string
  (for example `avc1.64001f`) from an fMP4 init segment; throws when there
  is no `avcC` box.
- Types: `RenderTarget`, `PackageMetadataAudio`, `PackageMetadataRendition`,
  `PackageMetadata`, `PackageProgress`, `PackageOptions`.

## @yume-stream/server

```ts
import { YumeServer, createYumeServer } from '@yume-stream/server';
```

The server is a controller: it stores source metadata and HLS URLs, the
stream plan and session state. It never downloads or sends media.

### Options and lifecycle

```ts
interface YumeServerOptions {
  port?: number; // default 8080; 0 picks a free port
  host?: string; // default "127.0.0.1"
}
```

- `createYumeServer(options?)` creates a `YumeServer` and calls `listen()`;
  resolves with the instance.
- `new YumeServer(options?)` creates the HTTP server without listening.
- `server.listen(): Promise<{ host: string; port: number }>` starts the HTTP
  and WebSocket listener. Resolves with the bound address. Idempotent while
  already listening.
- `server.port: number` — the bound port after `listen()` (useful with
  `port: 0`), otherwise the configured port.
- `server.close(): Promise<void>` closes all sessions and stops the HTTP
  listener.

### Methods

| Method | Returns | Description |
|---|---|---|
| `addSource(id, options)` | `SourceAttributes` | Register a CDN HLS source. Throws when `id` already exists. Validates: `duration` finite > 0; `video.width`, `video.height`, `video.frameRate` > 0 (frameRate finite); at least one rendition, each with `width`, `height`, `bitrate` > 0, a non-empty H.264 `codec` string and a non-empty `uri`; when `audio` is given it needs `codec`, `sampleRate` > 0, `channels` > 0 and a non-empty `audioUri`. Renditions are sorted by bitrate, then height, then width, and get `index` 0..n-1. `video.codec` becomes the top rendition's codec. Does not read files or fetch URLs. |
| `createStream(options)` | `StreamHandle` | Create a stream on a registered source. Throws on an existing stream `id`, an unknown `sourceId`, or invalid subtitle tracks (empty or duplicate `id`, missing `label`/`language`/`uri`, unknown format). The quality ladder is copied from the main source at creation time. Subtitle track IDs default to `sub-1`, `sub-2`, ... Format comes from the URL extension (`.ass`/`.ssa` → `ass`, `.srt`, `.vtt`) unless `format` is set. |
| `removeStream(id)` | `boolean` | Remove a stream. Returns false when it does not exist. **Current behavior:** closes every open session, not only sessions of that stream. |
| `getStreams()` | `StreamInfo[]` | List streams with full attributes, timeline, runs, mutes and interrupts (`epoch: 0`, `startTime: 0`). This is the data served at `GET /streams`. |
| `addVideoInterrupt(streamId, instruction)` | `InterruptInfo` | Add a persistent video-level rule. Throws on an unknown stream, a missing main source, or an instruction validation error (the error message says what failed). The rule gets a generated `rule-<n>-<xxxx>` ID. Every session of the stream gets a new epoch and plan (or a full reset if it has no frontier yet). |
| `removeVideoInterrupt(streamId, id)` | `boolean` | Remove a video-level rule. Returns false when the stream or rule does not exist. Active sessions of the stream get a new epoch and a `cancelled` interrupt event for the rule. |
| `getVideoInterrupts(streamId)` | `InterruptInfo[]` | List the video-level rules of a stream with their status and `outputTime` (empty when the stream or its source is missing). |

Sources can not be removed or replaced while the server runs: a second
`addSource(id)` throws, and existing streams keep the ladder copied at
`createStream()`.

### Types

```ts
interface AddSourceOptions {
  label?: string;
  duration: number;
  video: { width: number; height: number; frameRate: number };
  audio?: { codec: string; sampleRate: number; channels: number } | null;
  /** Lowest quality first; index is assigned after sorting. */
  renditions: SourceRenditionInput[];
  audioUri?: string | null; // required when audio is set
}

interface SourceRenditionInput {
  width: number;
  height: number;
  bitrate: number; // bits per second, video + audio
  codec: string;   // WebCodecs H.264 string, e.g. "avc1.64001f"
  uri: string;     // HLS media playlist URL
}

interface CreateStreamOptions {
  id: StreamId;
  sourceId: string;
  title?: string;
  subtitles?: SubtitleTrackOption[];
}

interface SubtitleTrackOption {
  id?: string;        // default "sub-1", "sub-2", ...
  label: string;
  language: string;
  uri: string;        // ASS/SSA, SRT or WebVTT file URL
  format?: 'ass' | 'srt' | 'vtt'; // default from the URL extension
}

interface StreamHandle {
  readonly id: StreamId;
  readonly mainSourceId: string;
  readonly title?: string;
}
```

### HTTP and WebSocket endpoints

- `GET /` — plain text: server name, WebSocket endpoint and stream list
  path. Other methods and paths return 404.
- `GET /streams` — JSON array of `StreamInfo` (`getStreams()`).
- WebSocket: `ws://<host>:<port>/ws`. Every accepted WebSocket connection
  is one `StreamSession`. The current server accepts the upgrade request on
  any path; `/ws` is the conventional endpoint.

The server does **not** check authentication, the `Origin` header, the
`token` in `hello`, or a session or rate limit. It has no TLS.

### Server errors and close codes

Session errors are sent as `{ "type": "error", "code": "...", "message":
"..." }`.

| Code | When | Connection |
|---|---|---|
| `bad_message` | Text frame is not valid JSON or has no `type`. | stays open |
| `not_implemented` | Unknown client message type. | stays open |
| `already_started` | A second `hello` in the same session. | stays open |
| `protocol_mismatch` | `hello.protocol` is not 2. | closed with 1002 |
| `unknown_stream` | `hello.streamId` is not registered. | closed with 1008 |
| `unknown_source` | The stream's main source is missing. | closed with 1011 |
| `invalid_schedule` | `schedule.instructions` is not an array. | stays open |
| `invalid_instruction` | An instruction fails validation. No plan change. | stays open |
| `unknown_instruction` | `cancelInstruction` ID is not a session instruction. | stays open |
| `instruction_passed` | `cancelInstruction` on a session insert that already started. | stays open |

A successful session flow: client sends `hello` → server sends `welcome`
and then `info` (epoch 1). Session and stream changes then send `interrupt`
messages and either `plan` (mid-stream, new epoch from the buffer frontier)
or `info` (full reset at the current position).

Additional exports: `StreamSession`, `WsConnection`, `acceptWebSocket`,
`buildPlan`, `buildInterruptInfos`, `interruptStatusAt`,
`validateInstruction`, and types `SessionHooks`, `WsHandlers`,
`RegisteredSource`, `SourceRenditionMedia`, `StreamDefinition`,
`StreamRuntime`, `SubtitleTrack`, `EffectivePlan`, `PlanInterrupt`,
`PlanInterruptSpan`, `PlanSourceInfo`, `SourceLookup`, `TrackRun`. These
are the building blocks of the server; normal use needs only the methods
above.

## @yume-stream/client

```ts
import { YumeStream } from '@yume-stream/client';
```

The browser client fetches HLS playlists and fMP4 segments from the CDN,
demuxes them, decodes H.264 with WebCodecs `VideoDecoder` and AAC with
`AudioDecoder`, and renders with WebGPU (or WebGL2) on a canvas.

### `new YumeStream(options)`

```ts
interface YumeStreamOptions {
  /** WebSocket URL of the control server, e.g. "ws://localhost:8080/ws". */
  url: string;
  /** Stream ID to play. */
  streamId: StreamId;
  /** Canvas that receives the image. The client sets its size. */
  canvas: HTMLCanvasElement;
  /** Sent as `token` in hello. The current server ignores it. */
  token?: string;
  /** Start position on the effective timeline, seconds. Default 0. */
  startTime?: number;
  /** Subtitle options: text style for SRT/VTT, Octopus URLs for ASS/SSA. */
  subtitles?: {
    style?: SubtitleStyle;
    octopus?: OctopusOptions;
  };
}
```

Requirements: a Chromium browser with WebCodecs (`VideoDecoder`, and
`AudioDecoder` when the stream has audio) in a secure context (HTTPS or
`http://localhost`). `connect()` throws when `VideoDecoder` is missing.

### Lifecycle and state

| Member | Signature | Description |
|---|---|---|
| `connect` | `(): Promise<void>` | Set up the compositor, renderer and WebSocket, send `hello` and the initial `progress`, and resolve after `welcome`. Throws `Already connected` on a second call. Rejects on connection failure, a connection close before `welcome`, or a server error before `welcome` (for example `unknown_stream: ...`). `info` arrives right after `welcome`; wait for the `info` event before reading `streamInfo`, `duration` or renditions, and before `play()`. |
| `play` | `(): Promise<void>` | Start or resume playback. Must be called from a user gesture so the AudioContext can start. No-op while `info` is missing, after `destroy()`, or when already playing. In the `ended` state it seeks to 0 and restarts. The state becomes `playing` at once; until about 10 s (or the remaining stream) is buffered, a `stall` event with `reason: 'buffering'` is active and the clock is held. |
| `pause` | `(): void` | Pause when playing. Position stays at the current time. No-op otherwise. |
| `seek` | `(time: number): void` | Jump to `time` seconds on the effective timeline (clamped to `0 .. duration - 0.05`). Local operation: no new plan, no epoch change. Keeps `playing` state, otherwise stays paused/idle. Drops decoded media and fetches the needed segments from the CDN (reusing the client's segment cache). |
| `destroy` | `(): void` | Close the WebSocket, stop timers, close decoders and the audio output, destroy subtitles and the renderer. Further calls are no-ops. |
| `state` | `PlaybackState` | `'idle' \| 'playing' \| 'paused' \| 'ended'`. `'idle'` before the first `play()`. |
| `position` | `number` | Current position on the effective timeline, seconds. |
| `duration` | `number` | Effective timeline length in seconds (0 until `info` arrives); includes inserts, cuts keep their length. |
| `stalled` | `StallEvent \| null` | Copy of the active stall, or null while frames move normally. |
| `streamInfo` | `StreamInfo \| null` | Latest full stream state. |
| `backend` | `RenderBackend \| null` | `'webgpu'`, `'webgl2'`, or null before `connect()` / after `destroy()`. |
| `on` | `<E extends keyof YumeEventMap>(event, listener): () => void` | Subscribe; returns an unsubscribe function. Listener exceptions are caught and logged. |

Connection close after `connect()` emits an `error` event:
`Connection closed (<code>[: reason])`.

### Playback controls

| Member | Signature | Description |
|---|---|---|
| `setVolume` | `(value: number): void` | Audio volume, clamped to 0..1. |
| `setPlaybackRate` | `(rate: number): void` | Speed, clamped to 0.25..4; non-finite values are ignored. Pitch stays the same (WSOLA time stretch). Audio, video and position follow the rate. |
| `playbackRate` | `number` | Current rate. |
| `setVideoEnabled` | `(enabled: boolean): void` | `false`: stop video fetching/decoding, free decoded frames; audio keeps playing and the canvas keeps the last image. `true`: start video again from the current position; while playing, the clock waits for the video buffer. |
| `videoEnabled` | `boolean` | Video on/off state. |

### Quality and ABR

| Member | Signature | Description |
|---|---|---|
| `setQuality` | `(quality: number \| 'auto'): void` | Select a rendition index from `streamInfo.attributes.renditions`, or `'auto'`. Throws `No rendition <n> in this stream` for an unknown index. No-op before `info` / after `destroy()`. Switching is local: the video fetch restarts at the current position, audio keeps playing, the epoch does not change. |
| `quality` | `number \| 'auto'` | Current choice (`'auto'` or the manual index), not the decoded rendition. Default `'auto'`. |
| `activeRendition` | `number \| null` | Rendition of the video being decoded, or null before the first video config. |
| `qualitySwitching` | `boolean` | True while a rendition switch is requested or applied. |

`QualityEvent` (`quality` event): `{ rendition: number; bitrate: number;
auto: boolean }` — fired when the decoded rendition changes (manual, ABR,
or the first config).

`QualitySwitchEvent` (`qualitySwitch` event):

```ts
interface QualitySwitchEvent {
  rendition: number;
  from: number | null;  // previous rendition, null before the first config
  auto: boolean;        // true for ABR, false for a manual choice
  active: boolean;      // true only in `waiting`: the visible gap
  phase: 'pending' | 'applying' | 'waiting' | 'done' | 'cancelled';
  gapMs?: number;       // for `done`: last old frame to first new frame
}
```

- `pending`: switch requested. `applying`: the new video config arrived.
  `waiting`: old frames are used up, no new frame has been rendered for about
  100 ms (`active: true`, useful for a spinner). `done`: the first new frame
  is on screen. `cancelled`: the switch was cancelled (for example video
  turned off).
- **ABR (`'auto'`)**: starts on the highest rendition. Every 500 ms, using
  the buffered media lead ahead of the playhead:
  - lead < 1.2 s: step down one rendition (at most once every 1.2 s),
  - lead >= 3 s for 6 s: probe one step up,
  - after a step down, the 6 s hold doubles, up to 30 s.
  ABR is skipped while paused, while video is off, at a planned video mute,
  in the last 2 s of the stream, and in the first 2.5 s of a buffering hold.
- Client caches: up to 96 MB of fetched segments (byte-bounded LRU) and up
  to 64 playlists per client instance. Fetched media is buffered about 12 s
  ahead while playing and 1.5 s while paused/idle.

### Interrupts

| Member | Signature | Description |
|---|---|---|
| `applySchedule` | `(instructions: Instruction[], options?: { replace?: boolean }): void` | Send session-level instructions (mute, insert, cut) to the server. They change only this session. `replace: true` replaces the session's unstarted instructions; otherwise they are appended. No-op before `info` / after `destroy()`. |
| `cancelInstruction` | `(id: string): void` | Cancel one session instruction by its server-assigned ID. No-op before `info` / after `destroy()`. |

- Instruction IDs are assigned by the server (`session-1`, `session-2`,
  ...). Read them from `streamInfo.interrupts` or `interrupt` events.
- The server moves a late instruction (point behind the buffer frontier) to
  the frontier and keeps its length; the viewer sees it after buffered media
  runs out, with no seek back.
- `InterruptInfo` (`interrupt` event and `info.interrupts`):
  `{ id, scope: 'video' | 'session', instruction, status: 'scheduled' |
  'active' | 'done' | 'cancelled', outputTime?: number }`.
- `info` events: fired on connect and on every plan change, also for
  mid-stream `plan` messages. The client keeps its position, decoders and
  buffered media up to `info.attributes.startTime` (the buffer frontier),
  and applies the new runs after it.
- A started session insert stays in the plan when a later
  `applySchedule(..., { replace: true })` arrives; past mutes and cuts are
  dropped. Cancelling a started insert returns an `instruction_passed` error
  and the plan stays unchanged.

See the [protocol](#yume-streamprotocol) section for the instruction fields
and validation rules.

### Subtitles

| Member | Signature | Description |
|---|---|---|
| `setSubtitleTrack` | `(trackId: string \| null): Promise<void>` | Select a track (or `null` to turn subtitles off). Throws if not connected, destroyed, or the track does not exist. Fetches the track file from its URL on first use and resolves when the data is loaded. A fetch failure rejects the promise and emits `error`. ASS without `subtitles.octopus` emits `error`. |
| `subtitleTrack` | `string \| null` | Selected track ID, or null when off. Subtitles are off by default. |
| `subtitleTrackLoaded` | `boolean` | True when the selected track data is loaded. |
| `getSubtitleCues` | `(trackId?: string): Promise<SubtitleCue[]>` | Cues of a track on the effective (output) timeline, seconds. Uses the selected track when omitted; returns `[]` when subtitles are off and no ID is given. Loads the data on first use. Rejects when not connected/destroyed or the track does not exist. |
| `getActiveCues` | `(): SubtitleCue[]` | Cues active at the current position for the selected track. |

```ts
interface SubtitleCue {
  start: number;  // seconds on the requested timeline (inclusive)
  end: number;    // seconds (exclusive)
  text: string;   // plain text, lines separated by "\n"
  index: number;  // cue number in the source file, from 0
}

interface SubtitleTrackEvent { trackId: string | null; format: 'ass' | 'srt' | 'vtt' | null; loaded: boolean }
interface SubtitleCueEvent { trackId: string | null; cues: SubtitleCue[] }
```

Subtitle files use the main source's timeline. On the effective timeline,
inserts move and split cues: one cue that spans an inserted clip becomes two
cues with the same `index`.

`SubtitleStyle` (SRT/VTT built-in renderer; fractions of the video size):

| Field | Default | Meaning |
|---|---|---|
| `fontFamily` | `"Noto Sans", "DejaVu Sans", "Liberation Sans", "Segoe UI", Arial, sans-serif` | CSS font family list. |
| `fontSize` | `0.055` | Font size as a fraction of the video height. |
| `color` | `#ffffff` | Text fill color. |
| `outlineColor` | `rgba(0,0,0,0.92)` | Outline color. |
| `outlineWidth` | `0.12` | Outline width as a fraction of the font size. |
| `bottomMargin` | `0.06` | Distance from the bottom edge, fraction of the height. |
| `maxWidth` | `0.9` | Maximum text width, fraction of the width. |
| `lineHeight` | `1.25` | Line height as a multiple of the font size. |

`OctopusOptions` (ASS/SSA through SubtitlesOctopus):

| Field | Required | Meaning |
|---|---|---|
| `workerUrl` | yes | URL of `subtitles-octopus-worker.js` (WebAssembly worker). |
| `scriptUrl` | no | URL of `subtitles-octopus.js`; not needed when `window.SubtitlesOctopus` is already loaded. |
| `legacyWorkerUrl` | no | URL of `subtitles-octopus-worker-legacy.js` (asm.js fallback). |
| `fallbackFont` | no | URL of the fallback font for unknown ASS fonts. |
| `fonts` | no | URLs of extra font files. |
| `availableFonts` | no | Map of lower-case family name to font URL. |
| `targetFps` | no | Worker render frame rate; default 30. |

Use absolute URLs for the Octopus files: its worker resolves WebAssembly and
fonts relative to itself.

### Video filters and GPU effects

| Member | Signature | Description |
|---|---|---|
| `setFilter` | `(filter: VideoFilterId, options?: FilterOptions): void` | Set a built-in filter. Throws on an unknown name or a negative/non-finite strength. Applies to the video image before the subtitle overlay; redraws the current frame, also while paused. |
| `filter` | `VideoFilterId` | Active filter ID. |
| `setGpuEffect` | `(effect: GpuEffectDescriptor \| null): void` | Set or clear an external GPU effect chain (WebGPU only). Validates `name` (non-empty), `create` (function) and `outputSize` (finite, >= 1). `null` removes it. On WebGL2 the renderer logs a warning and skips the effect. |
| `effect` | `string \| null` | Active GPU effect name, or null. |

```ts
type VideoFilterId = 'none' | 'grayscale' | 'sepia' | 'invert' | 'blur' | 'saturation';
interface FilterOptions { strength?: number } // default 1.5 for saturation, 1 otherwise
```

For `saturation`: 0 = grayscale, 1 = unchanged, above 1 = stronger colors.
For `blur`: radius multiplier (the radius follows the frame height). Other
filters ignore `strength`.

```ts
interface GpuEffectDescriptor {
  name: string;
  outputSize?: { width: number; height: number }; // default: input size
  create(context: GpuEffectContext): GpuEffectPipeline;
}
interface GpuEffectContext {
  device: GPUDevice;
  inputTexture: GPUTexture; // rgba16float, current frame, inputSize pixels
  inputSize: { width: number; height: number };
  outputSize: { width: number; height: number };
}
interface GpuEffectPipeline {
  pass(encoder: GPUCommandEncoder): void; // record this frame's work
  getOutputTexture(): GPUTexture;         // result texture
  destroy?(): void;                       // free resources on replace
}
```

- The effect output texture size becomes the render output size: video
  canvas, subtitle overlay and screenshots follow it.
- Order: external GPU effect, then the built-in filter, then the subtitle
  overlay.
- Up to two effect frames may be in flight; a frame that arrives while the
  GPU is busy is dropped (the audio clock keeps running).
- On the WebGL2 fallback the effect is skipped and the video keeps its
  normal size.

### Screenshot

`screenshot(options?: ScreenshotOptions): Promise<Blob>`

| Option | Default | Meaning |
|---|---|---|
| `includeSubtitles` | `true` | Draw the selected subtitle overlay on top. `false` for the clean video. |
| `type` | `'image/png'` | `'image/png'` or `'image/jpeg'`. |
| `quality` | none | JPEG quality 0..1; ignored for PNG. |

Captures the current frame. The filter and any GPU effect are always
included. Throws when destroyed or when there is no video frame yet.

### Events

`on(event, listener)` returns an unsubscribe function.

| Event | Payload | Fired when |
|---|---|---|
| `info` | `StreamInfo` | On connect and after every plan change (new epoch), for both `info` and `plan` messages. |
| `state` | `PlaybackState` | State changed. |
| `quality` | `QualityEvent` | Decoded rendition changed. |
| `qualitySwitch` | `QualitySwitchEvent` | Switch started, reached the decoder, reached the screen or was cancelled. |
| `stall` | `StallEvent` | Picture stopped or started moving again. |
| `interrupt` | `InterruptInfo` | Interrupt added, scheduled or cancelled. |
| `subtitleTrack` | `SubtitleTrackEvent` | Selection or loaded state changed. |
| `cue` | `SubtitleCueEvent` | Active cue set changed. |
| `ended` | `undefined` | Playback reached the end. |
| `error` | `Error` | Connection, media, subtitle or renderer error. |

```ts
type StallReason = 'buffering' | 'quality-switch' | 'network' | 'decode' | 'unknown';
interface StallEvent {
  active: boolean;      // true = stall starts, false = playback runs again
  reason: StallReason;
  detail: string;       // human-readable cause with numbers
  position: number;     // seconds at start/end
  playbackRate: number;
  gapMs?: number;       // on the end event: time since the last rendered frame
}
```

A stall starts when the picture has not advanced for more than about 100 ms.
The active stall is also readable from `stream.stalled`.

### `YumeDiagnostics`

`getDiagnostics(): YumeDiagnostics` returns a snapshot of timing, buffers,
queues, network and renderer state. All times are microseconds unless the
name ends in `Ms`.

| Field | Type | Meaning |
|---|---|---|
| `nowMs` | `number` | `performance.now()` at the snapshot. |
| `state` | `PlaybackState` | Playback state. |
| `positionUs` | `number` | Position on the effective timeline. |
| `durationUs` | `number` | Effective timeline length. |
| `epoch` | `number` | Current plan epoch. |
| `quality` | `QualityChoice` | `'auto'` or the manual rendition index. |
| `activeRendition` | `number \| null` | Rendition being decoded. |
| `targetRendition` | `number \| null` | Requested rendition, or null. |
| `videoEnabled` | `boolean` | Video on/off. |
| `filter` | `VideoFilterId` | Active built-in filter. |
| `gpuEffect` | `string \| null` | GPU effect name, or null. |
| `gpuEffectActive` | `boolean` | True while the GPU effect runs (WebGPU). |
| `outputWidth`, `outputHeight` | `number` | Current render output size in pixels. |
| `gpuRenderMs` | `number \| null` | Smoothed GPU time per drawn frame, ms. |
| `gpuSkippedFrames` | `number` | Frames skipped because the GPU was still busy. |
| `gpuFrames` | `number` | Frames finished on the GPU (WebGPU only). |
| `rate` | `number` | Playback rate. |
| `videoConfigured`, `audioConfigured` | `boolean` | Decoder configured state. |
| `framesBuffered` | `number` | Decoded video frames waiting for the playhead. |
| `videoDecodeQueue`, `audioDecodeQueue` | `number` | WebCodecs `decodeQueueSize`. |
| `audioQueue` | `number` | Audio config/packet/end items waiting in the client queue. |
| `audioProcessing` | `boolean` | True while the audio queue is being processed. |
| `buffering` | `boolean` | True while a stall holds clock, audio and position. |
| `videoPacketsQueued` | `number` | Encoded video packets received but not decoded yet. |
| `renditionLeadUs` | `number \| null` | Video fetched ahead of the playhead for the current rendition. |
| `mediaEndLeadUs` | `{ video: number \| null; audio: number \| null }` | Media fetched ahead of the playhead per track. |
| `lastVideoPacketAgeMs` | `number \| null` | Time since the last video packet (ms). |
| `lastVideoKeyframeAgeMs` | `number \| null` | Time since the last video keyframe (ms). |
| `lastAudioPacketAgeMs` | `number \| null` | Time since the last audio packet (ms). |
| `lastAudioConfigAgeMs` | `number \| null` | Time since the last audio config (ms). |
| `lastVideoFrameAgeMs` | `number \| null` | Time since the last decoded video frame (ms). |
| `lastAudioDataAgeMs` | `number \| null` | Time since the last decoded audio data (ms). |
| `lastRenderAgeMs` | `number \| null` | Time since the last rendered frame (ms). |
| `videoDecodeMs` | `number \| null` | Smoothed video decode time: submit to output frame, ms. |
| `wsReadyState` | `number \| null` | WebSocket readyState, or null before connect / after close. |
| `wsBufferedAmount` | `number` | Bytes waiting in the browser send buffer. |
| `audio` | `AudioDiagnostics` | Audio output snapshot (below). |
| `visibility` | `DocumentVisibilityState` | `'visible'` or `'hidden'`. |
| `endedReceived` | `boolean` | Media end marker for the current epoch was received. |
| `subtitleTrack` | `string \| null` | Selected subtitle track. |
| `subtitleLoaded` | `boolean` | Selected subtitle data loaded. |
| `activeCues` | `number` | Cues active at the current position. |
| `lastError` | `string \| null` | Last `error` event message. |

`AudioDiagnostics`:

| Field | Type | Meaning |
|---|---|---|
| `contextState` | `AudioContextState \| null` | `'running'`, `'suspended'`, ... |
| `contextTime` | `number \| null` | `AudioContext.currentTime`. |
| `anchor` | `{ mediaUs: number; ctxTime: number; rate: number } \| null` | A/V sync anchor: media time, context time and rate. |
| `clockUs` | `number \| null` | Media clock time derived from the anchor. |
| `queuedChunks` | `number` | Decoded audio chunks waiting to be scheduled. |
| `scheduledChunks` | `number` | Audio chunks currently scheduled. |
| `stretchFedChunks` | `number` | Chunks fed to the time stretcher (rate != 1). |
| `decodedEndUs` | `number \| null` | End of the newest decoded chunk in the queue. |
| `endOfStream` | `boolean` | Audio decoder flushed at the end. |
| `channels`, `sampleRate` | `number` | Audio output format. |
| `stretcherActive` | `boolean` | WSOLA time stretch is active. |

### Other client types

Re-exported from the package: `RenderBackend`, `RendererStats`,
`GpuEffectContext`, `GpuEffectDescriptor`, `GpuEffectPipeline`, `Size`,
`FilterOptions`, `VideoFilterId`, `AudioDiagnostics`, `SubtitleTrackEvent`,
`SubtitleCueEvent`, `OctopusOptions`, `SubtitleCue`, `SubtitleStyle`,
`PlaybackState`, `QualityChoice`, `QualityEvent`, `QualitySwitchPhase`,
`QualitySwitchEvent`, `StallReason`, `StallEvent`, `YumeStreamOptions`,
`ScreenshotOptions`, `YumeDiagnostics`, `YumeEventMap`.

## @yume-stream/protocol

Shared types and JSON message shapes. `PROTOCOL_VERSION = 2`.

`StreamId`, `SourceId`, `SubtitleTrackId`, `SessionId` and `InterruptId` are
plain string aliases.

### Control messages

The WebSocket carries JSON text frames only. There are no binary media
packets; media comes from the CDN.

Client to server (`ClientMessage`):

| Type | Fields | Meaning |
|---|---|---|
| `hello` | `protocol: number`, `streamId: StreamId`, `token?: string`, `startTime?: number` | Open a stream session. `protocol` must be 2. `token` is currently ignored by the server. `startTime` in seconds on the effective timeline (default 0). |
| `schedule` | `schedule: { scope: 'session'; replace?: boolean; instructions: Instruction[] }` | Install, append or replace this session's interrupt instructions. |
| `cancelInstruction` | `id: InterruptId` | Remove one session instruction. |
| `progress` | `time: number`, `paused?: boolean`, `buffered?: number` | Playhead, pause state and end of fetched media on the effective timeline, seconds. The client sends it every 500 ms and after state changes. The server uses `max(buffered, time)` as the buffer frontier. |

Server to client (`ServerMessage`):

| Type | Fields | Meaning |
|---|---|---|
| `welcome` | `protocol: number`, `sessionId: SessionId` | Session accepted. |
| `info` | `info: StreamInfo` | Full stream state; sent on connect and on a full plan reset. |
| `plan` | `info: StreamInfo` | Mid-stream plan change; same decoders, queues and position, new epoch. `info.attributes.startTime` is the buffer frontier. |
| `interrupt` | `epoch: number`, `interrupt: InterruptInfo` | One interrupt was added, scheduled or cancelled. |
| `error` | `code: string`, `message: string` | Error report. |

`parseClientMessage(text: string): ClientMessage | null` and
`parseServerMessage(text: string): ServerMessage | null` parse a JSON frame
and return null on invalid JSON or a missing string `type`.

### Instructions

All times are seconds on the main source's timeline. `TrackKind` is
`'video' | 'audio'`.

```ts
interface MuteInstruction {
  type: 'mute';
  track: 'video' | 'audio';
  sourceId: SourceId; // must be the main source
  from: number;       // inclusive
  to: number;         // exclusive
}

interface InsertInstruction {
  type: 'insert';
  at: number;         // main timeline insertion point
  sourceId: SourceId; // registered source to insert
  in?: number;        // in-point in the inserted source, default 0
  out?: number;       // out-point, default end of source
}

interface CutInstruction {
  type: 'cut';
  track: 'video' | 'audio';
  sourceId: SourceId; // must be the main source
  at: number;
  duration: number;
  with: { sourceId: SourceId; in?: number };
}
```

Validation (`validateInstruction()` in the server):

- `mute`: `track` is `video` or `audio`; `sourceId` is the main source;
  finite `from`/`to`; `0 <= from < to`; `from` inside the main source and
  `to` not more than 0.05 s past its end.
- `insert`: known `sourceId` with video; finite `at` inside
  `0..mainDuration + 1e-6`; finite `in`/`out`; `0 <= in < out`; `in` inside
  the inserted source and `out` not more than 0.05 s past its end.
- `cut`: `track` is `video` or `audio`; `sourceId` is the main source;
  finite `at`/`duration`; `at >= 0`, `duration > 0`; the range ends inside
  the main source (+0.05 s); `with.sourceId` is a known source with video;
  `with.in >= 0`; `with.in + duration` inside that source (+0.05 s).
- An invalid instruction returns an error message string; the server sends
  `invalid_instruction` and does not change the plan.

Related types:

```ts
interface InterruptInfo {
  id: InterruptId;
  scope: 'video' | 'session';
  instruction: Instruction;
  status: 'scheduled' | 'active' | 'done' | 'cancelled';
  outputTime?: number; // where it starts on the effective timeline
}

interface VideoInterruptRule {
  id: InterruptId;
  scope: 'video';
  instruction: Instruction;
}

interface SessionSchedule {
  scope: 'session';
  replace?: boolean;
  instructions: Instruction[];
}
```

### Stream state

`StreamInfo` is the payload of `info`, `plan` and `getStreams()`:

```ts
interface StreamInfo {
  attributes: StreamAttributes;
  timeline: TimelinePiece[];
  interrupts: InterruptInfo[];
  mutes: MuteInterval[];
  videoRuns: TrackRun[];
  audioRuns: TrackRun[];
}

interface StreamAttributes {
  streamId: StreamId;
  epoch: number;             // increments on every plan change
  duration: number;          // effective timeline length (includes inserts)
  originalDuration: number;  // main source length
  startTime: number;         // where the epoch applies from, seconds
  video: { codec: string; width: number; height: number; frameRate: number };
  audio: { codec: string; sampleRate: number; channels: number } | null;
  renditions: Array<{
    index: number;
    width: number;
    height: number;
    bitrate: number; // bits per second, video + audio
    codec: string;   // WebCodecs H.264 string
  }>;
  subtitles: Array<{
    id: SubtitleTrackId;
    label: string;
    language: string;
    format: 'ass' | 'srt' | 'vtt';
    uri: string;
  }>;
  sources: SourceAttributes[];
}

interface SourceAttributes {
  id: SourceId;
  kind: 'hls';
  duration: number;
  label?: string;
  video?: { codec: string; width: number; height: number; frameRate: number };
  audio?: { codec: string; sampleRate: number; channels: number } | null;
  renditions: Array<{ index: number; uri: string }>; // one HLS variant per ladder step
  audioUri?: string | null;                           // shared audio playlist URL
}

interface TimelinePiece {
  index: number;
  sourceId: SourceId;
  start: number; // output timeline, inclusive
  end: number;   // output timeline, exclusive
  in: number;    // start inside the source's media time
  kind: 'main' | 'insert';
}

interface TrackRun {
  track: 'video' | 'audio';
  sourceId: SourceId;
  outputStart: number;
  outputEnd: number;
  sourceIn: number; // source media time playing at outputStart
}

interface MuteInterval {
  track: 'video' | 'audio';
  start: number; // output timeline, inclusive
  end: number;   // output timeline, exclusive
}
```

- `attributes.sources` lists the main source first, then every source the
  plan uses (insert/cut sources). Rendition `index` values of a source match
  the stream ladder indices; `sources[i].renditions[j].uri` is that source's
  video playlist URL for ladder index `j`.
- `videoRuns` and `audioRuns` tell the client, in output order, which source
  plays in which output range and from which source in-point. `mutes` gives
  the ranges with no media on a track.
- `interrupts` status is computed relative to the session position:
  `scheduled` before `outputStart`, `active` inside the range, `done` at or
  after `outputEnd`.

Also exported: `Instruction`, `TrackKind`, `MuteInstruction`,
`InsertInstruction`, `CutInstruction`, `InterruptStatus`, `TrackRun`,
`TimelinePiece`, `MuteInterval`, `InterruptInfo`, `SessionSchedule`,
`VideoInterruptRule`, `SubtitleTrackAttributes`, `SubtitleFormat`,
`VideoTrackAttributes`, `AudioTrackAttributes`, `RenditionAttributes`,
`SourceRenditionAttributes`, `SourceAttributes`, `StreamAttributes`,
`StreamInfo`, `HelloMessage`, `ScheduleMessage`,
`CancelInstructionMessage`, `ProgressMessage`, `WelcomeMessage`,
`InfoMessage`, `PlanMessage`, `InterruptMessage`, `ErrorMessage`,
`ClientMessage`, `ServerMessage`, `parseClientMessage`,
`parseServerMessage`, `PROTOCOL_VERSION`.
