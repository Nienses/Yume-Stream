// Buffer frontier flow check: progress reports (time, paused, buffered) drive
// where late instructions land and where a plan update starts.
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
server.createStream({ id: 'demo', sourceId: 'main' });

function openSession() {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  const state = { infos: [], plans: [], interrupts: [], errors: [] };
  ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return;
    const msg = JSON.parse(ev.data);
    if (msg.type === 'info') state.infos.push(msg.info);
    if (msg.type === 'plan') state.plans.push(msg.info);
    if (msg.type === 'interrupt') state.interrupts.push(msg.interrupt);
    if (msg.type === 'error') state.errors.push(msg);
  };
  const send = (msg) => ws.send(JSON.stringify(msg));
  return { ws, state, send };
}

// Session 1: buffered 4 s, paused -> late insert at 1 moves to 4.
const s1 = openSession();
const info = await waitUntil(() => s1.state.infos[0], 's1 info');
check('initial info starts at 0 with no interrupts', info.attributes.startTime === 0 && info.interrupts.length === 0);
s1.send({ type: 'progress', time: 0, paused: true, buffered: 4 });
await sleep(100);
s1.send({ type: 'schedule', schedule: { scope: 'session', replace: true, instructions: [{ type: 'insert', at: 1, sourceId: 'clip', in: 0, out: 2 }] } });
const p1 = await waitUntil(() => s1.state.plans.find((p) => p.attributes.epoch === 2), 's1 plan epoch 2');
const ins1 = p1.interrupts.find((i) => i.instruction.type === 'insert');
check('paused session: late insert moves to the buffered frontier 4 s', ins1 && Math.abs(ins1.outputTime - 4) < 0.01 && Math.abs(ins1.instruction.at - 4) < 0.01, `outputTime=${ins1?.outputTime}`);
check('plan startTime = reported buffered end (4 s), not the playhead (0 s)', p1.attributes.startTime === 4, `startTime=${p1.attributes.startTime}`);
check('plan keeps info reset count at 1', s1.state.infos.length === 1);

// Session 2: simple mute, no insert.
const s2 = openSession();
await waitUntil(() => s2.state.infos[0], 's2 info');
s2.send({ type: 'progress', time: 0, paused: false, buffered: 5 });
await sleep(100);
s2.send({ type: 'schedule', schedule: { scope: 'session', replace: false, instructions: [{ type: 'mute', track: 'audio', sourceId: 'main', from: 1, to: 2 }] } });
const p2 = await waitUntil(() => s2.state.plans.find((p) => p.attributes.epoch === 2), 's2 plan epoch 2');
const mute2 = p2.interrupts.find((i) => i.instruction.type === 'mute' && i.instruction.track === 'audio');
check('playing session: late mute moves to frontier 5 s, keeps 1 s length', mute2 && Math.abs(mute2.outputTime - 5) < 0.01 && Math.abs(mute2.instruction.from - 5) < 0.01 && Math.abs(mute2.instruction.to - 6) < 0.01, `from=${mute2?.instruction.from} to=${mute2?.instruction.to}`);
check('plan mutes span 5..6 s', p2.mutes.some((m) => m.track === 'audio' && Math.abs(m.start - 5) < 0.01 && Math.abs(m.end - 6) < 0.01), JSON.stringify(p2.mutes));
check('plan startTime = buffered frontier 5 s', p2.attributes.startTime === 5, `startTime=${p2.attributes.startTime}`);

// Paused at 0.5 s with only 2 s buffered: a future mute at 3 keeps its time
// and the plan applies from the buffer frontier (2 s).
s2.send({ type: 'progress', time: 0.5, paused: true, buffered: 2 });
await sleep(100);
s2.send({ type: 'schedule', schedule: { scope: 'session', replace: false, instructions: [{ type: 'mute', track: 'video', sourceId: 'main', from: 3, to: 4 }] } });
const p3 = await waitUntil(() => s2.state.plans.find((p) => p.attributes.epoch === 3), 's2 plan epoch 3');
const mute3 = p3.interrupts.find((i) => i.instruction.type === 'mute' && i.instruction.track === 'video');
check('future mute stays at 3 s when ahead of the frontier', mute3 && Math.abs(mute3.outputTime - 3) < 0.01 && Math.abs(mute3.instruction.from - 3) < 0.01, `outputTime=${mute3?.outputTime}`);
check('plan startTime follows the buffered end after a trim (2 s)', p3.attributes.startTime === 2, `startTime=${p3.attributes.startTime}`);
check('both mutes are in the new plan', p3.mutes.length === 2 && p3.mutes.some((m) => m.track === 'video' && Math.abs(m.start - 3) < 0.01 && Math.abs(m.end - 4) < 0.01), JSON.stringify(p3.mutes));
check('no errors', s1.state.errors.length === 0 && s2.state.errors.length === 0, JSON.stringify([...s1.state.errors, ...s2.state.errors]));

s1.ws.close();
s2.ws.close();
await server.close();
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
