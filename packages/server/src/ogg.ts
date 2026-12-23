/**
 * Minimal Ogg reader for the Opus stream written by ffmpeg (`-f ogg`).
 *
 * ffmpeg's Ogg Opus output starts with two header packets (OpusHead,
 * OpusTags). Everything after that is one Opus packet per Ogg packet.
 * We keep OpusHead as the decoder description and skip OpusTags.
 */

export interface OggOpusPacket {
  data: Uint8Array;
  /** Duration in samples at 48 kHz, read from the Opus TOC byte. */
  samples: number;
}

const OPUS_FRAME_MS_SILK = [10, 20, 40, 60];
const OPUS_FRAME_MS_HYBRID = [10, 20];
const OPUS_FRAME_MS_CELT = [2.5, 5, 10, 20];

/** Duration of one Opus packet in samples at 48 kHz (from the TOC byte). */
export function opusPacketSamples(packet: Uint8Array): number {
  const toc = packet[0] ?? 0;
  const config = toc >> 3;
  const code = toc & 0x03;

  let frameMs: number;
  if (config < 12) frameMs = OPUS_FRAME_MS_SILK[config & 3]!;
  else if (config < 16) frameMs = OPUS_FRAME_MS_HYBRID[config & 1]!;
  else frameMs = OPUS_FRAME_MS_CELT[config & 3]!;

  let frames: number;
  if (code === 0) frames = 1;
  else if (code === 1) frames = 2;
  else if (code === 2) frames = 2;
  else frames = packet[1] !== undefined ? packet[1] & 0x3f : 1;

  return Math.round(frameMs * 48 * frames);
}

export class OggOpusReader {
  private buffer: Buffer = Buffer.alloc(0);
  private packetParts: Buffer[] = [];
  private packetOpen = false;
  private headerCount = 0;
  private opusHead: Uint8Array | null = null;
  private lastGranule: number | null = null;

  get description(): Uint8Array | null {
    return this.opusHead;
  }

  /**
   * Granule position of the last page seen so far: total PCM samples in the
   * stream including the pre-skip. Null until a page with a valid granule
   * arrives (the OpusHead page has granule 0).
   */
  get granule(): number | null {
    return this.lastGranule;
  }

  /** Pre-skip samples from the OpusHead (decoder delay at the stream start). */
  get preSkip(): number {
    const head = this.opusHead;
    if (!head || head.length < 12) return 0;
    return head[10]! | (head[11]! << 8);
  }

  push(chunk: Uint8Array): OggOpusPacket[] {
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    const out: OggOpusPacket[] = [];

    for (;;) {
      if (this.buffer.length < 27) break;
      if (this.buffer.toString('latin1', 0, 4) !== 'OggS') {
        throw new Error('Bad Ogg stream: missing OggS capture pattern');
      }
      const segments = this.buffer[26]!;
      if (this.buffer.length < 27 + segments) break;
      let bodyLength = 0;
      for (let i = 0; i < segments; i++) bodyLength += this.buffer[27 + i]!;
      const pageLength = 27 + segments + bodyLength;
      if (this.buffer.length < pageLength) break;

      // Granule position: -1 (all bits set) means no packet finishes on the page.
      const granule = this.buffer.readBigInt64LE(6);
      if (granule >= 0n) this.lastGranule = Number(granule);

      const continuation = (this.buffer[5]! & 0x01) !== 0;
      if (!continuation) {
        this.packetParts = [];
        this.packetOpen = false;
      }

      let offset = 27 + segments;
      for (let i = 0; i < segments; i++) {
        const lace = this.buffer[27 + i]!;
        const part = this.buffer.subarray(offset, offset + lace);
        offset += lace;
        this.packetParts.push(part);
        this.packetOpen = true;
        if (lace < 255) {
          const packet = Buffer.concat(this.packetParts);
          this.packetParts = [];
          this.packetOpen = false;
          const result = this.handlePacket(packet);
          if (result) out.push(result);
        }
      }

      this.buffer = this.buffer.subarray(pageLength);
    }

    return out;
  }

  private handlePacket(packet: Buffer): OggOpusPacket | null {
    this.headerCount++;
    if (this.headerCount === 1) {
      this.opusHead = new Uint8Array(packet);
      return null;
    }
    if (this.headerCount === 2) {
      return null; // OpusTags
    }
    const data = new Uint8Array(packet);
    return { data, samples: opusPacketSamples(data) };
  }
}
