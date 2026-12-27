/**
 * HLS packager.
 *
 * Turns one media file into an HLS VOD package for a CDN:
 *
 *   <out>/<height>p/index.m3u8, init.mp4, seg_00000.m4s ...   (video-only variants)
 *   <out>/audio/index.m3u8, init.mp4, seg_00000.m4s ...       (shared AAC-LC audio)
 *   <out>/master.m3u8                                         (audio group + variants)
 *   <out>/metadata.json                                       (source descriptor)
 *
 * Video is H.264 High (fMP4, annex-B free, no B-frames, IDR every segment).
 * Audio is AAC-LC 48 kHz in fMP4 segments. All variants share the same
 * segment duration and keyframe grid (default 2 s).
 *
 * The metadata.json matches what `YumeServer.addSource` takes (URIs are
 * relative to the package directory).
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface RenderTarget {
  width: number;
  height: number;
  /** Video bitrate in bits per second (without audio). */
  videoBitrate: number;
}

export interface PackageMetadataAudio {
  codec: 'mp4a.40.2';
  sampleRate: number;
  channels: number;
}

export interface PackageMetadataRendition {
  index: number;
  width: number;
  height: number;
  /** Total target bitrate in bits per second (video + audio). */
  bitrate: number;
  /** WebCodecs codec string of this H.264 variant, e.g. "avc1.64001f". */
  codec: string;
  /** HLS media playlist URL, relative to the package directory. */
  uri: string;
}

export interface PackageMetadata {
  duration: number;
  video: { width: number; height: number; frameRate: number };
  audio: PackageMetadataAudio | null;
  /** Quality ladder, lowest quality first (index 0). */
  renditions: PackageMetadataRendition[];
  /** HLS media playlist URL of the audio, relative to the package directory. */
  audioUri: string | null;
  /** Seconds between keyframes / segment duration used by the package. */
  segmentSeconds: number;
}

export interface PackageProgress {
  stage: 'probe' | 'audio' | 'video' | 'playlist';
  /** Rendition label for video steps, e.g. "720p". */
  label?: string;
  /** 1-based step number inside the stage (video renditions). */
  current?: number;
  total?: number;
}

export interface PackageOptions {
  /** Quality ladder. Default: 1080/720/480/360 steps that fit the source. */
  renditions?: Array<{ width?: number; height?: number; videoBitrate?: number | string }>;
  /** Segment and keyframe duration in seconds. Default 2. */
  segmentSeconds?: number;
  /** Audio bitrate in bits per second. Default 128000. */
  audioBitrate?: number | string;
  /** x264 preset. Default "veryfast". */
  preset?: string;
  /**
   * Overwrite an existing package in the output directory. Default true.
   * When false, a directory that already has metadata.json fails.
   */
  overwrite?: boolean;
  /** Called before each packaging step (for progress output). */
  onProgress?: (progress: PackageProgress) => void;
}

const DEFAULT_HEIGHTS = [1080, 720, 480, 360];
const AUDIO_SAMPLE_RATE = 48000;

export function defaultVideoBitrate(height: number): number {
  if (height >= 1000) return 4_000_000;
  if (height >= 700) return 2_500_000;
  if (height >= 450) return 1_200_000;
  if (height >= 330) return 700_000;
  return 400_000;
}

/** Parse "1500k", "2M" or "1500000" into bits per second. */
export function parseBitrate(text: number | string): number {
  if (typeof text === 'number') return Math.round(text);
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(text.trim());
  if (!match) return 0;
  const value = Number(match[1]);
  const unit = match[2]?.toLowerCase();
  if (unit === 'k') return Math.round(value * 1000);
  if (unit === 'm') return Math.round(value * 1_000_000);
  return Math.round(value);
}

function even(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

interface ProbeResult {
  duration: number;
  width: number;
  height: number;
  frameRate: number;
  hasAudio: boolean;
  channels: number;
}

function run(cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => reject(new Error(`Can not start ${cmd}: ${err.message}`)));
    proc.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${cmd} failed (code ${code}): ${stderr.slice(-600)}`));
    });
  });
}

async function probe(input: string): Promise<ProbeResult> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type,width,height,r_frame_rate,sample_rate,channels',
    '-of', 'json',
    input,
  ]);
  const data = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      channels?: number;
    }>;
  };
  const video = data.streams?.find((s) => s.codec_type === 'video');
  const audio = data.streams?.find((s) => s.codec_type === 'audio');
  if (!video?.width || !video?.height) throw new Error(`No video stream in ${input}`);
  const duration = Number(data.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`Can not read duration of ${input}`);
  return {
    duration,
    width: video.width,
    height: video.height,
    frameRate: parseFrameRate(video.r_frame_rate ?? '30/1'),
    hasAudio: audio !== undefined,
    channels: audio?.channels ?? 2,
  };
}

function parseFrameRate(text: string): number {
  const [num, den] = text.split('/').map(Number);
  if (num && den) return num / den;
  const plain = Number(text);
  return Number.isFinite(plain) && plain > 0 ? plain : 30;
}

/** Codec string from the avcC box inside an fMP4 init segment. */
export function avcCodecFromInit(init: Uint8Array): string {
  for (let i = 0; i + 8 < init.length; i++) {
    if (init[i] === 0x61 && init[i + 1] === 0x76 && init[i + 2] === 0x63 && init[i + 3] === 0x43) {
      // 'avcC': configurationVersion, profile, compatibility, level.
      const profile = init[i + 5]!;
      const compat = init[i + 6]!;
      const level = init[i + 7]!;
      const hex = (n: number): string => n.toString(16).padStart(2, '0');
      return `avc1.${hex(profile)}${hex(compat)}${hex(level)}`;
    }
  }
  throw new Error('No avcC box in the init segment');
}

function resolveTargets(probeResult: ProbeResult, options: PackageOptions): RenderTarget[] {
  if (options.renditions !== undefined && options.renditions.length === 0) {
    throw new Error('A package needs at least one rendition');
  }
  let specs = options.renditions ?? [];
  if (specs.length === 0) {
    const heights = [
      ...new Set([...DEFAULT_HEIGHTS.filter((h) => h <= probeResult.height), probeResult.height]),
    ].sort((a, b) => a - b);
    specs = heights.map((height) => ({ height }));
  }
  const resolved = specs.map((spec) => {
    const height = even(
      spec.height ??
        (spec.width !== undefined
          ? Math.round((probeResult.height * spec.width) / probeResult.width)
          : probeResult.height),
    );
    const width = even(spec.width ?? Math.round((probeResult.width * height) / probeResult.height));
    if (!(height > 0) || !(width > 0)) throw new Error('Rendition width and height must be > 0');
    const bitrate =
      spec.videoBitrate !== undefined ? parseBitrate(spec.videoBitrate) : defaultVideoBitrate(height);
    if (!(bitrate > 0)) throw new Error(`Invalid video bitrate: ${String(spec.videoBitrate)}`);
    return { width, height, videoBitrate: bitrate };
  });
  resolved.sort((a, b) => a.videoBitrate - b.videoBitrate || a.height - b.height || a.width - b.width);
  const unique = resolved.filter(
    (r, i) =>
      i === 0 ||
      r.width !== resolved[i - 1]!.width ||
      r.height !== resolved[i - 1]!.height ||
      r.videoBitrate !== resolved[i - 1]!.videoBitrate,
  );
  if (unique.length === 0) throw new Error('A package needs at least one rendition');
  return unique;
}

async function runFfmpeg(args: string[]): Promise<void> {
  await run('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args]);
}

/** Unique directory name per target; duplicate heights get the bitrate suffix. */
function renditionNames(targets: RenderTarget[]): string[] {
  const used = new Set<string>();
  return targets.map((target) => {
    let name = `${target.height}p`;
    if (used.has(name)) name = `${name}-${Math.round(target.videoBitrate / 1000)}k`;
    let n = 2;
    while (used.has(name)) name = `${target.height}p-${Math.round(target.videoBitrate / 1000)}k-${n++}`;
    used.add(name);
    return name;
  });
}

/**
 * Package `input` into an HLS VOD directory and write metadata.json and
 * master.m3u8. Returns the metadata written to metadata.json.
 */
export async function packageHls(
  input: string,
  outDir: string,
  options: PackageOptions = {},
): Promise<PackageMetadata> {
  const absInput = path.resolve(input);
  const absOut = path.resolve(outDir);
  if (!existsSync(absInput)) throw new Error(`No input file at ${absInput}`);
  const progress = options.onProgress ?? (() => {});
  progress({ stage: 'probe' });
  const probeResult = await probe(absInput);
  const segmentSeconds = options.segmentSeconds ?? 2;
  if (!Number.isFinite(segmentSeconds) || segmentSeconds <= 0) {
    throw new Error('segmentSeconds must be > 0');
  }
  const audioBitrate =
    options.audioBitrate !== undefined ? parseBitrate(options.audioBitrate) : 128_000;
  if (!(audioBitrate > 0)) throw new Error(`Invalid audio bitrate: ${String(options.audioBitrate)}`);
  const preset = options.preset ?? 'veryfast';
  const gopFrames = Math.max(1, Math.round(probeResult.frameRate * segmentSeconds));
  const targets = resolveTargets(probeResult, options);
  const names = renditionNames(targets);
  if (
    options.overwrite === false &&
    (existsSync(path.join(absOut, 'metadata.json')) || existsSync(path.join(absOut, 'master.m3u8')))
  ) {
    throw new Error(`Output directory already contains a package: ${absOut}`);
  }

  mkdirSync(absOut, { recursive: true });

  const audio: PackageMetadataAudio | null = probeResult.hasAudio
    ? { codec: 'mp4a.40.2', sampleRate: AUDIO_SAMPLE_RATE, channels: Math.min(2, probeResult.channels) }
    : null;
  const audioUri = audio ? 'audio/index.m3u8' : null;

  if (audio) {
    progress({ stage: 'audio' });
    const dir = path.join(absOut, 'audio');
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    await runFfmpeg([
      '-i', absInput,
      '-vn',
      '-c:a', 'aac',
      '-profile:a', 'aac_low',
      '-b:a', String(audioBitrate),
      '-ar', String(AUDIO_SAMPLE_RATE),
      '-ac', String(audio.channels),
      '-f', 'hls',
      '-hls_segment_type', 'fmp4',
      '-hls_time', String(segmentSeconds),
      '-hls_playlist_type', 'vod',
      '-hls_fmp4_init_filename', 'init.mp4',
      '-hls_segment_filename', path.join(dir, 'seg_%05d.m4s'),
      path.join(dir, 'index.m3u8'),
    ]);
  }

  const audioBits = audio ? audioBitrate : 0;
  const renditions: PackageMetadataRendition[] = [];
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!;
    const name = names[i]!;
    progress({ stage: 'video', label: name, current: i + 1, total: targets.length });
    const dir = path.join(absOut, name);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const bitrateText = String(target.videoBitrate);
    await runFfmpeg([
      '-i', absInput,
      '-an',
      '-vf', `scale=${target.width}:${target.height}`,
      '-c:v', 'libx264',
      '-profile:v', 'high',
      '-pix_fmt', 'yuv420p',
      '-preset', preset,
      '-b:v', bitrateText,
      '-maxrate', bitrateText,
      '-bufsize', String(target.videoBitrate * 2),
      '-g', String(gopFrames),
      '-keyint_min', String(gopFrames),
      '-sc_threshold', '0',
      '-bf', '0',
      '-force_key_frames', `expr:gte(t,n_forced*${segmentSeconds})`,
      '-f', 'hls',
      '-hls_segment_type', 'fmp4',
      '-hls_time', String(segmentSeconds),
      '-hls_playlist_type', 'vod',
      '-hls_fmp4_init_filename', 'init.mp4',
      '-hls_segment_filename', path.join(dir, 'seg_%05d.m4s'),
      path.join(dir, 'index.m3u8'),
    ]);
    const init = readFileSync(path.join(dir, 'init.mp4'));
    renditions.push({
      index: renditions.length,
      width: target.width,
      height: target.height,
      bitrate: target.videoBitrate + audioBits,
      codec: avcCodecFromInit(init),
      uri: `${name}/index.m3u8`,
    });
  }
  renditions.sort((a, b) => a.bitrate - b.bitrate || a.height - b.height);
  renditions.forEach((rendition, index) => {
    rendition.index = index;
  });

  const metadata: PackageMetadata = {
    duration: probeResult.duration,
    video: {
      width: renditions[renditions.length - 1]!.width,
      height: renditions[renditions.length - 1]!.height,
      frameRate: probeResult.frameRate,
    },
    audio,
    renditions,
    audioUri,
    segmentSeconds,
  };
  progress({ stage: 'playlist' });
  writeFileSync(path.join(absOut, 'metadata.json'), `${JSON.stringify(metadata, null, 2)}\n`);

  // Master playlist for standard HLS players and CDN tools.
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7'];
  if (audio) {
    lines.push(
      `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="audio",LANGUAGE="und",DEFAULT=YES,AUTOSELECT=YES,URI="${audioUri}"`,
    );
  }
  for (const rendition of renditions) {
    const codecs = `${rendition.codec}${audio ? ',mp4a.40.2' : ''}`;
    const audioAttr = audio ? ',AUDIO="aud"' : '';
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${rendition.bitrate},RESOLUTION=${rendition.width}x${rendition.height},CODECS="${codecs}"${audioAttr}`,
    );
    lines.push(rendition.uri);
  }
  writeFileSync(path.join(absOut, 'master.m3u8'), `${lines.join('\n')}\n`);

  return metadata;
}
