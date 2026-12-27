# @yume-stream/packager

HLS VOD packager for Yume-Stream. It turns one media file into a directory
of HLS files (`m3u8` + fMP4) that you upload to a static CDN. Clients fetch
and decode the media from the CDN; the Yume-Stream server only sends control
messages.

## Requirements

- Node.js 24 or newer.
- `ffmpeg` and `ffprobe` in `PATH`, with `libx264` and the native AAC
  encoder.

The package is in this repository as an npm workspace. After `npm install
&& npm run build`, the `yume-package` command is linked in
`node_modules/.bin`.

## CLI

The shortest form packages a file with the default quality ladder next to
the input:

```bash
npx yume-package media/test4.mp4
# writes media/test4-hls/ (master.m3u8, metadata.json, rendition folders)
```

Choose the output directory and the ladder yourself when you want control:

```bash
npx yume-package media/test4.mp4 /path/to/cdn/main \
  --renditions 180p:250k,240p:450k,360p:900k,1080p:6000k
```

```
Usage: yume-package <input file> [output dir] [options]

Without an output dir it writes to <input name>-hls next to the input file.

Options:
  -r, --renditions <list>     Quality ladder by height or size, with optional
                              bitrate: 480p,720p:2500k,1280x720:3M
                              Default: 1080p/720p/480p/360p that fit the source
  -s, --segment <seconds>     Segment and keyframe duration (default 2)
  -a, --audio-bitrate <rate>  AAC-LC audio bitrate, e.g. 128k or 192k (default 128k)
  -p, --preset <name>         x264 preset (default veryfast)
      --no-overwrite          Fail when the output dir already has a package
      --json                  Print the metadata JSON instead of a summary
  -h, --help                  Show this help and exit
  -V, --version               Show the version and exit
```

The CLI prints a short summary after packaging. Use `--json` to print the
`metadata.json` content instead (for scripts). Progress lines go to stderr.

## Output

```
<out>/master.m3u8                 audio group + one variant per rendition
<out>/<height>p/index.m3u8        video-only media playlist
<out>/<height>p/init.mp4          fMP4 init segment (avcC)
<out>/<height>p/seg_00000.m4s ... fMP4 media segments
<out>/audio/index.m3u8            shared audio media playlist (AAC-LC 48 kHz)
<out>/audio/init.mp4
<out>/audio/seg_00000.m4s ...
<out>/metadata.json               source descriptor for addSource()
```

- Video: H.264 High, no B-frames, one IDR keyframe per segment, so every
  segment starts at a keyframe and seek/quality switches can start anywhere.
- Audio: AAC-LC, one shared playlist for all video variants
  (`EXT-X-MEDIA` audio group, `mp4a.40.2`).
- All playlist URIs are relative to the package directory. The package works
  at any CDN path or host.
- HLS VOD only. Live playlists and encryption are not supported.

`metadata.json` has the exact shape that `YumeServer.addSource` takes:
`duration`, `video`, `audio`, `renditions` (lowest quality first, each with
`index`, `width`, `height`, `bitrate`, `codec` and `uri`) and `audioUri`.
Join each `uri` with the CDN base URL of the package:

```js
server.addSource('main', {
  ...metadata,
  renditions: metadata.renditions.map((r) => ({
    ...r,
    uri: `https://cdn.example/main/${r.uri}`,
  })),
  audioUri: `https://cdn.example/main/${metadata.audioUri}`,
});
```

## CDN setup

- Upload the whole output directory as static files.
- Allow the page origin with CORS (`Access-Control-Allow-Origin`) on the
  playlists, init segments and media segments.
- Serve `.m3u8` as `application/vnd.apple.mpegurl` and `.m4s`/`.mp4` as
  `video/iso.segment` or `video/mp4`; the Yume-Stream client only needs the
  bytes, but standard players and CDN tools expect these types.
- Do not rewrite or minify the playlists.

## API

```ts
import { packageHls } from '@yume-stream/packager';

const metadata = await packageHls('media/test4.mp4', 'tmp/cdn/main', {
  renditions: [
    { height: 180, videoBitrate: '250k' },
    { height: 1080, videoBitrate: '6000k' },
  ],
  segmentSeconds: 2,
  audioBitrate: '128k',
  preset: 'veryfast',
  onProgress: (step) => console.error(step.stage, step.label ?? ''),
});
```

`packageHls` validates the input and options before it writes files. It
replaces the files of each rendition and the audio playlist it builds. With
`overwrite: false` it fails when the output directory already has a
`metadata.json` or `master.m3u8`.

The repository check `scripts/checks/check-packager.mjs` packages a clip and
verifies the output with the client's own HLS and fMP4 parsers.
