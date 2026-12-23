// Media fixtures for the checks. Files are created in media/ (gitignored).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const mediaDir = path.join(root, 'media');

function durationOf(file) {
  const result = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
    { encoding: 'utf8' },
  );
  if (result.status !== 0) return null;
  const value = Number(result.stdout.trim());
  return Number.isFinite(value) ? value : null;
}

const fixtures = [
  {
    name: 'test.mp4',
    duration: 6,
    args: [
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ac', '1',
    ],
  },
  {
    name: 'test4.mp4',
    duration: 39.775,
    args: [
      '-f', 'lavfi', '-i', 'testsrc2=size=1024x576:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      // Darken the pattern so white subtitle pixels are easy to detect.
      '-vf', "lutrgb=r='val/3':g='val/3':b='val/3'",
      '-t', '39.775',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ac', '2',
    ],
  },
  {
    name: 'clip.mp4',
    duration: 6,
    args: [
      '-f', 'lavfi', '-i', 'testsrc2=size=1024x576:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
      '-t', '6',
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ac', '1',
    ],
  },
];

/** Create the media files when they are missing or have the wrong length. */
export function ensureMediaFixtures() {
  mkdirSync(mediaDir, { recursive: true });
  for (const fixture of fixtures) {
    const file = path.join(mediaDir, fixture.name);
    const current = existsSync(file) && statSync(file).size > 0 ? durationOf(file) : null;
    if (current !== null && Math.abs(current - fixture.duration) < 0.1) continue;

    console.log(`Generating media/${fixture.name} with ffmpeg...`);
    const result = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', ...fixture.args, file], {
      stdio: 'inherit',
    });
    if (result.error || result.status !== 0) {
      throw new Error('ffmpeg is required to generate the test media');
    }
  }
}
