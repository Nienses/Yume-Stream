# Test and performance report

**Version:** `main` at commit `1f62ee1` (23 December 2026, Step 4: interrupt
engine), plus one client fix found during this test run (buffered mute
ranges after a plan change, see [Bug found and fixed](#bug-found-and-fixed)).
Protocol version 1.

**Test date:** 23 December 2026.

For a short summary, see the Performance section in the
[README](../README.md).

## Environment

| Item | Value |
|---|---|
| CPU | 12th Gen Intel(R) Core(TM) i5-12500H (12 cores, 16 threads) |
| Memory | 15.2 GB |
| OS | Arch Linux, kernel 7.3.9 |
| Node.js | v26.15.1 |
| ffmpeg | n9.1 (libx264 + libopus) |
| Browser | Headless Chrome 158.0.8127.88, WebGL2 renderer (SwiftShader, software, no GPU) |
| Source | `media/test4.mp4`: 39.775 s, 1024x576 @ 30 fps, H.264; audio Opus 48 kHz stereo |
| Interrupt source | `media/clip.mp4`: 6 s, 1024x576 @ 30 fps |
| Ladder | 180p @ 378 kbps, 240p @ 578 kbps, 360p @ 1028 kbps, 1080p @ 6128 kbps |
| Stream | GOP 2 s, audio 128 kbps target, 12 s playback send lead, 10 s client buffer gate |

The browser is headless and uses software WebGL2 (SwiftShader), not a real
GPU or a hardware video decoder. Chrome CPU and memory numbers are therefore
much higher than on a normal browser. Server numbers are on localhost with no
network delay.

All tests ran on the same machine, one task at a time. CPU percentages are
relative to one CPU thread (100% = one core) and include child processes
(ffmpeg for the server, renderer and decoder processes for Chrome). Server
numbers came from a child server process created with the same library and
stream setup; browser numbers came from the example HTTPS test server
(`examples/test-server/server.mjs --https`) on localhost. The feature check
scripts are in `scripts/checks/` and run with `npm test` (browser checks
need Chrome). The benchmark scripts (`perf-server.mjs`, `perf-bench.mjs`)
were local scratch scripts in `media/` (gitignored).

## Working feature checks

| Check | Scope | Result |
|---|---|---|
| `npm run typecheck` | All packages (strict TypeScript) | Pass |
| `npm run build` | protocol, server, client, test page bundle | Pass |
| `check-stretch.mjs` | Audio WSOLA time stretch 0.5x - 4x, pitch 440 Hz stays 440 Hz, stereo, streaming, silence | All pass |
| `check-server.mjs` | Server hello, info, seek, end, packet counts and codec configs | Pass |
| `check-flow.mjs` | Paused lead 1.5 s, playing lead and end message | Pass |
| `check-step3.mjs` | Ladder, manual rendition switch, shared cache, epoch 2 after seek | All pass |
| `check-step4.mjs` | Plan engine: late insert, cut, mute, future mute, cancel, video rule add/remove, invalid instruction | All pass |
| `cdp-step4.mjs` | Browser: late video mute holds and resumes the picture, late insert updates duration, clear, no stall or error | 18 pass |
| `check-step5-parse.mjs` | Subtitle parsers (SRT, WebVTT, ASS) and timeline mapping | All pass |
| `check-step5-server.mjs` | Server subtitle tracks: validation, listing, delivery, errors | All pass |
| `cdp-step5.mjs` | Browser: subtitle tracks, SRT/VTT/ASS rendering, cue API, insert mapping, overlay composition | All pass |
| `cdp-step6.mjs` | Browser: video filters (grayscale, sepia, invert, blur), subtitle order, paused redraw, screenshots with/without subtitles | All pass |
| `cdp-functional.mjs` | Browser: connect, 10 s buffer gate, 1x playback, pause/resume, quality manual/auto, rate 2x, video off/on, seek, volume, hidden tab, end and restart | 33 pass |
| `repro-clear.mjs` | Regression: clear after a sent mute does not stall | Pass (after fix) |
| `perf-bench.mjs` | This report; browser assertions | No failures (0 errors, 0 unwanted stalls) |

Check scripts are in `scripts/checks/` (see
[CONTRIBUTING](../CONTRIBUTING.md#checks) for how to run them).

The physical Android phone check for late interrupts was done separately by
the maintainer and was reported working; it is not part of this run.

## Bug found and fixed

The interrupt benchmark found a freeze that the earlier checks did not cover:

1. A late video mute is applied at the send frontier (for example output
   12.97 - 14.97 s) and the server sends media through that range to the
   client buffer. The buffered media has no video frames in the muted range.
2. Before the playhead reaches the mute, the session schedule changes
   (`applySchedule([], { replace: true })` or a new `replace: true` plan).
   The server drops past mutes from the new plan, so the new `info.mutes`
   is empty.
3. The client still has the old media with the gap in its buffer, but no
   longer knows that the gap is a planned mute. At 13.12 s it sees the next
   frame at 14.97 s and stops with `decode` stall:
   `next frame at 14.97s is not ready (position 13.12s, buffered 5)`.
   It never recovers (decode queue 0, position stuck).

Fix (client, `onPlan` in `packages/client/src/index.ts`): when a `plan`
message changes the epoch, keep mute ranges from the old plan that cover
media already received, clamp their end to the received media end for that
track, drop ranges behind the playhead, and merge them with the new mutes.
`repro-clear.mjs` now passes: the muted range is kept, the picture holds
the last frame, frames resume after the mute, and no stall occurs. All
checks above were rerun after the fix.

## Server and protocol numbers

### Cold start and buffer fill per rendition

Each measurement is a new raw WebSocket session on a fresh stream with one
rendition. The client sends `hello` (paused at 0, server sends 1.5 s paused
lead), then requests play. Times are from the request to the event.

| Rendition | First video packet (ms after hello) | Play to 10 s buffered (ms) | Play to 12 s buffered (ms) | Video (kbps) | Audio (kbps) | Total wire (kbps) | Avg video packet (bytes) | Header overhead |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 180p @ 378k | 98.5 | 416.0 | 516.5 | 233 | 125 | 378 | 970 | 5.48% |
| 240p @ 578k | 115.8 | 457.6 | 579.3 | 407 | 125 | 552 | 1694 | 3.76% |
| 360p @ 1028k | 134.9 | 499.3 | 620.9 | 804 | 125 | 950 | 3352 | 2.18% |
| 1080p @ 6128k | 406.9 | 1304.8 | 1643.8 | 4919 | 125 | 5065 | 20496 | 0.41% |

- `info` latency after hello: 0.8 - 1.4 ms.
- The 10 s figure includes the 1.5 s paused lead. Filling the remaining
  8.5 s takes 0.42 s at 180p and 1.30 s at 1080p.
- Video is steady at 30 packets/s (6 keyframes per 12 s), audio at
  50.4 packets/s (20 ms Opus packets, 309 bytes each).
- Actual total bitrate matches the configured target within 0 - 4.5%
  (the 12 s window is short; 180p is exact at 378 kbps).
- Header overhead is the 32-byte packet header as a share of wire bytes;
  it is largest at low video bitrates (5.5% at 180p) and smallest at 1080p
  (0.4%).
- The 12 s window had 360 video and 605 audio packets in every rendition.

### Session sharing (1080p default, fresh stream each)

Both runs start with all sessions at 0 and request play at the same time.
CPU and memory are the server process tree (Node + ffmpeg) until all
sessions have 12 s buffered.

| Sessions | Wall to fill 12 s (ms) | First video packet per session (ms) | Server CPU time (s) | Server CPU (% of one core) | Peak RSS (MB) |
|---|---:|---:|---:|---:|---:|
| 1 | 1687.5 | 465.5 | 1.17 | 62.9 | 294.2 |
| 4 | 1781.9 | 426.8 - 428.1 | 1.19 | 61.0 | 316.9 |

- 4 viewers share one encode: +1.7% CPU time (1.19 s vs 1.17 s), +5.6%
  wall fill time (1.78 s vs 1.69 s), +22.7 MB RSS (7.7%).
- Each of the 4 sessions got its first video packet within 426.8 - 428.1 ms
  and reached 12 s at the same wall time (1781.9 ms).

### Interrupt handling (server side)

Session with a 12 s lead; the playhead is sent near the frontier and the
late instruction is sent in the same handler tick. Plan message latency is
from sending `schedule` to receiving the `plan` message. "First new packet"
is the first packet of the new epoch at the frontier. "Main return" is the
first new-epoch packet after the 2 s interrupt range.

| Instruction | Plan message (ms) | First new-epoch packet (ms) | Main return (ms) | Output start (s) |
|---|---:|---:|---:|---:|
| Insert 2 s from cold source | 2.6 | 392.7 | 395.4 | 12.0 |
| Cut 2 s from cold source | 1.7 | 399.6 | 771.6 | 12.0 |
| Mute video 2 s | 0.8 | 0.85 | 0.85 | 12.0 |

- Plan change itself is under 3 ms. The wait to the first new-epoch packet
  for insert and cut is the on-demand encode of the clip source (about
  0.39 - 0.40 s on a cold cache). A mute needs no encode (0.85 ms).
- For insert, the clip segment and the main return were ready together
  (392.7 ms and 395.4 ms) because the return had been encoded while the clip
  was being produced.
- Cut main return took 771.6 ms on a fresh stream (main media after the cut
  range is encoded on demand).

## Browser playback numbers

Headless Chrome 158, WebGL2 renderer with SwiftShader (software), canvas
1280x720, 16 logical cores. Page: `https://localhost:9081/` (example test
server with `--https`). No errors were logged in the whole run.

### Startup and steady 1080p playback (24 s)

| Metric | Value |
|---|---:|
| Page load to first `info` (connected) | 132.2 ms |
| Play click to playing (10 s buffer gate) | 1675.2 ms |
| Play click to first rendered frame | 1675.2 ms |
| Position advance / wall time | 0.986x (23.71 s over 24.04 s) |
| Rendered frames | 598 (26.1 fps) |
| Median / p95 / max frame gap | 37.2 / 49.0 / 59.7 ms |
| Frame gaps over 150 ms | 0 |
| Video buffer lead min / avg / max | 9.69 / 11.55 / 11.88 s |
| Audio buffer lead min / avg | 11.19 / 11.60 s |
| Samples with video lead under 1 s / 2 s | 0 / 0 |
| Max video / audio decode queue | 16 / 101 packets |
| Max decoded frames buffered | 58 |
| Audio context running samples | 120 / 120 |
| Active stalls / errors | 0 / 0 |
| Active rendition | 3 (1080p) for the whole 24 s |
| Server CPU during the 24 s | 0.71 s = 3.0% of one core |
| Chrome CPU during the 24 s | 83.06 s = 345.4% (3.45 cores, software rendering) |
| Server peak RSS (whole 55.5 s run) | 314.1 MB (average 162.1 MB) |
| Chrome peak RSS (whole 55.5 s run) | 2838.7 MB (average 2523.8 MB, 16 processes, software rendering) |

Notes:
- Rendered frames were counted with a requestAnimationFrame observer in the
  page, so the figure is not limited by the 200 ms diagnostics sampler.
- The 26.1 fps on a 30 fps source is software WebGL2 rendering at 1080p. No
  stall was reported; the audio clock kept the position correct (0.986x).
- The first-frame time equals the buffer gate time because playback waits
  for the 10 s gate before drawing the first frame.
- Chrome memory is high because of SwiftShader software surfaces and
  buffers. A browser with a real GPU and hardware H.264 decode uses less
  CPU and memory.

### Seek latency

From calling `seek(time)` to the new `info`/epoch, to playing again, and to
the first frame at the new position:

| Target | Epoch bump (ms) | Playing again (ms) | First frame at target (ms) |
|---|---:|---:|---:|
| 5 s | 10.4 | 366.2 | 366.2 |
| 20 s | 51.0 | 120.9 | 120.9 |
| 10 s | 43.6 | 110.3 | 110.3 |

A seek waits for the 10 s buffer gate at the new position. Warm cache seeks
(20 s, 10 s) show a frame in 0.11 - 0.12 s; the cold 5 s seek took 0.37 s.

### Manual quality switch

| Switch | Reaches new rendition (ms) | Gap last old frame to first new frame (`gapMs`) | Frames after switch (fps) | Median frame gap after switch (ms) |
|---|---:|---:|---:|---:|
| 1080p -> 180p | 163.8 | 193 | 27.8 | 33.5 |
| 180p -> 1080p | 268.0 | 237 | 26.6 | 37.3 |

- Both switches completed with no error; audio did not stop and the epoch
  did not change.
- The player reported a `quality-switch` stall during each switch (first:
  `active` for 393 ms, second: 1 ms). In the 2.2 s after switching to 180p
  one frame gap of 686.6 ms was measured (max gap); the median gap stayed
  33.5 ms.
- After the switches, `setQuality('auto')` selected `auto` again.

### Playback rate 2x and back

| Phase | Position ratio | Rendered frames | Rendered fps | Median / max frame gap |
|---|---:|---:|---:|---:|
| 2x for 3 s | 1.979x | 75 | 24.4 | 38.9 / 60.7 ms |
| 1x for 1.5 s | 1.000x | - | - | - |

At 2x the position follows real time at twice the speed; the picture is
updated from the audio clock (24.4 drawn frames/s on a 30 fps source played
at 2x means the render loop skips frames; the software renderer cannot draw
60 frames/s and the audio clock keeps position accurate).

### Hidden tab

| Metric | Value |
|---|---:|
| Page hidden | yes |
| Wall time | 4.01 s |
| Position advance | 4.00 s (0.995x) |
| Audio context running samples | 20 / 20 |
| Rendered frames while hidden | 0 (the browser pauses requestAnimationFrame in hidden tabs) |
| State after returning to the tab | playing |

The position and audio continued at 1x while hidden; the page draws no
frames while the browser tab is hidden, and resumes when shown again.

### Late interrupts (browser, sent while the client has a 12 s lead)

Measured in the page from the `applySchedule` call to the `info`/plan
message and to the `interrupt` event. Each operation was followed by 4 s of
playback and then a clear (`applySchedule([], { replace: true })`).

| Operation | Plan message (ms) | Interrupt event (ms) | Clear plan (ms) | Output start (s) | Position over the phase (s) | Stalls / errors |
|---|---:|---:|---:|---:|---:|---:|
| Mute video 2 s | 19.4 | 17.4 | 83.6 | 15.00 | 3.00 -> 7.05 | 0 / 0 |
| Insert 2 s clip | 80.4 | 38.6 | 39.3 | 19.17 | 7.47 -> 11.68 | 0 / 0 |
| Cut video 2 s | 85.4 | 41.3 | 10.2 | 23.75 | 12.01 -> 16.17 | 0 / 0 |

- No active stall and no error occurred in any interrupt phase; the
  position kept moving at 1x.
- The interrupt event (sent before the plan message) arrived in
  17 - 41 ms. The plan message took 80 - 85 ms for insert and cut because
  the server prepares the new source, and 19 ms for mute.
- Plan changes do not reset the client; buffered media is kept (see
  [Working feature checks](#working-feature-checks) for the full browser
  interrupt checks).

## Stalls over the whole browser run

The only stall events in the 55.5 s run were expected `buffering` holds at
the initial start (0 s) and at seeks (5 s, 20 s, 10 s, 3 s), plus two
`quality-switch` holds from the manual quality test. There were no `decode`
or `network` stalls and 0 client errors.

## Limits of this report

- One machine, localhost, no real network delay or packet loss, one source
  file, one browser. Results on a phone or over the internet can differ.
- Browser numbers use software WebGL2 (SwiftShader), no GPU and no hardware
  video decode. CPU and memory figures for Chrome are much higher than on
  real hardware; rendering fps is limited by software drawing.
- The 1080p step is upscaled from a 1024x576 source, so encode time and
  bitrate are not the same as for a native 1080p source.
- The clip used for insert/cut is 6 s and encoded on demand; the cold
  source encode time (about 0.4 s) is part of the first new-epoch packet
  latency.
