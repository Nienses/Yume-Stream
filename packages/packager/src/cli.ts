#!/usr/bin/env node
/**
 * yume-package: package one media file into an HLS VOD directory for a CDN.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { packageHls, parseBitrate, type PackageMetadata, type PackageOptions } from './index.js';

const USAGE = `Usage: yume-package <input file> [output dir] [options]

Turns one media file into an HLS VOD package (m3u8 + fMP4) for a CDN:
master.m3u8, one video playlist per rendition, one shared AAC audio
playlist, metadata.json for YumeServer.addSource().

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

Examples:
  yume-package media/test4.mp4
  yume-package media/test4.mp4 /path/to/cdn/main \\
    --renditions 180p:250k,240p:450k,360p:900k,1080p:6000k
`;

/** Default output dir: <input name>-hls next to the input file. */
function defaultOutDir(input: string): string {
  const parsed = path.parse(input);
  return path.join(parsed.dir, `${parsed.name}-hls`);
}

function version(): string {
  try {
    const text = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    return (JSON.parse(text) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function parseRenditionSpec(text: string): { width?: number; height?: number; videoBitrate?: number } {
  const [size, bitrate] = text.trim().split(':');
  if (bitrate !== undefined) {
    const value = parseBitrate(bitrate);
    if (!(value > 0)) throw new Error(`Invalid bitrate in rendition "${text}"`);
  }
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

interface ParsedArgs {
  positional: string[];
  options: PackageOptions;
  json: boolean;
  help: boolean;
  showVersion: boolean;
}

function parseArgs(args: string[]): ParsedArgs {
  const parsed: ParsedArgs = { positional: [], options: {}, json: false, help: false, showVersion: false };
  const { options } = parsed;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
    } else if (arg === '-V' || arg === '--version') {
      parsed.showVersion = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--no-overwrite') {
      options.overwrite = false;
    } else if (arg === '-r' || arg === '--renditions') {
      const value = args[++i];
      if (!value) throw new Error('--renditions needs a value');
      options.renditions = value.split(',').map(parseRenditionSpec);
    } else if (arg === '-s' || arg === '--segment') {
      const value = Number(args[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--segment needs a positive number');
      options.segmentSeconds = value;
    } else if (arg === '-a' || arg === '--audio-bitrate') {
      const value = args[++i];
      if (!value) throw new Error('--audio-bitrate needs a value');
      if (!(parseBitrate(value) > 0)) throw new Error(`Invalid audio bitrate "${value}"`);
      options.audioBitrate = value;
    } else if (arg === '-p' || arg === '--preset') {
      const value = args[++i];
      if (!value) throw new Error('--preset needs a value');
      options.preset = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option ${arg} (try --help)`);
    } else {
      parsed.positional.push(arg);
    }
  }
  return parsed;
}

function summary(metadata: PackageMetadata, input: string, outDir: string, inputInfo: string): string {
  const lines = [
    `Input:    ${input}${inputInfo ? ` (${inputInfo})` : ''}`,
    `Output:   ${outDir}`,
    `Duration: ${metadata.duration.toFixed(3)} s, segments ${metadata.segmentSeconds} s`,
    metadata.audio
      ? `Audio:    AAC-LC ${metadata.audio.sampleRate} Hz, ${metadata.audio.channels} ch, ${metadata.audioUri}`
      : 'Audio:    none',
    'Video:',
  ];
  for (const r of metadata.renditions) {
    lines.push(
      `  ${String(r.index).padStart(2)}  ${`${r.height}p`.padEnd(6)} ${`${r.width}x${r.height}`.padEnd(10)} ${`${(r.bitrate / 1_000_000).toFixed(2)} Mbps`.padEnd(11)} ${r.codec.padEnd(11)} ${r.uri}`,
    );
  }
  lines.push('Files:    master.m3u8, metadata.json');
  return lines.join('\n');
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return;
  }
  if (parsed.showVersion) {
    console.log(version());
    return;
  }
  if (parsed.positional.length < 1 || parsed.positional.length > 2) {
    console.error('yume-package: expected an input file and an optional output directory\n');
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const input = parsed.positional[0]!;
  const outDir = parsed.positional[1] ?? defaultOutDir(input);
  const metadata = await packageHls(input, outDir, {
    ...parsed.options,
    onProgress: (step) => {
      if (step.stage === 'probe') console.error('Probing source...');
      else if (step.stage === 'audio') console.error('Packaging audio...');
      else if (step.stage === 'video') {
        console.error(`Packaging ${step.label} (${step.current}/${step.total})...`);
      } else if (step.stage === 'playlist') console.error('Writing playlists and metadata...');
    },
  });
  if (parsed.json) {
    console.log(JSON.stringify(metadata, null, 2));
  } else {
    const source = metadata.video;
    console.log(summary(metadata, input, outDir, `${source.width}x${source.height}, ${source.frameRate.toFixed(2)} fps`));
  }
}

main().catch((err) => {
  console.error(`yume-package: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
