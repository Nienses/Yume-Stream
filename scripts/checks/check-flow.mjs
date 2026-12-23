// Flow control check: progress leads (paused 1.5 s, playing) and end message.
import { fileURLToPath } from 'node:url';
import { createYumeServer } from '@yume-stream/server';
import { readPacket, PROTOCOL_VERSION } from '@yume-stream/protocol';

process.chdir(fileURLToPath(new URL('../..', import.meta.url)));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
ws.binaryType = 'arraybuffer';
let maxEndUs = 0;
let ended = 0;
const send = (msg) => ws.send(JSON.stringify(msg));

ws.onopen = () => {
  send({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' });
  send({ type: 'progress', time: 0, paused: true });
};
ws.onmessage = (ev) => {
  if (typeof ev.data === 'string') {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'end') ended++;
    return;
  }
  const { header } = readPacket(new Uint8Array(ev.data));
  const endUs = header.timestampUs + header.durationUs;
  if (endUs > maxEndUs) maxEndUs = endUs;
};

await sleep(2000);
const phase1 = maxEndUs / 1e6;
send({ type: 'progress', time: 3, paused: false });
await sleep(2500);
const phase2 = maxEndUs / 1e6;
const ok1 = phase1 <= 1.6 && phase1 >= 1.4;
const ok2 = phase2 >= 5.9 && ended === 1;
console.log(`${ok1 ? 'PASS' : 'FAIL'} paused at 0: media stops after the 1.5s lead — ${phase1.toFixed(2)}s`);
console.log(`${ok2 ? 'PASS' : 'FAIL'} playhead at 3s (playing): media follows to the end and end arrives — ${phase2.toFixed(2)}s, end=${ended}`);
ws.close();
await server.close();
process.exit(ok1 && ok2 ? 0 : 1);
