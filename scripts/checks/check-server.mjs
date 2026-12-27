// Controller core check: hello/welcome/info, control-only WebSocket, source
// metadata, stream info and error handling.
import { fileURLToPath } from 'node:url';
import { createYumeServer } from '@yume-stream/server';
import { PROTOCOL_VERSION } from '@yume-stream/protocol';
import { mainSource, clipSource, sleep, waitUntil } from './controller-fixture.mjs';

process.chdir(fileURLToPath(new URL('../..', import.meta.url)));

let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}

const server = await createYumeServer({ port: 0 });
server.addSource('main', mainSource());
server.addSource('clip', clipSource());
server.createStream({
  id: 'demo',
  sourceId: 'main',
  title: 'Demo',
  subtitles: [
    { id: 'en-srt', label: 'English (SRT)', language: 'en', uri: 'https://cdn.example/subs/sub-en.srt' },
    { label: 'Türkçe (VTT)', language: 'tr', uri: 'https://cdn.example/subs/sub-tr.vtt' },
    { id: 'en-ass', label: 'English (ASS)', language: 'en', uri: 'https://cdn.example/subs/sub-en.ass' },
  ],
});
console.log('server on', server.port);
const listed = server.getStreams();
check('getStreams lists the stream', listed.length === 1 && listed[0].attributes.streamId === 'demo');

const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
ws.binaryType = 'arraybuffer';
const state = { messages: [], binary: 0, infos: [], plans: [], interrupts: [], errors: [] };
ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') {
    state.binary++;
    return;
  }
  const msg = JSON.parse(ev.data);
  state.messages.push(msg);
  if (msg.type === 'welcome') state.welcome = msg;
  if (msg.type === 'info') state.infos.push(msg.info);
  if (msg.type === 'plan') state.plans.push(msg.info);
  if (msg.type === 'interrupt') state.interrupts.push(msg.interrupt);
  if (msg.type === 'error') state.errors.push(msg);
};

const info = await waitUntil(() => state.infos[0], 'initial info');
check('welcome arrives before info', state.welcome?.protocol === PROTOCOL_VERSION && typeof state.welcome.sessionId === 'string' && state.messages[0].type === 'welcome');
const a = info.attributes;
check('info: epoch 1, start 0, duration 6', a.epoch === 1 && a.startTime === 0 && a.duration === 6, JSON.stringify({ epoch: a.epoch, start: a.startTime, duration: a.duration }));
check('info: timeline has one main piece', info.timeline.length === 1 && info.timeline[0].kind === 'main' && info.timeline[0].sourceId === 'main' && info.timeline[0].start === 0 && info.timeline[0].end === 6);
check('info: top video track from source', a.video.width === 640 && a.video.height === 360 && a.video.frameRate === 30 && a.video.codec === 'avc1.64001e', JSON.stringify(a.video));
check('info: AAC audio track', a.audio?.codec === 'mp4a.40.2' && a.audio.sampleRate === 48000 && a.audio.channels === 2, JSON.stringify(a.audio));
check('info: rendition ladder sorted, indices 0..1', a.renditions.length === 2 && a.renditions[0].index === 0 && a.renditions[0].height === 180 && a.renditions[1].index === 1 && a.renditions[1].height === 360, JSON.stringify(a.renditions));
const mainSrc = a.sources.find((s) => s.id === 'main');
check('info: main source has HLS URLs', mainSrc?.kind === 'hls' && mainSrc.renditions.length === 2 && mainSrc.renditions[0].index === 0 && mainSrc.renditions[0].uri.endsWith('/180p/index.m3u8') && mainSrc.renditions[1].uri.endsWith('/360p/index.m3u8') && mainSrc.audioUri.endsWith('/audio/index.m3u8'), JSON.stringify(mainSrc));
check('info: clip source is not listed before it is used', a.sources.length === 1);
check('info: subtitle tracks with format and CDN uri', a.subtitles.length === 3 && a.subtitles[0].id === 'en-srt' && a.subtitles[0].format === 'srt' && a.subtitles[0].uri.endsWith('.srt') && a.subtitles[1].id === 'sub-2' && a.subtitles[1].format === 'vtt' && a.subtitles[2].format === 'ass' && !('data' in a.subtitles[0]), JSON.stringify(a.subtitles));
check('initial info has no interrupts, mutes or runs', info.interrupts.length === 0 && info.mutes.length === 0 && info.videoRuns.length === 1 && info.audioRuns.length === 1);

// Late insert: moved to the reported buffer frontier, plan message (not info reset).
ws.send(JSON.stringify({ type: 'progress', time: 1, paused: false, buffered: 3 }));
ws.send(JSON.stringify({ type: 'schedule', schedule: { scope: 'session', replace: true, instructions: [{ type: 'insert', at: 1, sourceId: 'clip', in: 0, out: 2 }] } }));
const plan = await waitUntil(() => state.plans.find((p) => p.attributes.epoch === 2), 'plan epoch 2');
check('late insert sends plan (new epoch) with only one info', state.infos.length === 1 && state.plans.length === 1);
check('plan startTime is the buffer frontier', plan.attributes.startTime === 3, `startTime=${plan.attributes.startTime}`);
const insert = plan.interrupts.find((i) => i.instruction.type === 'insert');
check('late insert moved to frontier 3', insert && insert.status === 'active' && Math.abs(insert.outputTime - 3) < 0.01 && Math.abs(insert.instruction.at - 3) < 0.01, insert && `status=${insert.status} outputTime=${insert.outputTime} at=${insert.instruction.at}`);
check('plan duration grows by 2 s and timeline is continuous', Math.abs(plan.attributes.duration - 8) < 0.01 && plan.timeline.length === 3 && Math.abs(plan.timeline[0].end - 3) < 0.01 && Math.abs(plan.timeline[2].in - 3) < 0.01, JSON.stringify(plan.timeline));
check('plan lists the clip source with its HLS URLs', plan.attributes.sources.length === 2 && plan.attributes.sources[1].id === 'clip' && plan.attributes.sources[1].kind === 'hls' && plan.attributes.sources[1].audioUri.endsWith('/audio/index.m3u8'));
const added = state.interrupts.find((i) => i.id === insert?.id);
check('interrupt message announces the new session instruction', added?.scope === 'session' && added.status === 'active' && added.instruction.sourceId === 'clip', JSON.stringify(added));

// Control-only: no media bytes are ever sent on the WebSocket.
await sleep(400);
check('WebSocket carries control messages only (no binary frames)', state.binary === 0, `binary=${state.binary}`);
check('no errors on the main session', state.errors.length === 0, JSON.stringify(state.errors));

// Validation / error codes.
ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
await waitUntil(() => state.errors.find((e) => e.code === 'already_started'), 'already_started');
check('second hello on the same session -> already_started', true);
ws.send('not json');
await waitUntil(() => state.errors.find((e) => e.code === 'bad_message'), 'bad_message');
check('malformed JSON -> bad_message', true);
ws.send(JSON.stringify({ type: 'requestSubtitle', trackId: 'en-srt' }));
await sleep(200);
check('removed requestSubtitle message is rejected', state.errors.some((e) => e.code === 'not_implemented'));
ws.send(JSON.stringify({ type: 'schedule', schedule: { scope: 'session', replace: false, instructions: [{ type: 'mute', track: 'audio', sourceId: 'main', from: 5, to: 5 }] } }));
await waitUntil(() => state.errors.find((e) => e.code === 'invalid_instruction'), 'invalid_instruction');
check('invalid instruction -> invalid_instruction', true);

async function helloError(hello, code) {
  const sock = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  const got = new Promise((resolve) => {
    sock.onopen = () => sock.send(JSON.stringify(hello));
    sock.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'error') resolve(msg);
    };
  });
  const err = await Promise.race([got, sleep(2000).then(() => null)]);
  sock.close();
  check(`hello with ${hello.streamId ?? hello.protocol} -> ${code}`, err?.code === code, err ? err.message : 'no error');
}
await helloError({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'nope' }, 'unknown_stream');
await helloError({ type: 'hello', protocol: PROTOCOL_VERSION + 1, streamId: 'demo' }, 'protocol_mismatch');

const httpStreams = await (await fetch(`http://127.0.0.1:${server.port}/streams`)).json();
check('GET /streams returns stream info JSON', Array.isArray(httpStreams) && httpStreams[0]?.attributes?.streamId === 'demo');

ws.close();
await server.close();
// Count only the intentional errors (already_started, bad_message x2, invalid_instruction).
check('error total is exactly the expected 4', state.errors.length === 4, state.errors.map((e) => e.code).join(','));
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
