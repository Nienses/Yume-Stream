// Server core check: hello, info, seek, end, packet counts and codec configs.
import { fileURLToPath } from 'node:url';
import { createYumeServer } from '@yume-stream/server';
import { readPacket, PacketTrack, PacketFlags, PROTOCOL_VERSION } from '@yume-stream/protocol';

process.chdir(fileURLToPath(new URL('../..', import.meta.url)));

const server = await createYumeServer({ port: 0 });
await server.addSource('main', 'media/test.mp4', { label: 'Test video' });
await server.createStream({ id: 'demo', sourceId: 'main', title: 'Demo' });
console.log('server on', server.port);
console.log('getStreams:', JSON.stringify(server.getStreams()[0].attributes));

const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
ws.binaryType = 'arraybuffer';

const stats = { text: [], video: 0, audio: 0, videoCfg: 0, audioCfg: 0, keyframes: 0, epochs: new Set(), firstVideoTs: null, lastVideoTs: null, lastVideoDur: 0, lastAudioTs: null, errors: [], audioCfgBytes: null, videoCfgBytes: null, ended: false };
let seeked = false;

ws.onopen = () => {
  ws.send(JSON.stringify({ type: 'hello', protocol: PROTOCOL_VERSION, streamId: 'demo' }));
};
ws.onmessage = (ev) => {
  if (typeof ev.data === 'string') {
    const msg = JSON.parse(ev.data);
    stats.text.push(msg.type + (msg.info ? ` epoch=${msg.info.attributes.epoch} start=${msg.info.attributes.startTime}` : ''));
    if (msg.type === 'error') stats.errors.push(msg);
    if (msg.type === 'end') {
      stats.ended = true;
      finish();
    }
  } else {
    const { header, payload } = readPacket(new Uint8Array(ev.data));
    stats.epochs.add(header.epoch);
    const isCfg = (header.flags & PacketFlags.Config) !== 0;
    const isKey = (header.flags & PacketFlags.Keyframe) !== 0;
    if (header.track === PacketTrack.Video) {
      if (isCfg) { stats.videoCfg++; stats.videoCfgBytes = payload.byteLength; }
      else {
        stats.video++;
        if (isKey) stats.keyframes++;
        if (stats.firstVideoTs === null) stats.firstVideoTs = header.timestampUs;
        stats.lastVideoTs = header.timestampUs;
        stats.lastVideoDur = header.durationUs;
        if (header.epoch === 1 && stats.video === 20 && !seeked) {
          seeked = true;
          ws.send(JSON.stringify({ type: 'seek', time: 3 }));
        }
      }
    } else {
      if (isCfg) { stats.audioCfg++; stats.audioCfgBytes = payload.byteLength; }
      else { stats.audio++; stats.lastAudioTs = header.timestampUs; }
    }
  }
};
ws.onerror = () => { if (!done) { stats.errors.push('ws error'); finish(); } };

let done = false;
async function finish() {
  if (done) return;
  done = true;
  ws.close();
  console.log('text messages:', stats.text.join(', '));
  console.log('epochs:', [...stats.epochs]);
  console.log('video packets:', stats.video, 'keyframes:', stats.keyframes, 'configs:', stats.videoCfg, 'avcC bytes:', stats.videoCfgBytes);
  console.log('audio packets:', stats.audio, 'configs:', stats.audioCfg, 'OpusHead bytes:', stats.audioCfgBytes);
  console.log('first video ts(us):', stats.firstVideoTs, 'last video ts(us):', stats.lastVideoTs, 'last dur:', stats.lastVideoDur, 'last audio ts:', stats.lastAudioTs);
  console.log('errors:', stats.errors.length ? stats.errors : 'none');
  await server.close();
  process.exit(stats.errors.length ? 1 : 0);
}
setTimeout(() => { console.log('timeout'); finish(); }, 15000);
