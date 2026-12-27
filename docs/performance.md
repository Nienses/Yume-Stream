# Test and performance report

**Version:** `main` at commit `04f96b6` (27 December 2026, client-side HLS
media and the video pre-roll fix below). Protocol version 2.

**Test date:** 27 December 2026.

For a short summary, see the Performance section in the
[README](../README.md).

This report replaces the earlier one measured on the old design, where the
Node server encoded media with ffmpeg and sent it over the media WebSocket.
In the current design the server only sends small JSON control messages.
Clients fetch HLS playlists and fMP4 segments from a CDN, demux them, and
decode H.264 and AAC with WebCodecs. The old numbers do not describe this
code anymore.

## Environment

| Item | Value |
|---|---|
| CPU | 12th Gen Intel(R) Core(TM) i5-12500H (12 cores, 16 threads) |
| Memory | 15.2 GB |
| OS | Arch Linux, kernel 7.3.11 |
| Node.js | v26.15.1 |
| ffmpeg | n9.1 (libx264 + native AAC), used by the packager and test fixtures |
| Browser | Headless Chrome 158.0.8127.88, WebGL2 renderer (SwiftShader software), no hardware GPU assumed |
| Source | `media/test4.mp4`: 39.775 s, 1024x576 @ 30 fps, H.264; AAC 48 kHz stereo |
| Interrupt source | `media/clip.mp4`: 6 s, 1024x576 @ 30 fps, H.264; AAC 48 kHz mono |
| Ladder | 180p @ 378 kbps, 240p @ 578 kbps, 360p @ 1028 kbps, 1080p @ 6128 kbps (target total bitrate) |
| Stream | HLS VOD, 2 s segments (IDR every segment), one shared AAC-LC audio playlist, 12 s play lead, 1.5 s paused lead, 10 s buffer gate |

The browser is headless and draws with software WebGL2 (SwiftShader), not a
real GPU; video decoding is also on the CPU. Chrome CPU and memory numbers
are therefore much higher than on a normal browser. All numbers are on
localhost with no network delay or packet loss. The test CDN is the example
page server's `/cdn/` path on the same origin, so "server CPU" for the
browser test includes the test CDN file sending (a real CDN would take that
load).

All tests ran on the same machine, one task at a time. CPU percentages are
relative to one CPU thread (100% = one core) and include child processes
(renderer and decoder processes for Chrome). The benchmark scripts were
local scratch files in `media/` (gitignored): `perf-hls-controller.mjs` and
`perf-hls-controller-server.mjs` (controller timings, synthetic WebSocket
client), `perf-hls-package.mjs` (package build and file sizes),
`perf-hls-bench.mjs` (browser playback through CDP). The feature check
scripts are in `scripts/checks/` and run with `npm test`.

## Working feature checks

`CHROME_BIN=google-chrome-stable npm test` on 27 December 2026: all checks
passed.

| Check | Scope | Result |
|---|---|---|
| `npm run typecheck` | All packages (strict TypeScript) | Pass |
| `npm run build` | protocol, packager, server, client, test page bundle | Pass |
| `check-stretch.mjs` | Audio WSOLA time stretch 0.5x - 4x, pitch 440 Hz stays 440 Hz, stereo, streaming, silence | All pass |
| `check-packager.mjs` | HLS VOD package: playlists, init and media segments parsed by the client's HLS and fMP4 parsers; CLI help, version, JSON, overwrite guard, stale cleanup | All pass |
| `check-server.mjs` | Controller: hello, info, plan, interrupt, validation | All pass |
| `check-flow.mjs` | Buffer frontier: late instructions move to the reported buffered end, plan startTime | All pass |
| `check-step3.mjs` | Ladder from source metadata, manual rendition, local seek, epoch rules | All pass |
| `check-step4.mjs` | Plan engine: late insert, cut, mute, future mute, cancel, video rule add/remove, invalid instruction | All pass |
| `check-step5-parse.mjs` | Subtitle parsers (SRT, WebVTT, ASS) and timeline mapping | All pass |
| `check-step5-server.mjs` | Server subtitle tracks: validation, listing, delivery, errors | All pass |
| `cdp-functional.mjs` | Browser: connect, 10 s buffer gate, 1x playback, pause/resume, quality manual/auto, rate 2x, video off/on, seek, volume, hidden tab, end and restart | 33 pass, 0 fail |
| `cdp-step4.mjs` | Browser: late video mute holds and resumes the picture, late insert updates duration, clear, no stall or error | All pass |
| `repro-clear.mjs` | Regression: clear after a sent mute does not stall | Pass |
| `cdp-step5.mjs` | Browser: subtitle tracks, SRT/VTT/ASS rendering, cue API, insert mapping, overlay composition | 47 pass, 0 fail |
| `cdp-step6.mjs` | Browser: video filters, subtitle order, paused redraw, screenshots | 36 pass, 0 fail |
| `perf-hls-bench.mjs` | This report; browser assertions (start, seeks, switches, interrupts, no unwanted stalls) | 0 failures, 0 client errors |

## Bug found and fixed

The benchmark found a decode error on video runs that start inside a GOP:

1. A late video mute is applied at the buffer frontier (for example
   16.00 - 18.00 s) or in the middle of the media after a seek. The server
   splits `videoRuns` around the muted range, so the video run after the mute
   starts at 18.00 s, not on a 2 s keyframe boundary.
2. The video pump skipped all frames before the run start. The keyframe at
   the segment start (16.0 s) was dropped, and the first sample sent to the
   video decoder was a delta frame at 18.00 s.
3. After the decoder config flush the decoder needs a keyframe, so
   `VideoDecoder.decode` threw `A key frame is required after configure() or
   flush()` for every frame until the next keyframe (15 errors, about 0.5 s).
   The picture waited for the next keyframe.

Reproduction: play, seek to 3 s, immediately send a video mute from 3.5 to
5.5 s. The benchmark reached this case during late interrupts.

Fix (client, `runVideoPump` in `packages/client/src/index.ts`, commit
`04f96b6`): frames before the run start from the segment's keyframe are now
queued as negative-timestamp decode-only pre-roll, as already done for seek
and quality switches. This keeps the decoder reference chain when a run
starts inside a GOP. After the fix the reproduction has no errors, the full
`npm test` passes and the benchmark run has 0 client errors.

## HLS package

Measured with `perf-hls-package.mjs` on the example test settings: ladder
above, `preset: ultrafast`, audio 128 kbps. The example test server uses the
same settings (`tmp/example-cdn/`).

| Source | Packaging wall time | Total size | Files |
|---|---:|---:|---:|
| `media/test4.mp4` (39.775 s) | 4.06 s | 38.59 MB | 112 |
| `media/clip.mp4` (6 s) | 0.98 s | 6.55 MB | 28 |

`media/test4.mp4` package breakdown:

| Rendition | Size | Target total (video + audio) | Actual video | Segments | Avg segment | Video total |
|---|---|---:|---:|---:|---:|---:|
| 180p | 320x180 | 378 kbps | 256 kbps | 20 | 63.5 KB | 1.27 MB |
| 240p | 428x240 | 578 kbps | 459 kbps | 20 | 114.2 KB | 2.28 MB |
| 360p | 640x360 | 1028 kbps | 913 kbps | 20 | 226.9 KB | 4.54 MB |
| 1080p | 1920x1080 | 6128 kbps | 6003 kbps | 20 | 1492.3 KB | 29.85 MB |
| Audio (AAC-LC 48 kHz stereo) | - | 128 kbps | 130 kbps | 20 | 32.3 KB | 0.65 MB |

- Video is H.264 High with one IDR keyframe per 2 s segment; the last
  segment is 1.767 s. All variants share the audio playlist.
- Actual video + audio bitrate stays within about 2% of the target (for
  example 180p: 256 + 130 = 386 kbps against 378; 1080p: 6003 + 130 = 6133
  against 6128).
- The 1080p rendition is upscaled from the 1024x576 source.

## Controller and control traffic

The controller has no media work. These numbers come from
`perf-hls-controller-server.mjs` (metadata-only sources, no media files)
with a synthetic WebSocket client in Node.

### Connect

15 fresh sessions, warm server:

| Metric | Median | p95 | Min - max |
|---|---:|---:|---:|
| `hello` to `welcome` | 1.49 ms | 2.76 ms | - |
| `hello` to `info` (full stream info) | 1.59 ms | 2.89 ms | 1.00 - 2.89 ms |

The server sends 1,864 bytes of JSON on connect (`welcome` + `info` for
this test stream, with 4 renditions and 3 subtitle tracks).

### Sessions (1080p ladder, 3 s window, 2 progress messages/s per session)

| Sessions | CPU time (3 s) | CPU (% of one core) | Peak RSS | Control bytes per session (3 s) |
|---|---:|---:|---:|---:|
| 1 | 0.00 s | < 1% | 66.9 MB | 537 B client->server, 1864 B server->client |
| 4 | 0.00 s | < 1% | 67.1 MB | 554 B client->server, 1864 B server->client |

- 4 sessions stayed below the 10 ms `/proc` tick resolution and added
  0.2 MB RSS over 1 session. (There is no per-viewer media buffer or encoder
  in the server anymore.)
- A viewer sends about 180 bytes/s (about 11 KB/min) of `progress` JSON
  during steady playback. The server sends nothing during steady playback;
  it sends `plan`/`interrupt` messages only when the plan changes.

### Late interrupt handling (server side)

Fresh session, `progress` at 12 s buffered, late instruction sent at 1 s.
The server moves it to the frontier (12 s) and sends `interrupt` then
`plan`. 7 runs per row:

| Instruction | `interrupt` (median) | `plan` (median) | `plan` min - max | Start on output |
|---|---:|---:|---:|---:|
| Mute video 2 s | 0.59 ms | 0.62 ms | 0.61 - 1.26 ms | 12.00 s |
| Insert 2 s clip | 0.52 ms | 0.60 ms | 0.50 - 0.88 ms | 12.00 s |
| Cut video 2 s | 0.49 ms | 0.53 ms | 0.46 - 0.70 ms | 12.00 s |

All three finish in under 1.3 ms, with no media encoding or fetching on the
server. The epoch goes from 1 to 2.

## Browser playback

Headless Chrome 158, WebGL2 renderer with SwiftShader (software), canvas
1280x1000 window, 16 logical cores. Page: `https://localhost:9181/`
(example test server with `--https`; test CDN on the same origin `/cdn/`).
No client errors were logged in the whole run.

### Cold start per rendition

Fresh page per rendition; quality fixed, then Play clicked. "Up to first
frame" is from the Play click to the playing state and the first rendered
frame (the 10 s buffer gate is reached on localhost). CDN bytes are the
resource-timing entries from the Play click to that frame (includes paused
prefetch in flight):

| Rendition | Page load to `info` | Play to playing and first frame | CDN requests | CDN data |
|---|---:|---:|---:|---:|
| 180p | 111.9 ms | 62.1 ms | 10 | 0.50 MB |
| 240p | 100.4 ms | 32.5 ms | 10 | 0.76 MB |
| 360p | 89.5 ms | 33.4 ms | 10 | 1.34 MB |
| 1080p | 96.6 ms | 84.1 ms | 10 | 7.89 MB |

With `auto` quality (new page, 1080p chosen): page load to `info` 112.0 ms,
Play click to playing and first frame 169.9 ms, 16 CDN requests and 9.21 MB
from page load to first frame (includes the paused connect prefetch).

### Steady 1080p playback (24 s)

| Metric | Value |
|---|---:|
| Position advance / wall time | 0.996x (23.97 s over 24.06 s) |
| Rendered frames | 565 (24.6 fps) |
| Median / p95 / max frame gap | 40.1 / 45.6 / 57.8 ms |
| Frame gaps over 150 ms | 0 |
| Video buffer lead min / avg / max | 11.97 / 12.91 / 13.84 s |
| Audio buffer lead min / avg | 11.99 / 12.91 s |
| Samples with video lead under 1 s / 2 s | 0 / 0 |
| Max video / audio decode queue | 16 / 97 packets |
| Max decoded frames buffered | 58 |
| Audio context running samples | 121 / 121 |
| Active stalls / errors | 0 / 0 |
| Active rendition | 3 (1080p) for the whole 24 s |
| CDN fetched during the 24 s | 24 segments (12 video + 12 audio), 18.49 MB, 6.1 Mbps average, 3.7 ms average request |
| Server process CPU during the 24 s (control + page + test CDN) | 0.11 s = 0.5% of one core |
| Chrome CPU during the 24 s | 93.81 s = 389.8% (3.9 cores, software rendering) |
| Server peak RSS (whole 54.5 s run) | 91.6 MB (average 89.0 MB, 1 process) |
| Chrome peak RSS (whole 54.5 s run) | 2993.3 MB (average 2693.9 MB, 16 processes) |

Notes:
- Rendered frames were counted with a requestAnimationFrame observer in the
  page, not limited by the 200 ms diagnostics sampler.
- 24.6 fps on a 30 fps source is software WebGL2 rendering at 1080p.
  No stall was reported and the audio clock kept the position correct
  (0.996x).
- During the 24 s the client fetched exactly one 2 s segment pair per 2 s of
  playback (6.1 Mbps average against the 6.13 Mbps target).
- Chrome CPU and memory are high because SwiftShader renders on the CPU and
  the browser runs without a GPU. The test server's 0.5% CPU still includes
  sending the 18.5 MB of media files over localhost.

### Seek latency (local, same epoch)

From `seek(time)` to the first frame at the target, measured after the
steady phase (the client already cached most 1080p segments):

| Target | Epoch before -> after | Playing again | First frame at target | CDN requests / data |
|---|---:|---:|---:|---:|
| 5 s | 1 -> 1 | 0.3 ms | 108.7 ms | 0 / 0 MB (cache) |
| 20 s | 1 -> 1 | 0.2 ms | 68.4 ms | 0 / 0 MB (cache) |
| 10 s | 1 -> 1 | 0.3 ms | 65.9 ms | 0 / 0 MB (cache) |
| 38 s (outside cache) | 1 -> 1 | 0.4 ms | 76.1 ms | 2 / 1.39 MB |

A seek is a local client operation: it does not change the epoch and does
not ask the server. Inside the cached range it needs no CDN fetch. The cold
seek to 38 s fetched one video and one audio segment on localhost in 76 ms.

### Manual quality switch (local, same epoch)

| Switch | Reaches new rendition | Frame gap | CDN requests / data | Frames after (fps) | Median frame gap after |
|---|---:|---:|---:|---:|---:|
| 1080p -> 180p | 148.4 ms | 62 ms | 9 / 0.445 MB | 29.9 | 33.3 ms |
| 180p -> 1080p | 204.5 ms | 89 ms | 0 / 0 MB (1080p cached) | 24.3 | 40.7 ms |

- The epoch stayed 1 in both switches and no error occurred.
- The player reported one `quality-switch` hold per switch (ended with gap
  values 41 ms and 33 ms in the stall events). The switch back to 1080p
  used segments already in the client cache.
- `setQuality('auto')` returned the player to `auto`.

### Playback rate 2x and back

| Phase | Position ratio | Rendered frames | Rendered fps | Median / max frame gap |
|---|---:|---:|---:|---:|
| 2x for 3 s | 1.978x | 70 | 22.5 | 41.7 / 62.7 ms |
| 1x for 1.5 s | 1.000x | - | - | - |

At 2x the position follows real time at twice the speed. The picture is
updated from the audio clock; 22.5 drawn frames/s on a 30 fps source played
at 2x means the software renderer skips frames and the audio clock keeps
the position accurate.

### Hidden tab

| Metric | Value |
|---|---:|
| Page hidden | yes |
| Wall time | 4.01 s |
| Position advance | 4.00 s (0.997x) |
| Audio context running samples | 20 / 20 |
| Rendered frames while hidden | 0 (the browser pauses requestAnimationFrame in hidden tabs) |
| State after returning to the tab | playing |

Position and audio continued at 1x while hidden. The page draws no frames
while the browser tab is hidden and resumes when shown again.

### Late interrupts (browser, sent while the client has a 12 s lead)

After a local seek to 3 s (and 0.4 s of playback), measured in the page from
the `applySchedule` call to the `plan`/`info` event and to the `interrupt`
event. Each operation was followed by 4 s of playback and then a clear
(`applySchedule([], { replace: true })`).

| Operation | Plan message | Interrupt event | Clear plan | Output start | Position over the phase | CDN requests / data | Stalls / errors |
|---|---:|---:|---:|---:|---:|---:|---:|
| Mute video 2 s | 87.7 ms | 42.9 ms | 83.4 ms | 16.00 s | 3.29 -> 7.59 s | 0 / 0 MB (cache) | 0 / 0 |
| Insert 2 s clip | 89.8 ms | 40.6 ms | 2.5 ms | 20.01 s | 8.03 -> 12.27 s | 6 / 1.75 MB | 0 / 0 |
| Cut video 2 s | 83.4 ms | 41.8 ms | 6.5 ms | 24.02 s | 12.54 -> 16.75 s | 0 / 0 MB (clip cached) | 0 / 0 |

- No active stall and no error occurred in any interrupt phase; the
  position kept moving at 1x.
- The interrupt event arrived before the plan message (41 - 43 ms). The
  browser plan latency of 83 - 90 ms is much larger than the controller's
  0.5 - 0.6 ms (see above): it is mostly main-thread scheduling in the
  headless software-rendering page, where frame gaps are about 40 ms. On a
  real GPU/browser it can be smaller.
- The client segment cache from earlier playback in the same page covered
  the main video segments, so only the insert clip needed CDN requests.
  A fresh client would fetch the main segments too.
- The server moves late instructions to the buffered frontier (16.0, 20.0,
  24.0 s), so the instructions start after the already buffered media with
  no seek back; the epoch increments and the client applies the new plan
  from its buffer frontier.

## Stalls over the whole browser run

The only stall events in the 54.5 s run were expected `buffering` holds:
initial start (0 s), seeks (5 s, 20 s, 10 s, 38 s, the return to 10 s, and
the seek to 3 s before interrupts), plus two `quality-switch` holds from the
manual quality test. There were no `decode` or `network` stalls and 0
client errors.

## Limits of this report

- One machine, localhost, no real network delay or packet loss, one source
  file, one browser. Results over the internet or on a phone can differ;
  cold start, seek and quality switches depend on CDN latency and
  bandwidth.
- Browser numbers use software WebGL2 (SwiftShader) and CPU video decoding,
  no GPU and no hardware video decoder. Chrome CPU and memory figures are
  much higher than on real hardware, and rendering fps is limited by
  software drawing.
- The test CDN runs in the same Node process as the example page and
  controller server. "Server CPU" in the browser test includes sending the
  media files from localhost; a real CDN takes that load.
- The browser benchmark uses one page for seek, quality and interrupt
  phases. The client segment cache keeps earlier segments, so some phases
  show 0 CDN requests; those are cache hits, not missing fetches.
- Controller numbers use a synthetic Node WebSocket client, not the
  browser client. The browser plan latency includes page main-thread delay.
- The 1080p step is upscaled from a 1024x576 source, so encode time and
  bitrate are not the same as for a native 1080p source.
- Only HLS VOD is supported and tested; live playlists and encrypted HLS are
  out of scope for now.
