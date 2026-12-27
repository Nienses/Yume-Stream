// Packager + HLS/fMP4 client parser check: package a short clip into HLS VOD
// (m3u8 + fMP4) and verify playlists, init segments and media segments with
// the client's own HLS and MP4 parsers.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageHls } from '@yume-stream/packager';
import { parseMediaPlaylist, segmentAt } from '../../packages/client/dist/hls.js';
import { parseInit, demuxSegment } from '../../packages/client/dist/mp4.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
process.chdir(root);

let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}

const input = 'media/clip.mp4';
if (!existsSync(input)) {
  console.error(`Missing ${input}; run the media fixtures first.`);
  process.exit(1);
}
const outDir = 'tmp/packager-check';
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const metadata = await packageHls(input, outDir, {
  renditions: [
    { height: 180, videoBitrate: '250k' },
    { height: 360, videoBitrate: '800k' },
  ],
  preset: 'ultrafast',
  audioBitrate: 128000,
});

const onDisk = JSON.parse(readFileSync(path.join(outDir, 'metadata.json'), 'utf8'));
check('metadata.json matches the returned description', JSON.stringify(onDisk) === JSON.stringify(metadata));
check('metadata duration is the clip length (~6 s)', Math.abs(metadata.duration - 6) < 0.2, `${metadata.duration}`);
check('metadata top video size is the highest rendition', metadata.video.height === 360 && metadata.video.width > 0 && metadata.video.frameRate > 0, JSON.stringify(metadata.video));
check('metadata audio is AAC-LC 48 kHz', metadata.audio?.codec === 'mp4a.40.2' && metadata.audio.sampleRate === 48000 && metadata.audio.channels >= 1, JSON.stringify(metadata.audio));
check('metadata lists two renditions, lowest first, with H.264 codec strings', metadata.renditions.length === 2 && metadata.renditions[0].index === 0 && metadata.renditions[0].height === 180 && metadata.renditions[1].index === 1 && metadata.renditions[1].height === 360 && /^avc1\.[0-9a-f]{6}$/.test(metadata.renditions[0].codec) && /^avc1\.[0-9a-f]{6}$/.test(metadata.renditions[1].codec), JSON.stringify(metadata.renditions.map((r) => `${r.height}p ${r.codec} ${r.uri}`)));
check('metadata audioUri points at the shared audio playlist', metadata.audioUri === 'audio/index.m3u8');
check('package has master.m3u8, per-rendition playlists, init and segments', existsSync(path.join(outDir, 'master.m3u8')) && metadata.renditions.every((r) => existsSync(path.join(outDir, r.uri)) && existsSync(path.join(outDir, path.dirname(r.uri), 'init.mp4'))) && existsSync(path.join(outDir, 'audio/index.m3u8')) && existsSync(path.join(outDir, 'audio/init.mp4')));

const master = readFileSync(path.join(outDir, 'master.m3u8'), 'utf8');
check('master.m3u8 declares the shared audio group and both variants', master.includes('#EXT-X-MEDIA:TYPE=AUDIO') && master.includes('GROUP-ID="aud"') && (master.match(/#EXT-X-STREAM-INF/g) ?? []).length === 2 && master.includes('AUDIO="aud"') && master.includes('mp4a.40.2'));
const masterAudio = master.match(/URI="([^"]+)"/)?.[1];
const masterVariants = master.match(/^[^\n#].*index\.m3u8$/gm) ?? [];
check('master.m3u8 URIs are relative and match metadata', masterAudio === metadata.audioUri && JSON.stringify(masterVariants) === JSON.stringify(metadata.renditions.map((r) => r.uri)), `${masterAudio} / ${masterVariants.join(',')}`);

// Video variants: parse each playlist with the client HLS parser.
const base = 'https://cdn.example/pkg/';
for (const rendition of metadata.renditions) {
  const dir = path.dirname(rendition.uri);
  const playlistUrl = base + rendition.uri;
  const playlist = parseMediaPlaylist(readFileSync(path.join(outDir, rendition.uri), 'utf8'), playlistUrl);
  const label = `${rendition.height}p`;
  check(`${label}: playlist has init segment and ~2 s VOD segments`, playlist.initUri === `${base}${dir}/init.mp4` && playlist.segments.length >= 3 && playlist.segments.length <= 4 && playlist.duration > 5.8 && playlist.duration < 6.3, `segments=${playlist.segments.length} duration=${playlist.duration.toFixed(3)}`);
  check(`${label}: segments are on a continuous 2 s grid`, playlist.segments.every((s, i) => Math.abs(s.start - i * 2) < 0.01 && s.end > s.start && s.duration <= 2.05) && playlist.segments[0].uri === `${base}${dir}/seg_00000.m4s`, playlist.segments.map((s) => s.start.toFixed(2)).join(','));
  check(`${label}: segmentAt picks the segment for a time`, segmentAt(playlist, 0) === 0 && segmentAt(playlist, 2.01) === 1 && segmentAt(playlist, 4.5) === 2);
  const initPath = path.join(outDir, dir, 'init.mp4');
  const init = parseInit(readFileSync(initPath));
  check(`${label}: init segment has the video config and matching codec`, init.video?.codec === rendition.codec && init.video.width === rendition.width && init.video.height === rendition.height && init.video.parameterSets.length >= 2 && init.video.avcC.length > 0, JSON.stringify({ codec: init.video?.codec, size: `${init.video?.width}x${init.video?.height}`, sets: init.video?.parameterSets.length }));

  const seg0 = demuxSegment(readFileSync(path.join(outDir, dir, 'seg_00000.m4s')), init);
  const first = seg0.video[0];
  const keyCount = seg0.video.filter((s) => s.keyframe).length;
  check(`${label}: first segment decodes to ~60 video samples`, seg0.video.length >= 58 && seg0.video.length <= 62, `samples=${seg0.video.length}`);
  check(`${label}: first sample is a keyframe with SPS/PPS injected (Annex-B)`, first?.keyframe === true && first.timestampUs === 0 && nalTypes(first.data).includes(7) && nalTypes(first.data).includes(5), `ts=${first?.timestampUs} nals=${nalTypes(first?.data ?? new Uint8Array()).slice(0, 8).join(',')}`);
  check(`${label}: video timestamps step at 30 fps`, seg0.video.length > 2 && Math.abs(seg0.video[1].timestampUs - 33333) <= 1 && seg0.video[2].timestampUs > seg0.video[1].timestampUs);
  check(`${label}: only one keyframe per 2 s segment`, keyCount === 1, `keyframes=${keyCount}`);
  check(`${label}: segment audio samples exist`, seg0.audio.length === 0, 'video-only variant');
}

// Shared audio playlist and segments.
const audioPlaylist = parseMediaPlaylist(readFileSync(path.join(outDir, metadata.audioUri), 'utf8'), `${base}audio/index.m3u8`);
check('audio: playlist has init and 3 segments', audioPlaylist.initUri === `${base}audio/init.mp4` && audioPlaylist.segments.length >= 3 && audioPlaylist.segments.length <= 4, `segments=${audioPlaylist.segments.length}`);
const audioInit = parseInit(readFileSync(path.join(outDir, 'audio/init.mp4')));
const a = audioInit.audio;
check('audio: init has AAC-LC config (AudioSpecificConfig)', a?.codec === 'mp4a.40.2' && a.sampleRate === 48000 && a.channels >= 1 && a.audioSpecificConfig.length >= 2, JSON.stringify({ codec: a?.codec, rate: a?.sampleRate, channels: a?.channels, asc: a?.audioSpecificConfig.length }));
const audioSeg = demuxSegment(readFileSync(path.join(outDir, 'audio/seg_00000.m4s')), audioInit);
const au = audioSeg.audio;
check('audio: first segment has ~94 AAC access units for 2 s', au.length >= 90 && au.length <= 96, `samples=${au.length}`);
check('audio: access units are raw AAC frames (1024 samples each)', au.length > 2 && au.every((s) => s.data.length > 0) && Math.abs(au[1].timestampUs - 21333) <= 1 && Math.abs(au[au.length - 1].timestampUs - (au.length - 1) * (1024 / 48000) * 1e6) < 100);
check('audio: demuxed as audio only', audioSeg.video.length === 0);

// Validation errors.
async function expectReject(label, fn, pattern) {
  try {
    await fn();
    check(label, false, 'no error thrown');
  } catch (err) {
    check(label, pattern.test(err.message), err.message);
  }
}
await expectReject('missing input rejected', () => packageHls('media/no-such-file.mp4', 'tmp/packager-check-bad'), /No input file/);
await expectReject('empty rendition list rejected', () => packageHls(input, 'tmp/packager-check-bad', { renditions: [] }), /at least one rendition/);
await expectReject('segmentSeconds <= 0 rejected', () => packageHls(input, 'tmp/packager-check-bad', { segmentSeconds: 0 }), /segmentSeconds must be > 0/);
await expectReject('non-numeric bitrate rejected', () => packageHls(input, 'tmp/packager-check-bad', { renditions: [{ height: 180, videoBitrate: 'fast' }] }), /bitrate/i);
rmSync('tmp/packager-check-bad', { recursive: true, force: true });

// CLI: help, version, JSON and summary output, overwrite guard, stale cleanup.
const cli = path.join(root, 'packages/packager/dist/cli.js');
const cliRun = (args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
const help = cliRun(['--help']);
check('cli --help prints usage and exits 0', help.status === 0 && help.stdout.includes('Usage: yume-package') && help.stdout.includes('--renditions'));
const ver = cliRun(['--version']);
const pkgVersion = JSON.parse(readFileSync('packages/packager/package.json', 'utf8')).version;
check('cli --version prints the package version', ver.status === 0 && ver.stdout.trim() === pkgVersion, ver.stdout.trim());
const cliOut = 'tmp/packager-cli';
rmSync(cliOut, { recursive: true, force: true });
const cliJson = cliRun([input, cliOut, '--renditions', '180p:250k', '--preset', 'ultrafast', '--json']);
let cliMeta = null;
try {
  cliMeta = JSON.parse(cliJson.stdout);
} catch {}
check('cli --json packages one rendition and prints metadata', cliJson.status === 0 && cliMeta?.renditions?.length === 1 && cliMeta.renditions[0].height === 180 && existsSync(path.join(cliOut, 'master.m3u8')), `${cliJson.status} ${cliJson.stderr.trim().split('\n').pop()}`);
check('cli prints progress lines to stderr', /Packaging audio/.test(cliJson.stderr) && /Packaging 180p \(1\/1\)/.test(cliJson.stderr));
const noOver = cliRun([input, cliOut, '--renditions', '180p:250k', '--preset', 'ultrafast', '--no-overwrite']);
check('cli --no-overwrite rejects an existing package', noOver.status === 1 && /already contains a package/.test(noOver.stderr), noOver.stderr.trim().split('\n').pop());
const stale = path.join(cliOut, '180p', 'seg_99999.m4s');
writeFileSync(stale, 'stale');
const summaryRun = cliRun([input, cliOut, '--renditions', '180p:250k', '--preset', 'ultrafast']);
check('cli prints a summary and replaces old segments', summaryRun.status === 0 && summaryRun.stdout.includes('Video:') && summaryRun.stdout.includes('180p/index.m3u8') && summaryRun.stdout.includes('master.m3u8, metadata.json') && !existsSync(stale), summaryRun.status === 0 ? summaryRun.stdout : summaryRun.stderr);
const badOpt = cliRun([input, cliOut, '--nope']);
check('cli rejects an unknown option', badOpt.status === 1 && /Unknown option --nope/.test(badOpt.stderr));
const badRendition = cliRun([input, cliOut, '--renditions', '480p:fast']);
check('cli rejects an invalid rendition bitrate', badRendition.status === 1 && /Invalid bitrate in rendition/.test(badRendition.stderr));
rmSync(cliOut, { recursive: true, force: true });
const defaultOut = 'media/clip-hls';
rmSync(defaultOut, { recursive: true, force: true });
const defaultRun = cliRun([input, '--renditions', '180p:250k', '--preset', 'ultrafast']);
check('cli without an output dir writes <input>-hls next to the input', defaultRun.status === 0 && existsSync(path.join(defaultOut, 'master.m3u8')) && existsSync(path.join(defaultOut, 'metadata.json')), defaultRun.status === 0 ? defaultRun.stdout : defaultRun.stderr.trim().split('\n').pop());
rmSync(defaultOut, { recursive: true, force: true });

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);

// NAL unit types in an Annex-B byte stream (handles 3 and 4 byte start codes).
function nalTypes(bytes) {
  const types = [];
  let i = 0;
  while (i + 3 < bytes.length) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      i += 3;
      if (i < bytes.length) types.push(bytes[i] & 0x1f);
      continue;
    }
    i++;
  }
  return types;
}
