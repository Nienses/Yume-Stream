/**
 * ffprobe wrapper: read metadata of a media file.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ProbedSource {
  /** Total duration in seconds (from the format when present). */
  duration: number;
  video: {
    width: number;
    height: number;
    /** Frame rate rounded to 3 decimals, e.g. 29.97 or 30. */
    frameRate: number;
    codec: string;
  };
  audio: {
    channels: number;
    sampleRate: number;
  } | null;
}

function parseFrameRate(text: string | undefined): number {
  if (!text) return 30;
  const [num, den] = text.split('/').map(Number);
  if (!num || !den || !Number.isFinite(num) || !Number.isFinite(den)) return 30;
  return Math.round((num / den) * 1000) / 1000;
}

export async function probeFile(filePath: string): Promise<ProbedSource> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ], { maxBuffer: 16 * 1024 * 1024 });

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<Record<string, unknown>>;
  };
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s['codec_type'] === 'video');
  const audio = streams.find((s) => s['codec_type'] === 'audio');
  if (!video) throw new Error(`No video stream in ${filePath}`);

  const duration = Number(parsed.format?.duration ?? video['duration'] ?? 0);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error(`Can not read duration of ${filePath}`);
  }

  const frameRate = parseFrameRate(video['avg_frame_rate'] as string | undefined)
    || parseFrameRate(video['r_frame_rate'] as string | undefined);

  return {
    duration,
    video: {
      width: Number(video['width'] ?? 0),
      height: Number(video['height'] ?? 0),
      frameRate,
      codec: String(video['codec_name'] ?? 'h264'),
    },
    audio: audio
      ? {
          channels: Number(audio['channels'] ?? 2),
          sampleRate: Number(audio['sample_rate'] ?? 48000),
        }
      : null,
  };
}
