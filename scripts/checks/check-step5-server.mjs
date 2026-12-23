// Step 5 check: server-side subtitle track validation, listing and delivery.
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createYumeServer } from '@yume-stream/server';
import { PROTOCOL_VERSION } from '@yume-stream/protocol';

process.chdir(fileURLToPath(new URL('../..', import.meta.url)));
mkdirSync('tmp', { recursive: true });

let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}

const srtPath = 'tmp/step5-check.srt';
const vttPath = 'tmp/step5-check.vtt';
const ssaPath = 'tmp/step5-check.ssa';
const srtText =
  '\uFEFF1\r\n00:00:00,500 --> 00:00:02,500\r\nCUE1 EN SRT\r\n\r\n2\r\n00:00:02,500 --> 00:00:04,500\r\nCUE2 two lines\r\nsecond line\r\n';
const vttText = 'WEBVTT\n\ncue1\n00:00:00.500 --> 00:00:02.500\nCUE1 TR VTT\n';
const ssaText =
  '[Script Info]\nScriptType: v4.00+\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.50,0:00:02.50,Default,,0,0,0,,CUE1 SSA\n';
writeFileSync(srtPath, srtText, 'utf8');
writeFileSync(vttPath, vttText, 'utf8');
writeFileSync(ssaPath, ssaText, 'utf8');
writeFileSync('tmp/step5-check.txt', 'not subtitles', 'utf8');
writeFileSync('tmp/step5-check-empty.srt', '', 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = await createYumeServer({ port: 0 });
await server.addSource('main', 'media/test4.mp4', { label: 'Test video' });

async function expectCreateError(label, options) {
  try {
    await server.createStream({
      id: `bad-${label}`,
      sourceId: 'main',
      renditions: [{ height: 180, videoBitrate: '250k' }],
      ...options,
    });
    check(label, false, 'no error thrown');
  } catch (err) {
    check(label, true, err.message);
  }
}

await expectCreateError('unknown extension rejected', {
  subtitles: [{ label: 'Bad', language: 'en', file: 'tmp/step5-check.txt' }],
});
await expectCreateError('missing subtitle file rejected', {
  subtitles: [{ label: 'Missing', language: 'en', file: 'tmp/no-such-sub.srt' }],
});
await expectCreateError('empty subtitle file rejected', {
  subtitles: [{ label: 'Empty', language: 'en', file: 'tmp/step5-check-empty.srt' }],
});
await expectCreateError('duplicate subtitle id rejected', {
  subtitles: [
    { id: 'dup', label: 'One', language: 'en', file: srtPath },
    { id: 'dup', label: 'Two', language: 'tr', file: vttPath },
  ],
});
await expectCreateError('missing language rejected', {
  subtitles: [{ label: 'No language', language: '', file: srtPath }],
});

await server.createStream({
  id: 'demo',
  sourceId: 'main',
  renditions: [{ height: 180, videoBitrate: '250k' }],
  subtitles: [
    { id: 'en-srt', label: 'English (SRT)', language: 'en', file: srtPath },
    { label: 'Türkçe (VTT)', language: 'tr', file: vttPath },
    { id: 'en-ssa', label: 'English (SSA)', language: 'en', file: ssaPath },
  ],
});

const listed = server.getStreams()[0]?.attributes.subtitles ?? [];
check('stream info lists 3 subtitle tracks', listed.length === 3, JSON.stringify(listed));
check(
  'subtitle attributes have id, label, language, format',
  listed[0]?.id === 'en-srt' &&
    listed[0]?.label === 'English (SRT)' &&
    listed[0]?.language === 'en' &&
    listed[0]?.format === 'srt' &&
    listed[1]?.id === 'sub-2' &&
    listed[1]?.format === 'vtt' &&
    listed[2]?.format === 'ass',
);
check('subtitle data is not in stream info', !('data' in (listed[0] ?? {})));

function openSocket() {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  const state = { messages: [], errors: [] };
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return;
    const msg = JSON.parse(ev.data);
    state.messages.push(msg);
    if (msg.type === 'error') state.errors.push(msg);
  };
  const opened = new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('ws error'));
  });
  return { ws, state, opened };
}

async function waitFor(fn, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = fn();
    if (value) return value;
    await sleep(20);
  }
  return null;
}

// Subtitle request before hello is rejected.
{
  const { ws, state, opened } = openSocket();
  await opened;
  ws.send(JSON.stringify({ type: 'requestSubtitle', trackId: 'en-srt' }));
  const err = await waitFor(() => state.errors.find((e) => e.code === 'not_ready'));
  check('requestSubtitle before hello -> not_ready', err !== undefined);
  ws.close();
}

// Normal session: info lists tracks, requests return full file text.
{
  const { ws, state, opened } = openSocket();
  await opened;
  ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
  const info = await waitFor(() => state.messages.find((m) => m.type === 'info')?.info);
  check('session info lists subtitle tracks', info?.attributes.subtitles.length === 3);

  const cases = [
    { trackId: 'en-srt', format: 'srt', data: srtText.slice(1) },
    { trackId: 'sub-2', format: 'vtt', data: vttText },
    { trackId: 'en-ssa', format: 'ass', data: ssaText },
  ];
  for (const item of cases) {
    ws.send(JSON.stringify({ type: 'requestSubtitle', trackId: item.trackId }));
    const sub = await waitFor(() =>
      state.messages.find((m) => m.type === 'subtitle' && m.trackId === item.trackId),
    );
    check(
      `requestSubtitle ${item.trackId} returns the track`,
      sub?.format === item.format && sub?.data === item.data,
      sub ? `format=${sub.format}, ${sub.data.length} chars` : 'no message',
    );
  }

  ws.send(JSON.stringify({ type: 'requestSubtitle', trackId: 'nope' }));
  const err = await waitFor(() => state.errors.find((e) => e.code === 'unknown_subtitle'));
  check('unknown subtitle track -> unknown_subtitle error', err !== undefined, err?.message);
  ws.send(JSON.stringify({ type: 'seek', time: 0 }));
  ws.close();
}

await server.close();
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
