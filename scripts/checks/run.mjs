// Run the checks in scripts/checks. Use --no-browser to skip the Chrome checks.
import { spawn } from 'node:child_process';
import { get as httpsGet } from 'node:https';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureMediaFixtures } from './fixtures.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const root = fileURLToPath(new URL('../..', import.meta.url));
const noBrowser = process.argv.includes('--no-browser');

const nodeChecks = [
  'check-stretch.mjs',
  'check-packager.mjs',
  'check-server.mjs',
  'check-flow.mjs',
  'check-step3.mjs',
  'check-step4.mjs',
  'check-step5-parse.mjs',
  'check-step5-server.mjs',
];
const browserChecks = [
  'cdp-functional.mjs',
  'cdp-step4.mjs',
  'repro-clear.mjs',
  'cdp-step5.mjs',
  'cdp-step6.mjs',
];

function runCheck(file, env = process.env, timeoutMs = 240000) {
  return new Promise((resolve) => {
    console.log(`\n=== ${file} ===`);
    const child = spawn(process.execPath, [path.join(here, file)], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    const timer = setTimeout(() => {
      console.log(`TIMEOUT ${file}`);
      child.kill('SIGKILL');
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      console.error(err);
      resolve(false);
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function pageReady(url) {
  return new Promise((resolve) => {
    const req = httpsGet(url, { rejectUnauthorized: false }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function startTestServer(pagePort) {
  const child = spawn(
    process.execPath,
    [path.join(root, 'examples/test-server/server.mjs'), '--https'],
    {
      cwd: root,
      env: { ...process.env, PAGE_PORT: String(pagePort), PORT: '0', HOST: '127.0.0.1' },
      stdio: ['ignore', 'inherit', 'inherit'],
    },
  );
  const url = `https://localhost:${pagePort}/`;
  const start = Date.now();
  while (Date.now() - start < 90000) {
    if (child.exitCode !== null) throw new Error('Test server exited before it was ready');
    if (await pageReady(url)) return { child, url };
    await sleep(200);
  }
  child.kill('SIGKILL');
  throw new Error('Test server did not start in 90 s');
}

function stopTestServer(child) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function main() {
  ensureMediaFixtures();

  for (const check of nodeChecks) {
    if (!(await runCheck(check, process.env, 180000))) {
      console.error(`\nCheck failed: ${check}`);
      process.exit(1);
    }
  }

  if (!noBrowser) {
    const pagePort = await freePort();
    const { child, url } = await startTestServer(pagePort);
    let failed = null;
    try {
      for (const check of browserChecks) {
        if (!(await runCheck(check, { ...process.env, PAGE_URL: url }, 300000))) {
          failed = check;
          break;
        }
      }
    } finally {
      await stopTestServer(child);
    }
    if (failed) {
      console.error(`\nCheck failed: ${failed}`);
      process.exit(1);
    }
  }

  console.log('\nAll checks passed.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
