/**
 * ffmpeg pipeline.
 *
 * Video: libx264 -> raw H.264 Annex B on stdout -> access units (one packet each).
 * Audio: libopus  -> Ogg Opus on stdout -> Opus packets (headers handled once).
 *
 * Both child processes start at `startTime` in the source file. Packets carry
 * presentation timestamps on the effective timeline in microseconds.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { AnnexBSplitter, avcCodecString, buildAvcC, extractParameterSets } from './avc.js';
import { OggOpusReader } from './ogg.js';

export interface EncodeOptions {
  filePath: string;
  /** Start position in the source's own media time, in seconds. */
  startTime: number;
  /** Encode only this many seconds from startTime (default: until the end). */
  duration?: number;
  fps: number;
  hasVideo?: boolean;
  hasAudio: boolean;
  gopSeconds: number;
  videoBitrate: string;
  audioBitrate: string;
  /** Scale the video to this size. Default: source size. */
  width?: number;
  height?: number;
}

export interface EncodedPacket {
  track: 'video' | 'audio';
  /** Decoder configuration packet: avcC for video, OpusHead for audio. */
  config: boolean;
  keyframe: boolean;
  /** Presentation time on the effective timeline, in microseconds. */
  timestampUs: number;
  durationUs: number;
  payload: Uint8Array;
}

const OPUS_SAMPLE_RATE = 48000;

function parseRate(text: string, fallback: number): number {
  const [num, den] = text.split('/').map(Number);
  if (num && den) return num / den;
  return fallback;
}

function videoArgs(options: EncodeOptions): string[] {
  const gop = Math.max(1, Math.round(options.fps * options.gopSeconds));
  const scale =
    options.width !== undefined && options.height !== undefined
      ? ['-vf', `scale=${options.width}:${options.height}:flags=bilinear`]
      : [];
  return [
    '-hide_banner', '-loglevel', 'error',
    ...(options.startTime > 0 ? ['-ss', options.startTime.toFixed(6)] : []),
    '-i', options.filePath,
    '-map', '0:v:0', '-an',
    ...scale,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    // No B-frames and no lookahead: decode order = presentation order.
    '-tune', 'zerolatency',
    '-bf', '0',
    '-b:v', options.videoBitrate,
    '-maxrate', options.videoBitrate,
    '-bufsize', options.videoBitrate,
    '-g', String(gop),
    '-keyint_min', String(gop),
    '-sc_threshold', '0',
    '-x264-params', 'aud=1',
    '-pix_fmt', 'yuv420p',
    '-r', String(options.fps),
    ...(options.duration !== undefined ? ['-t', options.duration.toFixed(6)] : []),
    '-f', 'h264', 'pipe:1',
  ];
}

function audioArgs(options: EncodeOptions): string[] {
  return [
    '-hide_banner', '-loglevel', 'error',
    ...(options.startTime > 0 ? ['-ss', options.startTime.toFixed(6)] : []),
    '-i', options.filePath,
    '-map', '0:a:0', '-vn',
    '-c:a', 'libopus',
    '-ar', String(OPUS_SAMPLE_RATE),
    '-ac', '2',
    '-b:a', options.audioBitrate,
    '-frame_duration', '20',
    ...(options.duration !== undefined ? ['-t', options.duration.toFixed(6)] : []),
    '-f', 'ogg', 'pipe:1',
  ];
}

function collectStderr(proc: ChildProcess): () => string {
  let text = '';
  proc.stderr?.on('data', (chunk: Buffer) => {
    text = (text + chunk.toString('utf8')).slice(-2000);
  });
  return () => text.trim();
}

/**
 * Run ffmpeg once with the stream's video settings and read the SPS/PPS of
 * the first frame. Gives the H.264 codec string for stream attributes before
 * any viewer connects.
 */
export async function probeVideoCodec(
  options: Omit<EncodeOptions, 'hasAudio' | 'audioBitrate' | 'duration'>,
): Promise<{
  codec: string;
  avcC: Uint8Array;
}> {
  const args = [
    ...videoArgs({ ...options, hasVideo: true, hasAudio: false, audioBitrate: '128k' }),
  ];
  // Replace the output target with one we capture.
  args[args.length - 1] = 'pipe:1';
  const framesIndex = args.indexOf('-f');
  args.splice(framesIndex, 0, '-frames:v', '2');

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr = collectStderr(proc);
  const splitter = new AnnexBSplitter();
  let result: { codec: string; avcC: Uint8Array } | null = null;

  await new Promise<void>((resolve, reject) => {
    proc.stdout.on('data', (chunk: Buffer) => {
      for (const au of splitter.push(chunk)) {
        if (result) continue;
        const { sps, pps } = extractParameterSets(au.data);
        if (sps && pps) result = { codec: avcCodecString(sps), avcC: buildAvcC(sps, pps) };
      }
    });
    proc.on('error', (err) => reject(new Error(`Can not start ffmpeg: ${err.message}`)));
    proc.on('close', (code) => {
      if (code === 0 && !result) {
        for (const au of splitter.flush()) {
          if (result) continue;
          const { sps, pps } = extractParameterSets(au.data);
          if (sps && pps) result = { codec: avcCodecString(sps), avcC: buildAvcC(sps, pps) };
        }
      }
      if (result) resolve();
      else reject(new Error(`ffmpeg probe failed (code ${code}): ${stderr()}`));
    });
  });

  return result!;
}

/**
 * Encode the source from `startTime` and yield packets as they come.
 * Breaking out of the loop (or returning) stops both ffmpeg processes.
 */
export async function* encodeStream(options: EncodeOptions): AsyncGenerator<EncodedPacket, void, void> {
  const queue: EncodedPacket[] = [];
  let wake: (() => void) | null = null;
  let error: Error | null = null;
  const hasVideo = options.hasVideo !== false;
  let producers = (hasVideo ? 1 : 0) + (options.hasAudio ? 1 : 0);
  let finished = false;
  const processes: ChildProcess[] = [];

  const notify = () => {
    const resolve = wake;
    wake = null;
    resolve?.();
  };
  const push = (packet: EncodedPacket) => {
    queue.push(packet);
    notify();
  };
  const finishProducer = () => {
    producers--;
    if (producers === 0) {
      finished = true;
      notify();
    }
  };
  const killAll = () => {
    for (const proc of processes) {
      if (proc.exitCode === null && !proc.killed) proc.kill('SIGKILL');
    }
  };
  const fail = (message: string) => {
    if (!error) error = new Error(message);
    finished = true;
    killAll();
    notify();
  };

  const startUs = Math.round(options.startTime * 1_000_000);

  // ---- Video ----
  if (hasVideo) {
    const proc = spawn('ffmpeg', videoArgs(options), { stdio: ['ignore', 'pipe', 'pipe'] });
    processes.push(proc);
    const stderr = collectStderr(proc);
    const splitter = new AnnexBSplitter();
    let configSent = false;
    let auIndex = 0;
    const timeUs = (i: number) => Math.round(startUs + (i * 1_000_000) / options.fps);

    const handleUnit = (unit: { data: Uint8Array; keyframe: boolean }) => {
      if (!configSent) {
        const { sps, pps } = extractParameterSets(unit.data);
        if (!sps || !pps) {
          if (!unit.keyframe) return; // wait for the first keyframe
          fail('H.264 keyframe has no SPS/PPS');
          return;
        }
        configSent = true;
        push({
          track: 'video',
          config: true,
          keyframe: false,
          timestampUs: startUs,
          durationUs: 0,
          payload: buildAvcC(sps, pps),
        });
      }
      const timestampUs = timeUs(auIndex);
      const durationUs = timeUs(auIndex + 1) - timestampUs;
      auIndex++;
      push({ track: 'video', config: false, keyframe: unit.keyframe, timestampUs, durationUs, payload: unit.data });
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      for (const unit of splitter.push(chunk)) handleUnit(unit);
    });
    proc.stdout.on('end', () => {
      for (const unit of splitter.flush()) handleUnit(unit);
    });
    proc.on('error', (err) => fail(`Can not start ffmpeg: ${err.message}`));
    proc.on('close', (code) => {
      if (code !== 0 && !finished) fail(`ffmpeg video failed (code ${code}): ${stderr()}`);
      finishProducer();
    });
  }

  // ---- Audio ----
  if (options.hasAudio) {
    const proc = spawn('ffmpeg', audioArgs(options), { stdio: ['ignore', 'pipe', 'pipe'] });
    processes.push(proc);
    const stderr = collectStderr(proc);
    const reader = new OggOpusReader();
    let configSent = false;
    const rawPackets: { data: Uint8Array; samples: number }[] = [];

    // The last Opus packet of a segment holds the segment's final samples and
    // then encoder padding. The packet only decodes to its full size, so the
    // padding is cut here, using the Ogg granule position (total PCM samples
    // including the pre-skip) and the pre-skip from the OpusHead. Without
    // this, the client would play the padding as silence before the next
    // segment starts (a short gap at every segment boundary).
    const pushAudioPackets = () => {
      const granule = reader.granule;
      const preSkip = reader.preSkip;
      if (granule === null) {
        // No granule seen: send packets unchanged, as on the 20 ms grid.
        let sampleCount = 0;
        for (const packet of rawPackets) {
          const timestampUs = Math.round(startUs + (sampleCount * 1_000_000) / OPUS_SAMPLE_RATE);
          const durationUs = Math.round((packet.samples * 1_000_000) / OPUS_SAMPLE_RATE);
          sampleCount += packet.samples;
          push({ track: 'audio', config: false, keyframe: false, timestampUs, durationUs, payload: packet.data });
        }
        return;
      }
      const totalSamples = rawPackets.reduce((sum, packet) => sum + packet.samples, 0);
      const decodedSamples = Math.max(0, totalSamples - preSkip);
      const contentSamples = Math.min(decodedSamples, Math.max(0, granule - preSkip));
      let remaining = contentSamples;
      let nominalSamples = 0;
      for (let i = 0; i < rawPackets.length; i++) {
        const packet = rawPackets[i]!;
        const timestampUs = Math.round(startUs + (nominalSamples * 1_000_000) / OPUS_SAMPLE_RATE);
        nominalSamples += packet.samples;
        // The decoder drops pre-skip samples from the first packet.
        const outputSamples = i === 0 ? Math.max(0, packet.samples - preSkip) : packet.samples;
        const take = Math.min(outputSamples, remaining);
        if (take <= 0) continue;
        remaining -= take;
        const durationUs = Math.round((take * 1_000_000) / OPUS_SAMPLE_RATE);
        push({ track: 'audio', config: false, keyframe: false, timestampUs, durationUs, payload: packet.data });
      }
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      let packets;
      try {
        packets = reader.push(chunk);
      } catch (err) {
        fail(`Bad Ogg Opus data: ${(err as Error).message}`);
        return;
      }
      if (!configSent && reader.description) {
        configSent = true;
        push({
          track: 'audio',
          config: true,
          keyframe: false,
          timestampUs: startUs,
          durationUs: 0,
          payload: reader.description,
        });
      }
      for (const packet of packets) rawPackets.push(packet);
    });
    proc.on('error', (err) => fail(`Can not start ffmpeg: ${err.message}`));
    proc.on('close', (code) => {
      if (code !== 0 && !finished) {
        fail(`ffmpeg audio failed (code ${code}): ${stderr()}`);
        return;
      }
      if (!finished) pushAudioPackets();
      finishProducer();
    });
  }

  try {
    for (;;) {
      const packet = queue.shift();
      if (packet) {
        yield packet;
        continue;
      }
      if (error) throw error;
      if (finished) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    killAll();
  }
}

/** Helper for tests and tools: convert ffmpeg's frame-rate fraction to a number. */
export function parseFrameRateText(text: string, fallback = 30): number {
  return parseRate(text, fallback);
}
