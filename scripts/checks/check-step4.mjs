// Step 4 check: interrupt engine and mid-stream plan updates (controller only).
// The server plans where interrupts land and announces plan changes; media
// fetching and placement are client-side (covered by the browser checks).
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
server.addSource('main', mainSource({ duration: 40 }));
server.addSource('clip', clipSource({ duration: 6 }));
server.createStream({ id: 'demo', sourceId: 'main' });

function openSession() {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  const state = { playhead: 0, paused: false, buffered: 0 };
  const messages = [];
  const infos = [];
  const plans = [];
  const interrupts = [];
  const errors = [];
  let progressTimer = null;
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
    ws.send(JSON.stringify({ type: 'progress', time: 0, paused: false, buffered: 0 }));
    progressTimer = setInterval(
      () => ws.send(JSON.stringify({ type: 'progress', time: state.playhead, paused: state.paused, buffered: state.buffered })),
      100,
    );
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') return;
    const msg = JSON.parse(ev.data);
    messages.push(msg);
    if (msg.type === 'info') infos.push(msg.info);
    if (msg.type === 'plan') plans.push(msg.info);
    if (msg.type === 'interrupt') interrupts.push(msg.interrupt);
    if (msg.type === 'error') errors.push(msg);
  };
  return {
    ws, state, messages, infos, plans, interrupts, errors,
    send(msg) {
      ws.send(JSON.stringify(msg));
    },
    close() {
      if (progressTimer) clearInterval(progressTimer);
      ws.close();
    },
  };
}

let s1 = null;
let s2 = null;
try {
  // ================= Session 1: late insert, then future mute =================
  s1 = openSession();
  await waitUntil(() => s1.ws.readyState === 1, 's1 ws open');
  const info1 = await waitUntil(() => s1.infos[0], 's1 initial info');
  check('initial info has one main piece and no interrupts', info1.timeline.length === 1 && info1.interrupts.length === 0);
  s1.state.buffered = 12;
  await sleep(150);

  // Insert at 5 is behind the 12 s buffer frontier: it must move to the frontier.
  s1.send({
    type: 'schedule',
    schedule: { scope: 'session', replace: true, instructions: [{ type: 'insert', at: 5, sourceId: 'clip', in: 0, out: 2 }] },
  });
  const plan2 = await waitUntil(() => s1.plans.find((p) => p.attributes.epoch === 2), 's1 plan epoch 2');
  check('late interrupt sends plan message, not a reset info', s1.infos.length === 1 && !!plan2);
  check('late insert grows duration by 2 s', plan2 && Math.abs(plan2.attributes.duration - 42) < 0.05, plan2 && plan2.attributes.duration.toFixed(3));
  const insertPiece = plan2?.timeline.find((p) => p.kind === 'insert');
  check(
    'late insert moved from 5 s to the buffer frontier (~12 s)',
    insertPiece && insertPiece.start >= 11.95 && insertPiece.start <= 12.05,
    insertPiece && `start=${insertPiece.start.toFixed(3)}`,
  );
  const insertInt = s1.interrupts.find((i) => i.instruction.type === 'insert');
  check('late insert interrupt outputTime is the frontier', insertInt && Math.abs(insertInt.outputTime - insertPiece.start) < 0.02 && insertInt.status === 'active', insertInt && `status=${insertInt.status} outputTime=${insertInt.outputTime}`);
  check(
    'plan info keeps the timeline continuous',
    plan2 &&
      plan2.timeline.length === 3 &&
      Math.abs(plan2.timeline[0].end - plan2.timeline[1].start) < 0.02 &&
      Math.abs(plan2.timeline[1].end - plan2.timeline[2].start) < 0.02 &&
      Math.abs(plan2.timeline[2].in - plan2.timeline[0].end) < 0.02,
  );
  check('plan info startTime is the buffer frontier', Math.abs(plan2.attributes.startTime - 12) < 0.05, `startTime=${plan2.attributes.startTime}`);

  // Move the buffer frontier forward, then add a future instruction.
  s1.state.playhead = 13;
  s1.state.buffered = 16;
  await sleep(150);
  s1.send({
    type: 'schedule',
    schedule: { scope: 'session', replace: false, instructions: [{ type: 'mute', track: 'audio', sourceId: 'main', from: 30, to: 32 }] },
  });
  const plan3 = await waitUntil(() => s1.plans.find((p) => p.attributes.epoch === 3), 's1 plan epoch 3');
  const muteInt = plan3?.interrupts.find((i) => i.instruction.type === 'mute' && i.instruction.track === 'audio');
  // Main time 30 maps to output 32 because of the 2 s insert at main 12.
  check('future instruction keeps its scheduled main time 30', muteInt && Math.abs(muteInt.instruction.from - 30) < 0.02, muteInt && `from=${muteInt?.instruction.from}`);
  check('future mute maps to output 32..34', muteInt && Math.abs(muteInt.outputTime - 32) < 0.02 && plan3.mutes.some((m) => m.track === 'audio' && Math.abs(m.start - 32) < 0.02 && Math.abs(m.end - 34) < 0.02), muteInt && `outputTime=${muteInt?.outputTime}`);
  check('plan update keeps earlier insert in timeline', plan3 && plan3.timeline.length === 3 && Math.abs(plan3.attributes.duration - 42) < 0.05);

  // ================= Session 2: late cut + late mute, cancel, stream rule =================
  s2 = openSession();
  await waitUntil(() => s2.infos[0], 's2 initial info');
  s2.state.buffered = 12;
  await sleep(150);
  s2.send({
    type: 'schedule',
    schedule: {
      scope: 'session',
      replace: true,
      instructions: [
        { type: 'cut', track: 'video', sourceId: 'main', at: 2, duration: 2, with: { sourceId: 'clip', in: 0 } },
        { type: 'mute', track: 'audio', sourceId: 'main', from: 5, to: 7 },
      ],
    },
  });
  const s2plan2 = await waitUntil(() => s2.plans.find((p) => p.attributes.epoch === 2), 's2 plan epoch 2');
  const cutInt = s2.interrupts.find((i) => i.instruction.type === 'cut');
  const cutStart = cutInt ? cutInt.outputTime : NaN;
  check('late cut moved to the buffer frontier (~12 s)', cutStart >= 11.95 && cutStart <= 12.05, `outputTime=${cutStart}`);
  check('late cut keeps duration and one timeline piece', s2plan2 && Math.abs(s2plan2.attributes.duration - 40) < 0.05 && s2plan2.timeline.length === 1);
  const muteAudioInt = s2plan2?.interrupts.find((i) => i.instruction.type === 'mute' && i.instruction.track === 'audio');
  check(
    'late mute audio moved to the frontier and kept its 2 s length',
    muteAudioInt &&
      s2plan2.mutes.some((m) => m.track === 'audio' && Math.abs(m.start - cutStart) < 0.03 && Math.abs(m.end - (cutStart + 2)) < 0.03),
    s2plan2 && JSON.stringify(s2plan2.mutes),
  );
  check('cut interrupt status is active', cutInt && cutInt.status === 'active', cutInt && `status=${cutInt?.status}`);

  // Future instruction, then cancel it before it starts (mid-stream plan update).
  s2.send({
    type: 'schedule',
    schedule: { scope: 'session', replace: false, instructions: [{ type: 'mute', track: 'video', sourceId: 'main', from: 30, to: 32 }] },
  });
  const s2plan3 = await waitUntil(() => s2.plans.find((p) => p.attributes.epoch === 3), 's2 plan epoch 3');
  const futureMute = s2plan3?.interrupts.find((i) => i.instruction.type === 'mute' && i.instruction.track === 'video');
  check('future mute video stays at 30', futureMute && Math.abs(futureMute.outputTime - 30) < 0.02, futureMute && `outputTime=${futureMute?.outputTime}`);
  s2.send({ type: 'cancelInstruction', id: futureMute.id });
  const s2plan4 = await waitUntil(() => s2.plans.find((p) => p.attributes.epoch === 4), 's2 plan epoch 4');
  check(
    'cancel mid-stream removes future mute without reset',
    s2plan4 && !s2plan4.interrupts.some((i) => i.id === futureMute.id) && !s2plan4.mutes.some((m) => Math.abs(m.start - 30) < 0.02),
  );
  check('cancel sends cancelled interrupt', s2.interrupts.some((i) => i.id === futureMute.id && i.status === 'cancelled'));

  // Stream-level rule while playing: plan update, future outputTime.
  const rule = server.addVideoInterrupt('demo', { type: 'mute', track: 'audio', sourceId: 'main', from: 30, to: 32 });
  const s2plan5 = await waitUntil(() => s2.plans.find((p) => p.attributes.epoch === 5), 's2 plan epoch 5');
  check(
    'video rule mid-stream appears in plan info with outputTime 30',
    s2plan5 &&
      s2plan5.interrupts.some((i) => i.id === rule.id && i.scope === 'video' && Math.abs(i.outputTime - 30) < 0.02) &&
      s2plan5.mutes.some((m) => m.track === 'audio' && Math.abs(m.start - 30) < 0.02 && Math.abs(m.end - 32) < 0.02),
    s2plan5 && JSON.stringify(s2plan5.mutes),
  );
  const removed = server.removeVideoInterrupt('demo', rule.id);
  const s2plan6 = await waitUntil(() => s2.plans.find((p) => p.attributes.epoch === 6), 's2 plan epoch 6');
  check('removeVideoInterrupt mid-stream clears rule', removed && s2plan6 && !s2plan6.mutes.some((m) => Math.abs(m.start - 30) < 0.02));

  // Invalid instructions are still rejected.
  const errorsBefore = s2.errors.length;
  s2.send({
    type: 'schedule',
    schedule: { scope: 'session', replace: false, instructions: [{ type: 'mute', track: 'audio', sourceId: 'main', from: 5, to: 5 }] },
  });
  await sleep(300);
  check('invalid instruction returns error', s2.errors.length === errorsBefore + 1 && s2.errors[s2.errors.length - 1].code === 'invalid_instruction');

  check('no unexpected errors', s1.errors.length === 0 && s2.errors.length === 1, `s1=${JSON.stringify(s1.errors)} s2=${JSON.stringify(s2.errors)}`);
} catch (err) {
  console.error('check failed with exception:', err);
  failures++;
} finally {
  s1?.close();
  s2?.close();
  await server.close();
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
