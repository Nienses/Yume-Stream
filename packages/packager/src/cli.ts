#!/usr/bin/env node
/**
 * yume-package <input file> <output dir> [options]
 *
 * Options:
 *   --renditions 480p,720p,1080p   Quality ladder by height (or WxH / height:bitrate).
 *   --segment 2                    Segment and keyframe duration in seconds.
 *   --audio-bitrate 128k           AAC audio bitrate.
 *   --preset veryfast              x264 preset.
 *   --list                         Print the package metadata JSON and exit.
 */
import { packageHls, parseBitrate, type PackageOptions } from './index.js';

function usage(): void {
  console.error('Usage: yume-package <input file> <output dir> [--renditions 480p,720p,1080p] [--segment 2] [--audio-bitrate 128k] [--preset veryfast]');
}

function parseRenditionSpec(text: string): { width?: number; height?: number; videoBitrate?: number } {
  const [size, bitrate] = text.split(':');
  const match = /^(\d+)[pP]$/.exec(size ?? '');
  if (match) {
    return {
      height: Number(match[1]),
      ...(bitrate ? { videoBitrate: parseBitrate(bitrate) } : {}),
    };
  }
  const wxh = /^(\d+)[xX](\d+)$/.exec(size ?? '');
  if (wxh) {
    return {
      width: Number(wxh[1]),
      height: Number(wxh[2]),
      ...(bitrate ? { videoBitrate: parseBitrate(bitrate) } : {}),
    };
  }
  const height = Number(size);
  if (Number.isFinite(height) && height > 0) {
    return { height, ...(bitrate ? { videoBitrate: parseBitrate(bitrate) } : {}) };
  }
  throw new Error(`Invalid rendition "${text}"`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const positional: string[] = [];
  const options: PackageOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--renditions') {
      const value = args[++i];
      if (!value) throw new Error('--renditions needs a value');
      options.renditions = value.split(',').map(parseRenditionSpec);
    } else if (arg === '--segment') {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--segment needs a positive number');
      options.segmentSeconds = value;
    } else if (arg === '--audio-bitrate') {
      const value = args[++i];
      if (!value) throw new Error('--audio-bitrate needs a value');
      options.audioBitrate = value;
    } else if (arg === '--preset') {
      const value = args[++i];
      if (!value) throw new Error('--preset needs a value');
      options.preset = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 2) {
    usage();
    process.exit(2);
  }
  const [input, outDir] = positional as [string, string];
  const metadata = await packageHls(input, outDir, options);
  console.log(JSON.stringify(metadata, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
