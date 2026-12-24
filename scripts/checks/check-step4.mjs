// Step 4 check: interrupt engine and mid-stream plan updates.
import { fileURLToPath } from 'node:url';
import { createYumeServer } from '@yume-stream/server';
import { readPacket, PacketTrack, PacketFlags, PROTOCOL_VERSION } from '@yume-stream/protocol';

process.chdir(fileURLToPath(new URL('../..', import.meta.url)));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(label, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${label}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}

const server = await createYumeServer({ port: 0 });
await server.addSource('main', 'media/test4.mp4', { label: 'Test video' });
await server.addSource('clip', 'media/clip.mp4', { label: 'Insert clip' });
await server.createStream({
  id: 'demo',
  sourceId: 'main',
  renditions: [{ height: 180, videoBitrate: '250k' }],
  gopSeconds: 2,
});

function openSession(label) {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  ws.binaryType = 'arraybuffer';
  const state = { playhead: 0, paused: false };
  const messages = [];
  const infos = [];
  const plans = [];
  const interrupts = [];
  const errors = [];
  const video = [];
  const audio = [];
  const videoConfigs = [];
  const audioConfigs = [];
  let progressTimer = null;
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
    ws.send(JSON.stringify({ type: 'progress', time: 0, paused: false }));
    progressTimer = setInterval(
      () => ws.send(JSON.stringify({ type: 'progress', time: state.playhead, paused: state.paused })),
      150,
    );
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      const msg = JSON.parse(ev.data);
      messages.push(msg);
      if (msg.type === 'info') infos.push(msg.info);
      if (msg.type === 'plan') plans.push(msg.info);
      if (msg.type === 'interrupt') interrupts.push(msg.interrupt);
      if (msg.type === 'error') errors.push(msg);
      return;
    }
    const { header } = readPacket(new Uint8Array(ev.data));
    const cfg = (header.flags & PacketFlags.Config) !== 0;
    const key = (header.flags & PacketFlags.Keyframe) !== 0;
    if (header.track === PacketTrack.Video) {
      if (cfg) videoConfigs.push({ epoch: header.epoch, ts: header.timestampUs });
      else video.push({ epoch: header.epoch, ts: header.timestampUs, dur: header.durationUs, key });
    } else if (cfg) {
      audioConfigs.push({ epoch: header.epoch, ts: header.timestampUs });
    } else {
      audio.push({ epoch: header.epoch, ts: header.timestampUs, dur: header.durationUs });
    }
  };
  return {
    ws, state, messages, infos, plans, interrupts, errors, video, audio, videoConfigs, audioConfigs,
    close() {
      if (progressTimer) clearInterval(progressTimer);
      ws.close();
    },
  };
}

async function waitUntil(fn, label, timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = fn();
    if (value) return value;
    await sleep(50);
  }
  console.log(`TIMEOUT waiting for ${label}`);
  failures++;
  return null;
}

let s1 = null;
let s2 = null;
try {
  // ================= Session 1: late insert, then future mute =================
  s1 = openSession('s1');
  await waitUntil(() => s1.ws.readyState === 1, 's1 ws open', 5000);
  const info1 = await waitUntil(() => s1.infos[0], 's1 initial info');
  check('initial info has one main piece and no interrupts', info1.timeline.length === 1 && info1.interrupts.length === 0);
  await waitUntil(() => s1.video.some((p) => p.epoch === 1 && p.ts >= 11_900_000), 's1 initial lead to 12s', 30000);
  check('initial lead filled with info (reset) messages only', s1.plans.length === 0 && s1.infos.length === 1);

  // Insert at 5 is behind the 12 s send frontier: it must move to the frontier.
  s1.ws.send(JSON.stringify({
    type: 'schedule',
    schedule: { scope: 'session', replace: true, instructions: [{ type: 'insert', at: 5, sourceId: 'clip', in: 0, out: 2 }] },
  }));
  const plan2 = await waitUntil(() => s1.plans.find((p) => p.attributes.epoch === 2), 's1 plan epoch 2');
  check('late interrupt sends plan message, not a reset info', s1.infos.length === 1 && !!plan2);
  check('late insert grows duration by 2 s', plan2 && Math.abs(plan2.attributes.duration - 41.775) < 0.05, plan2 && plan2.attributes.duration.toFixed(3));
  const insertPiece = plan2?.timeline.find((p) => p.kind === 'insert');
  check(
    'late insert moved from 5 s to the send frontier (~12 s)',
    insertPiece && insertPiece.start >= 11.7 && insertPiece.start <= 12.35,
    insertPiece && `start=${insertPiece.start.toFixed(3)}`,
  );
  const insertInt = s1.interrupts.find((i) => i.instruction.type === 'insert');
  check('late insert interrupt outputTime is the frontier', insertInt && Math.abs(insertInt.outputTime - insertPiece.start) < 0.02 && insertInt.status === 'scheduled', insertInt && `outputTime=${insertInt.outputTime}`);
  check(
    'plan info keeps the timeline continuous',
    plan2 &&
      plan2.timeline.length === 3 &&
      Math.abs(plan2.timeline[0].end - plan2.timeline[1].start) < 0.02 &&
      Math.abs(plan2.timeline[1].end - plan2.timeline[2].start) < 0.02 &&
      Math.abs(plan2.timeline[2].in - plan2.timeline[0].end) < 0.02,
  );

  // Move the playhead forward so the new pump sends past the insert.
  s1.state.playhead = Math.ceil(insertPiece.start);
  await waitUntil(
    () =>
      s1.video.some((p) => p.epoch === 2 && p.ts >= (insertPiece.end + 0.5) * 1_000_000) &&
      s1.audio.some((p) => p.epoch === 2 && p.ts >= (insertPiece.end + 0.5) * 1_000_000),
    's1 epoch 2 audio and video past insert',
    30000,
  );
  const v2 = s1.video.filter((p) => p.epoch === 2).sort((a, b) => a.ts - b.ts);
  check('epoch 2 resumes at the frontier (no rewind)', v2.length > 0 && v2[0].ts >= insertPiece.start * 1e6 - 80_000, v2[0] && `first=${(v2[0].ts / 1e6).toFixed(2)}`);
  const cfg2 = s1.videoConfigs.filter((c) => c.epoch === 2).map((c) => c.ts);
  check(
    'insert sends video config at clip start and main return',
    cfg2.some((ts) => Math.abs(ts - insertPiece.start * 1e6) < 80_000) &&
      cfg2.some((ts) => Math.abs(ts - insertPiece.end * 1e6) < 80_000),
    `configs=${cfg2.map((t) => (t / 1e6).toFixed(2)).join(',')}`,
  );
  const a2 = s1.audio.filter((p) => p.epoch === 2);
  check('insert audio covers the inserted clip range', a2.some((p) => p.ts >= insertPiece.start * 1e6 && p.ts < insertPiece.end * 1e6));

  // Future mute at 30..32: stays at 30 (not moved to the frontier).
  s1.ws.send(JSON.stringify({
    type: 'schedule',
    schedule: { scope: 'session', replace: false, instructions: [{ type: 'mute', track: 'audio', sourceId: 'main', from: 30, to: 32 }] },
  }));
  const plan3 = await waitUntil(() => s1.plans.find((p) => p.attributes.epoch === 3), 's1 plan epoch 3');
  const muteInt = plan3?.interrupts.find((i) => i.instruction.type === 'mute' && i.instruction.track === 'audio');
  // Main time 30 maps to output 32 because of the 2 s insert at main 12.
  check('future instruction keeps its scheduled main time 30', muteInt && Math.abs(muteInt.instruction.from - 30) < 0.02, muteInt && `from=${muteInt?.instruction.from}`);
  check('future mute maps to output 32..34', muteInt && Math.abs(muteInt.outputTime - 32) < 0.02 && plan3.mutes.some((m) => m.track === 'audio' && Math.abs(m.start - 32) < 0.02 && Math.abs(m.end - 34) < 0.02), muteInt && `outputTime=${muteInt?.outputTime}`);
  check('plan update keeps earlier insert in timeline', plan3 && plan3.timeline.length === 3 && Math.abs(plan3.attributes.duration - 41.775) < 0.05);
  s1.state.playhead = 29;
  await waitUntil(
    () =>
      s1.audio.some((p) => p.epoch === 3 && p.ts >= 34_400_000) &&
      s1.video.some((p) => p.epoch === 3 && p.ts >= 34_400_000),
    's1 epoch 3 audio and video past 34s',
    30000,
  );
  const a3 = s1.audio.filter((p) => p.epoch === 3);
  check(
    'future mute audio has no audio packets in output 32..34',
    !a3.some((p) => p.ts >= 32_000_000 && p.ts < 33_999_000),
    `near=${a3.filter((p) => p.ts >= 31_900_000 && p.ts <= 34_100_000).map((p) => (p.ts / 1e6).toFixed(2)).join(',')}`,
  );
  check('audio config resumes at output 34', s1.audioConfigs.some((c) => c.epoch === 3 && Math.abs(c.ts - 34_000_000) < 60_000));
  check('future mute keeps video in output 32..34', s1.video.some((p) => p.epoch === 3 && p.ts >= 32_000_000 && p.ts < 34_000_000));

  // ================= Session 2: late cut + late mute, cancel, stream rule =================
  s2 = openSession('s2');
  await waitUntil(() => s2.ws.readyState === 1, 's2 ws open', 5000);
  await waitUntil(() => s2.infos[0], 's2 initial info');
  await waitUntil(() => s2.video.some((p) => p.epoch === 1 && p.ts >= 11_900_000), 's2 initial lead to 12s', 30000);
  s2.ws.send(JSON.stringify({
    type: 'schedule',
    schedule: {
      scope: 'session',
      replace: true,
      instructions: [
        { type: 'cut', track: 'video', sourceId: 'main', at: 2, duration: 2, with: { sourceId: 'clip', in: 0 } },
        { type: 'mute', track: 'audio', sourceId: 'main', from: 5, to: 7 },
      ],
    },
  }));
  const s2plan2 = await waitUntil(() => s2.plans.find((p) => p.attributes.epoch === 2), 's2 plan epoch 2');
  const cutInt = s2.interrupts.find((i) => i.instruction.type === 'cut');
  const cutStart = cutInt ? cutInt.outputTime : NaN;
  check('late cut moved to the send frontier (~12 s)', cutStart >= 11.7 && cutStart <= 12.35, `outputTime=${cutStart}`);
  check('late cut keeps duration and one timeline piece', s2plan2 && Math.abs(s2plan2.attributes.duration - 39.775) < 0.05 && s2plan2.timeline.length === 1);
  const muteAudioInt = s2plan2?.interrupts.find((i) => i.instruction.type === 'mute' && i.instruction.track === 'audio');
  check(
    'late mute audio moved to the frontier and kept its 2 s length',
    muteAudioInt &&
      s2plan2.mutes.some((m) => m.track === 'audio' && Math.abs(m.start - cutStart) < 0.03 && Math.abs(m.end - (cutStart + 2)) < 0.03),
    s2plan2 && JSON.stringify(s2plan2.mutes),
  );
  check('cut interrupt status is scheduled', cutInt && cutInt.status === 'scheduled');

  s2.state.playhead = Math.ceil(cutStart);
  await waitUntil(
    () =>
      s2.video.some((p) => p.epoch === 2 && p.ts >= (cutStart + 2.5) * 1_000_000) &&
      s2.audio.some((p) => p.epoch === 2 && p.ts >= (cutStart + 2.5) * 1_000_000),
    's2 epoch 2 audio and video past cut',
    30000,
  );
  const s2cfg = s2.videoConfigs.filter((c) => c.epoch === 2).map((c) => c.ts);
  check(
    'cut sends video config at cut start (clip) and cut end (main)',
    s2cfg.some((ts) => Math.abs(ts - cutStart * 1e6) < 80_000) &&
      s2cfg.some((ts) => Math.abs(ts - (cutStart + 2) * 1e6) < 80_000),
    `configs=${s2cfg.map((t) => (t / 1e6).toFixed(2)).join(',')}`,
  );
  check('cut video is keyframed at cut start', s2.video.some((p) => p.epoch === 2 && p.key && Math.abs(p.ts - cutStart * 1e6) < 80_000));
  const s2a = s2.audio.filter((p) => p.epoch === 2);
  check(
    'cut keeps video over cut range and muted audio is absent',
    s2.video.some((p) => p.epoch === 2 && p.ts >= (cutStart + 0.1) * 1e6 && p.ts < (cutStart + 1.9) * 1e6) &&
      !s2a.some((p) => p.ts >= (cutStart + 0.01) * 1e6 && p.ts < (cutStart + 1.99) * 1e6),
    `audio near=${s2a.filter((p) => p.ts >= (cutStart - 0.1) * 1e6 && p.ts <= (cutStart + 2.1) * 1e6).map((p) => (p.ts / 1e6).toFixed(2)).join(',')}`,
  );
  check('audio resumes at cut end', s2.audioConfigs.some((c) => c.epoch === 2 && Math.abs(c.ts - (cutStart + 2) * 1e6) < 80_000));

  // Future instruction, then cancel it before it starts (mid-stream plan update).
  s2.ws.send(JSON.stringify({
    type: 'schedule',
    schedule: { scope: 'session', replace: false, instructions: [{ type: 'mute', track: 'video', sourceId: 'main', from: 30, to: 32 }] },
  }));
  const s2plan3 = await waitUntil(() => s2.plans.find((p) => p.attributes.epoch === 3), 's2 plan epoch 3');
  const futureMute = s2plan3?.interrupts.find((i) => i.instruction.type === 'mute' && i.instruction.track === 'video');
  check('future mute video stays at 30', futureMute && Math.abs(futureMute.outputTime - 30) < 0.02, futureMute && `outputTime=${futureMute?.outputTime}`);
  s2.ws.send(JSON.stringify({ type: 'cancelInstruction', id: futureMute.id }));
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
  s2.ws.send(JSON.stringify({
    type: 'schedule',
    schedule: { scope: 'session', replace: false, instructions: [{ type: 'mute', track: 'audio', sourceId: 'main', from: 5, to: 5 }] },
  }));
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
