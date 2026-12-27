// Ladder and source metadata check (controller side).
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
const attrs = server.addSource('main', mainSource());
check('addSource sorts renditions by bitrate and assigns indices', attrs.renditions.length === 2 && attrs.renditions[0].index === 0 && attrs.renditions[0].uri.endsWith('/180p/index.m3u8') && attrs.renditions[1].index === 1 && attrs.renditions[1].uri.endsWith('/360p/index.m3u8'), JSON.stringify(attrs.renditions));
check('source attributes carry kind, video, audio and audioUri', attrs.kind === 'hls' && attrs.video.codec === 'avc1.64001e' && attrs.audio?.codec === 'mp4a.40.2' && attrs.audioUri.endsWith('/audio/index.m3u8'));
server.addSource('clip', clipSource());

function expectAddError(label, id, options) {
  try {
    server.addSource(id, options);
    check(label, false, 'no error thrown');
  } catch (err) {
    check(label, true, err.message);
  }
}
expectAddError('duplicate source id rejected', 'main', mainSource());
expectAddError('missing duration rejected', 'bad1', { ...mainSource(), duration: 0 });
expectAddError('missing renditions rejected', 'bad2', { ...mainSource(), renditions: [] });
expectAddError('rendition without URI rejected', 'bad3', { ...mainSource(), renditions: [{ width: 320, height: 180, bitrate: 250000, codec: 'avc1.64000d' }] });
expectAddError('rendition without codec rejected', 'bad4', { ...mainSource(), renditions: [{ width: 320, height: 180, bitrate: 250000, codec: '', uri: 'a.m3u8' }] });
expectAddError('audio without audioUri rejected', 'bad5', { ...mainSource(), audioUri: null });
expectAddError('bad audio metadata rejected', 'bad6', { ...mainSource(), audio: { codec: '', sampleRate: 48000, channels: 2 } });

// createStream derives the ladder from the source metadata.
const handle = server.createStream({ id: 'demo', sourceId: 'main', title: 'Demo' });
check('createStream returns a handle', handle.id === 'demo' && handle.mainSourceId === 'main');
const listed = server.getStreams()[0];
check('stream info ladder comes from the main source', listed.attributes.renditions.length === 2 && listed.attributes.renditions[0].height === 180 && listed.attributes.renditions[1].height === 360 && listed.attributes.renditions[1].codec === 'avc1.64001e', JSON.stringify(listed.attributes.renditions));
check('stream info video track is the top rendition', listed.attributes.video.width === 640 && listed.attributes.video.height === 360);
try {
  server.createStream({ id: 'x', sourceId: 'nope' });
  check('unknown source rejected', false);
} catch (err) {
  check('unknown source rejected', /Unknown source/.test(err.message));
}

const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
ws.binaryType = 'arraybuffer';
const state = { infos: [], plans: [], errors: [], binary: 0 };
ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
ws.onmessage = (ev) => {
  if (typeof ev.data !== 'string') {
    state.binary++;
    return;
  }
  const msg = JSON.parse(ev.data);
  if (msg.type === 'info') state.infos.push(msg.info);
  if (msg.type === 'plan') state.plans.push(msg.info);
  if (msg.type === 'error') state.errors.push(msg);
};
const info = await waitUntil(() => state.infos[0], 'initial info');
check('info lists only the main source when no interrupt is planned', info.attributes.sources.length === 1 && info.attributes.sources[0].id === 'main');

// Quality selection is client-side now: the server has no selectRendition message.
ws.send(JSON.stringify({ type: 'selectRendition', index: 0 }));
await waitUntil(() => state.errors.find((e) => e.code === 'not_implemented'), 'selectRendition rejected');
check('selectRendition is not a server message (local quality switch)', true);

// A plan with an insert lists the clip source with its own ladder URLs.
ws.send(JSON.stringify({ type: 'progress', time: 0, paused: false, buffered: 2 }));
ws.send(JSON.stringify({ type: 'schedule', schedule: { scope: 'session', replace: true, instructions: [{ type: 'insert', at: 1, sourceId: 'clip', in: 0, out: 2 }] } }));
const plan = await waitUntil(() => state.plans.find((p) => p.attributes.epoch === 2), 'plan epoch 2');
const clip = plan.attributes.sources.find((s) => s.id === 'clip');
check('plan lists the clip source with its HLS rendition and audio URIs', clip?.kind === 'hls' && clip.renditions.length === 1 && clip.renditions[0].index === 0 && clip.renditions[0].uri.endsWith('/clip/180p/index.m3u8') && clip.audioUri.endsWith('/clip/audio/index.m3u8'), JSON.stringify(clip));
check('no media frames on the WebSocket', state.binary === 0, `binary=${state.binary}`);
await sleep(200);
check('only the expected error was returned', state.errors.length === 1 && state.errors[0].code === 'not_implemented', JSON.stringify(state.errors));

ws.close();
await server.close();
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
