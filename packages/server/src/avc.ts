/**
 * H.264 helpers.
 *
 * ffmpeg writes raw Annex B bytes (start codes 00 00 01 / 00 00 00 01).
 * We encode with `aud=1`, so every access unit starts with an AUD NAL (type 9).
 * One access unit = one video packet. With `-bf 0` decode order equals
 * presentation order.
 */

const NAL_AUD = 9;
const NAL_IDR = 5;
const NAL_SPS = 7;
const NAL_PPS = 8;

export interface AccessUnit {
  /** Annex B bytes of the access unit, including its AUD and SPS/PPS when present. */
  data: Uint8Array;
  keyframe: boolean;
}

/** Length of the start code at `pos` (3 or 4), or 0 when there is none. */
function startCodeLength(buf: Uint8Array, pos: number): number {
  if (pos + 3 <= buf.length && buf[pos] === 0 && buf[pos + 1] === 0 && buf[pos + 2] === 1) return 3;
  if (pos + 4 <= buf.length && buf[pos] === 0 && buf[pos + 1] === 0 && buf[pos + 2] === 0 && buf[pos + 3] === 1) return 4;
  return 0;
}

/** Position of the next start code at or after `from`, or -1. */
function findStartCode(buf: Uint8Array, from: number): number {
  for (let i = from; i + 3 <= buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) return i;
      if (i + 4 <= buf.length && buf[i + 2] === 0 && buf[i + 3] === 1) return i;
    }
  }
  return -1;
}

/**
 * Stateful Annex B splitter. Feed chunks with push(); it returns the access
 * units that are complete. Call flush() at end of stream.
 */
export class AnnexBSplitter {
  private buf: Buffer = Buffer.alloc(0);
  private current: Buffer[] = [];
  private keyframe = false;

  push(chunk: Uint8Array): AccessUnit[] {
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk]);
    return this.parse(false);
  }

  flush(): AccessUnit[] {
    return this.parse(true);
  }

  private parse(eof: boolean): AccessUnit[] {
    const out: AccessUnit[] = [];

    for (;;) {
      const first = findStartCode(this.buf, 0);
      if (first === -1) {
        // No NAL boundary yet. Keep the last 3 bytes (a start code may be
        // split across chunks) and drop anything before it.
        if (this.buf.length > 3) this.buf = this.buf.subarray(this.buf.length - 3);
        break;
      }
      if (first > 0) this.buf = this.buf.subarray(first);

      const scLen = startCodeLength(this.buf, 0);
      const next = findStartCode(this.buf, scLen);
      if (next === -1 && !eof) break; // This NAL is not complete yet.

      const end = next === -1 ? this.buf.length : next;
      const type = this.buf[scLen]! & 0x1f;

      // An AUD starts a new access unit. Emit the one before it first.
      if (type === NAL_AUD) {
        this.emit(out);
        this.keyframe = false;
      }
      if (type === NAL_IDR) this.keyframe = true;

      this.current.push(this.buf.subarray(0, end));
      this.buf = this.buf.subarray(end);

      if (eof && next === -1) break;
    }

    if (eof) {
      this.emit(out);
      this.buf = Buffer.alloc(0);
    }
    return out;
  }

  private emit(out: AccessUnit[]): void {
    if (this.current.length === 0) return;
    out.push({ data: Buffer.concat(this.current), keyframe: this.keyframe });
    this.current = [];
    this.keyframe = false;
  }
}

/** Pull the first SPS and PPS NAL payloads out of an Annex B access unit. */
export function extractParameterSets(unit: Uint8Array): { sps?: Uint8Array; pps?: Uint8Array } {
  let sps: Uint8Array | undefined;
  let pps: Uint8Array | undefined;
  let pos = 0;
  while (pos < unit.length) {
    const scLen = startCodeLength(unit, pos);
    if (scLen === 0) {
      pos++;
      continue;
    }
    const start = pos + scLen;
    const next = findStartCode(unit, start);
    const end = next === -1 ? unit.length : next;
    const type = unit[start]! & 0x1f;
    if (type === NAL_SPS && !sps) sps = unit.subarray(start, end);
    if (type === NAL_PPS && !pps) pps = unit.subarray(start, end);
    if (sps && pps) break;
    pos = end;
  }
  return { sps, pps };
}

/** Build an AVCDecoderConfigurationRecord (avcC) from SPS and PPS NAL payloads. */
export function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(11 + sps.length + pps.length);
  let o = 0;
  out[o++] = 1; // configurationVersion
  out[o++] = sps[1] ?? 0x42; // AVCProfileIndication
  out[o++] = sps[2] ?? 0x00; // profile_compatibility
  out[o++] = sps[3] ?? 0x1e; // AVCLevelIndication
  out[o++] = 0xff; // 111111 + lengthSizeMinusOne = 3 (4-byte NAL lengths)
  out[o++] = 0xe1; // 111 + numOfSequenceParameterSets = 1
  out[o++] = (sps.length >> 8) & 0xff;
  out[o++] = sps.length & 0xff;
  out.set(sps, o);
  o += sps.length;
  out[o++] = 1; // numOfPictureParameterSets
  out[o++] = (pps.length >> 8) & 0xff;
  out[o++] = pps.length & 0xff;
  out.set(pps, o);
  return out;
}

/** Codec string in the form used by WebCodecs, e.g. "avc1.64001e". */
export function avcCodecString(sps: Uint8Array): string {
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  return `avc1.${hex(sps[1] ?? 0x42)}${hex(sps[2] ?? 0x00)}${hex(sps[3] ?? 0x1e)}`;
}
