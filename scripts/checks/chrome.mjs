// Shared headless Chrome launcher for the browser checks (CDP).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const START_TIMEOUT_MS = 30000;
const ATTEMPTS = 2;

function spawnChrome(bin, port, userDataDir) {
  const child = spawn(
    bin,
    [
      '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
      `--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`,
      '--ignore-certificate-errors', '--autoplay-policy=no-user-gesture-required',
      '--enable-unsafe-swiftshader', '--window-size=1280,1000', 'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-4000);
  });
  const state = { exit: null };
  child.on('exit', (code, signal) => {
    state.exit = `code=${code} signal=${signal}`;
  });
  child.on('error', (err) => {
    state.exit = `spawn error: ${err.message}`;
  });
  return { child, state, stderr: () => stderr };
}

async function waitForVersion(port, state) {
  const start = Date.now();
  while (Date.now() - start < START_TIMEOUT_MS) {
    if (state.exit) return false;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return true;
    } catch {}
    await sleep(200);
  }
  return false;
}

// Start headless Chrome with CDP listening on `port`. Retries once with a
// fresh profile; throws with the Chrome stderr when it cannot start.
export async function launchChrome({ port, name = 'check' }) {
  const bin = process.env.CHROME_BIN || 'google-chrome-stable';
  const failures = [];
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const profile = mkdtempSync(path.join(tmpdir(), `yume-chrome-${name}-`));
    const { child, state, stderr } = spawnChrome(bin, port, profile);
    child.once('exit', () => {
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {}
    });
    if (await waitForVersion(port, state)) return child;
    try {
      child.kill('SIGKILL');
    } catch {}
    const reason = state.exit ?? `no CDP response in ${START_TIMEOUT_MS} ms`;
    failures.push(
      `attempt ${attempt} (bin=${bin}, profile=${profile}): ${reason}` +
        (stderr() ? `\n${stderr().trim()}` : ''),
    );
    await sleep(500);
  }
  throw new Error(`Chrome did not start on port ${port}\n${failures.join('\n')}`);
}
