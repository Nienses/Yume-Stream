// Step 5 check: subtitle track validation and listing (URIs on the CDN;
// the server never reads subtitle files).
import { fileURLToPath } from 'node:url';
import { createYumeServer } from '@yume-stream/server';
import { PROTOCOL_VERSION } from '@yume-stream/protocol';
import { mainSource, sleep } from './controller-fixture.mjs';

process.chdir(fileURLToPath(new URL('../..', import.meta.url)));

let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}

const server = await createYumeServer({ port: 0 });
server.addSource('main', mainSource());

function expectCreateError(label, options) {
  try {
    server.createStream({ id: `bad-${label}`, sourceId: 'main', ...options });
    check(label, false, 'no error thrown');
  } catch (err) {
    check(label, true, err.message);
  }
}

await expectCreateError('unknown extension rejected', {
  subtitles: [{ label: 'Bad', language: 'en', uri: 'https://cdn.example/subs/file.txt' }],
});
await expectCreateError('missing uri rejected', {
  subtitles: [{ label: 'Missing', language: 'en', uri: '' }],
});
await expectCreateError('duplicate subtitle id rejected', {
  subtitles: [
    { id: 'dup', label: 'One', language: 'en', uri: 'https://cdn.example/subs/a.srt' },
    { id: 'dup', label: 'Two', language: 'tr', uri: 'https://cdn.example/subs/b.vtt' },
  ],
});
await expectCreateError('missing language rejected', {
  subtitles: [{ label: 'No language', language: '', uri: 'https://cdn.example/subs/a.srt' }],
});
await expectCreateError('missing label rejected', {
  subtitles: [{ label: '', language: 'en', uri: 'https://cdn.example/subs/a.srt' }],
});

server.createStream({
  id: 'demo',
  sourceId: 'main',
  subtitles: [
    { id: 'en-srt', label: 'English (SRT)', language: 'en', uri: 'https://cdn.example/subs/sub-en.srt' },
    { label: 'Türkçe (VTT)', language: 'tr', uri: 'https://cdn.example/subs/sub-tr.vtt' },
    { id: 'en-ssa', label: 'English (SSA)', language: 'en', uri: 'https://cdn.example/subs/sub-en.ssa' },
  ],
});

const listed = server.getStreams()[0]?.attributes.subtitles ?? [];
check('stream info lists 3 subtitle tracks', listed.length === 3, JSON.stringify(listed));
check(
  'subtitle attributes have id, label, language, format, uri',
  listed[0]?.id === 'en-srt' &&
    listed[0]?.label === 'English (SRT)' &&
    listed[0]?.language === 'en' &&
    listed[0]?.format === 'srt' &&
    listed[0]?.uri === 'https://cdn.example/subs/sub-en.srt' &&
    listed[1]?.id === 'sub-2' &&
    listed[1]?.format === 'vtt' &&
    listed[2]?.format === 'ass',
);
check('subtitle data is not in stream info', !('data' in (listed[0] ?? {})));

const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
const state = { messages: [], errors: [] };
ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') return;
  const msg = JSON.parse(ev.data);
  state.messages.push(msg);
  if (msg.type === 'error') state.errors.push(msg);
};
await new Promise((resolve) => (ws.onopen = resolve));
ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
await sleep(300);
const info = state.messages.find((m) => m.type === 'info')?.info;
check('session info lists subtitle tracks with CDN URIs', info?.attributes.subtitles.length === 3 && info.attributes.subtitles[0].uri === 'https://cdn.example/subs/sub-en.srt' && info.attributes.subtitles[1].format === 'vtt' && info.attributes.subtitles[2].format === 'ass');
ws.send(JSON.stringify({ type: 'requestSubtitle', trackId: 'en-srt' }));
await sleep(200);
check('requestSubtitle is gone from the protocol (clients fetch the URI)', state.errors.some((e) => e.code === 'not_implemented'), JSON.stringify(state.errors));
ws.close();

await server.close();
console.log(failures === 0 ? '\nALL PASS' : `${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
