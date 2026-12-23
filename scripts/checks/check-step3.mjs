// Step 3 check: ladder, rendition switch, shared cache and seek epoch.
import { fileURLToPath } from 'node:url';
import { createYumeServer } from '@yume-stream/server';
import { readPacket, PacketTrack, PacketFlags, PROTOCOL_VERSION } from '@yume-stream/protocol';

process.chdir(fileURLToPath(new URL('../..', import.meta.url)));

const server = await createYumeServer({ port: 0 });
await server.addSource('main', 'media/test.mp4', { label: 'Test video' });
await server.createStream({
  id: 'demo',
  sourceId: 'main',
  renditions: [
    { height: 240, videoBitrate: '400k' },
    { height: 360, videoBitrate: '800k' },
  ],
});
console.log('renditions:', JSON.stringify(server.getStreams()[0].attributes.renditions));

const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
ws.binaryType = 'arraybuffer';

const info = { epochs: [], ends: 0, errors: [] };
const videoCfg = []; // { epoch, rendition, ts }
const audioCfg = []; // { epoch, ts }
const video = []; // { epoch, rendition, ts, key }
const audio = []; // { epoch, ts }
let switched = false;
let second = false;

ws.onopen = () => {
  ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
};
ws.onmessage = (ev) => {
  if (typeof ev.data === 'string') {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'info') {
      info.epochs.push(msg.info.attributes.epoch);
      console.log(`info epoch=${msg.info.attributes.epoch} start=${msg.info.attributes.startTime} renditions=${msg.info.attributes.renditions.length} video=${msg.info.attributes.video.width}x${msg.info.attributes.video.height} codec=${msg.info.attributes.video.codec}`);
    } else if (msg.type === 'end') {
      info.ends++;
      console.log('end epoch', msg.epoch, 'video packets', video.length, 'audio packets', audio.length);
      if (info.ends === 1 && !second) {
        // Second: seek after a manual quality selection; the new epoch must keep rendition 0.
        second = true;
        ws.send(JSON.stringify({ type: 'seek', time: 2 }));
      }
    } else if (msg.type === 'error') {
      info.errors.push(msg);
      console.log('ERROR', msg);
    }
    return;
  }
  const { header, payload } = readPacket(new Uint8Array(ev.data));
  const isCfg = (header.flags & PacketFlags.Config) !== 0;
  const isKey = (header.flags & PacketFlags.Keyframe) !== 0;
  if (header.track === PacketTrack.Video) {
    if (isCfg) {
      videoCfg.push({ epoch: header.epoch, rendition: header.rendition, ts: header.timestampUs, bytes: payload.byteLength });
      console.log(`video cfg epoch=${header.epoch} rendition=${header.rendition} ts=${header.timestampUs} bytes=${payload.byteLength}`);
    } else {
      video.push({ epoch: header.epoch, rendition: header.rendition, ts: header.timestampUs, key: isKey, dur: header.durationUs });
      if (!switched && header.epoch === 1 && video.length === 10) {
        switched = true;
        ws.send(JSON.stringify({ type: 'selectRendition', index: 0, time: 1 }));
      }
    }
  } else {
    if (isCfg) {
      audioCfg.push({ epoch: header.epoch, ts: header.timestampUs, bytes: payload.byteLength });
      console.log(`audio cfg epoch=${header.epoch} ts=${header.timestampUs} bytes=${payload.byteLength}`);
    } else {
      audio.push({ epoch: header.epoch, ts: header.timestampUs, dur: header.durationUs });
    }
  }
};
ws.onerror = () => {
  info.errors.push('ws error');
  finish();
};

let done = false;
async function finish() {
  if (done) return;
  done = true;
  ws.close();
  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  };

  const e1Video = video.filter((p) => p.epoch === 1);
  const e1Audio = audio.filter((p) => p.epoch === 1);
  const firstCfg = videoCfg[0];
  const switchCfg = videoCfg.find((c) => c.epoch === 1 && c.rendition === 0);
  check('renditions count 2', server.getStreams()[0].attributes.renditions.length === 2);
  check('info has epoch 1 and 2', info.epochs[0] === 1 && info.epochs[1] === 2, JSON.stringify(info.epochs));
  check('default rendition is highest (1)', firstCfg?.rendition === 1, `first cfg rendition=${firstCfg?.rendition}`);
  check('rendition 0 config arrives at switch time 1.0s', switchCfg?.ts === 1_000_000, `ts=${switchCfg?.ts}`);
  const e1AudioCfg = audioCfg.filter((c) => c.epoch === 1);
  const cfgGrid = e1AudioCfg.length > 1 && e1AudioCfg.every((c, i) => c.ts === i * 2_000_000);
  check('audio config at every 2s segment start', cfgGrid, JSON.stringify(e1AudioCfg.map((c) => c.ts)));
  const r0 = e1Video.filter((p) => p.rendition === 0);
  const r0AtSwitch = r0.find((p) => p.ts === 1_000_000);
  check('rendition 0 starts with keyframe at 1.0s', r0AtSwitch?.key === true, JSON.stringify(r0AtSwitch));
  const r0Frames = Array.from(new Set(r0.map((p) => p.ts))).sort((a, b) => a - b);
  const contiguous = r0Frames.every((ts, i) => i === 0 || ts > r0Frames[i - 1]);
  check('rendition 0 covers 1.0s..end without duplicates', contiguous && r0Frames[0] === 1_000_000 && r0Frames[r0Frames.length - 1] >= 5_966_666, `frames=${r0Frames.length} last=${r0Frames[r0Frames.length - 1]}`);
  // Every segment starts with an IDR; segments meet on the 2s GOP grid (1s switch, 2s, 4s).
  const keyTs = r0.filter((p) => p.key).map((p) => p.ts / 1_000_000);
  check('rendition 0 keyframes on segment grid', JSON.stringify(keyTs) === JSON.stringify([1, 2, 4]), JSON.stringify(keyTs));
  const audioTs = Array.from(new Set(e1Audio.map((p) => p.ts))).sort((a, b) => a - b);
  const audioContig = audioTs.every((ts, i) => i === 0 || ts === audioTs[i - 1] + 20000);
  check('audio timeline continuous (20ms steps)', audioContig && audioTs[0] === 0 && audioTs[audioTs.length - 1] === 6_000_000, `count=${audioTs.length} first=${audioTs[0]} last=${audioTs[audioTs.length - 1]}`);
  const e2Video = video.filter((p) => p.epoch === 2);
  const e2Cfg = videoCfg.find((c) => c.epoch === 2);
  check('seek epoch 2 keeps selected rendition 0', e2Cfg?.rendition === 0 && e2Video.length > 0 && e2Video.every((p) => p.rendition === 0), `cfg=${e2Cfg?.rendition} packets=${e2Video.length}`);
  check('epoch 2 starts at 2.0s', e2Video[0]?.ts === 2_000_000 && e2Video[0]?.key === true, `first=${e2Video[0]?.ts}`);
  check('no errors', info.errors.length === 0, JSON.stringify(info.errors));

  await server.close();
  const failed = checks.filter((c) => !c.ok).length;
  console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}
setTimeout(() => {
  console.log('timeout');
  finish();
}, 15000);
