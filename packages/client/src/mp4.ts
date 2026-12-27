/**
 * Minimal fMP4 (CMAF) demuxer for the client.
 *
 * Parses the init segment (avcC video config, esds/AudioSpecificConfig audio
 * config) and media segments (moof + mdat: sample tables, decode times,
 * sample data). Enough for what the Yume-Stream packager and common HLS
 * fMP4 packagers write; it ignores boxes it does not need.
 */

export interface Mp4VideoInit {
  kind: 'video';
  trackId: number;
  timescale: number;
  codec: string;
  /** avcC box payload (AVCDecoderConfigurationRecord). */
  avcC: Uint8Array;
  /** SPS/PPS NAL units from avcC, added in-band before keyframes (Annex-B input). */
  parameterSets: Uint8Array[];
  width: number;
  height: number;
}

export interface Mp4AudioInit {
  kind: 'audio';
  trackId: number;
  timescale: number;
  codec: string;
  /** AudioSpecificConfig (from esds), used as the WebCodecs description. */
  audioSpecificConfig: Uint8Array;
  sampleRate: number;
  channels: number;
}

export interface Mp4Init {
  video: Mp4VideoInit | null;
  audio: Mp4AudioInit | null;
  /** Default sample values from mvex/trex, keyed by track id. */
  trex: Map<number, { duration: number; size: number; flags: number }>;
}

/** One demuxed sample in source media time (microseconds). */
export interface Mp4Sample {
  /** Video: Annex-B access unit. Audio: one raw AAC access unit. */
  data: Uint8Array;
  /** Presentation time in microseconds. */
  timestampUs: number;
  durationUs: number;
  keyframe: boolean;
}

export interface DemuxedSegment {
  video: Mp4Sample[];
  audio: Mp4Sample[];
}

const textDecoder = new TextDecoder();
const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function u16(b: Uint8Array, o: number): number {
  return (b[o]! << 8) | b[o + 1]!;
}

function u32(b: Uint8Array, o: number): number {
  return ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;
}

function i32(b: Uint8Array, o: number): number {
  return (b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!;
}

function u64(b: Uint8Array, o: number): number {
  return u32(b, o) * 0x1_0000_0000 + u32(b, o + 4);
}

interface Box {
  type: string;
  /** Offset of the box start (size field). */
  start: number;
  /** Offset of the box payload (after size + type [+ 8 for largesize]). */
  content: number;
  end: number;
}

function readBoxes(b: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let o = start;
  while (o + 8 <= end) {
    let size = u32(b, o);
    const type = textDecoder.decode(b.subarray(o + 4, o + 8));
    let header = 8;
    if (size === 1) {
      if (o + 16 > end) break;
      size = u64(b, o + 8);
      header = 16;
    } else if (size === 0) {
      size = end - o;
    }
    if (size < header || o + size > end) break;
    boxes.push({ type, start: o, content: o + header, end: o + size });
    o += size;
  }
  return boxes;
}

function findBox(b: Uint8Array, start: number, end: number, type: string): Box | null {
  for (const box of readBoxes(b, start, end)) {
    if (box.type === type) return box;
  }
  return null;
}

/** Walk nested containers down a path like ['moov', 'trak', 'mdia', ...]. */
function findPath(b: Uint8Array, start: number, end: number, path: string[]): Box | null {
  let s = start;
  let e = end;
  let found: Box | null = null;
  for (const type of path) {
    found = findBox(b, s, e, type);
    if (!found) return null;
    s = found.content;
    e = found.end;
  }
  return found;
}

function readDescriptorHeader(b: Uint8Array, o: number): { tag: number; length: number; content: number } {
  const tag = b[o]!;
  let p = o + 1;
  let length = 0;
  for (let i = 0; i < 4; i++) {
    const byte = b[p++]!;
    length = (length << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) break;
  }
  return { tag, length, content: p };
}

/** Find the AudioSpecificConfig (descriptor tag 5) inside an esds box payload. */
function findAudioSpecificConfig(esdsContent: number, b: Uint8Array, end: number): Uint8Array | null {
  // esds is a full box: 4 bytes version/flags.
  let p = esdsContent + 4;
  const visit = (from: number, to: number): Uint8Array | null => {
    let o = from;
    while (o < to) {
      const header = readDescriptorHeader(b, o);
      const contentStart = header.content;
      const contentEnd = Math.min(to, contentStart + header.length);
      if (header.tag === 5) return b.slice(contentStart, contentEnd);
      if (header.tag === 3) {
        // ES_Descriptor: ES_ID (2), flags (1), optional fields, then descriptors.
        let p2 = contentStart + 2;
        const flags = b[p2++]!;
        if (flags & 0x80) p2 += 2; // streamDependenceFlag
        if (flags & 0x40) p2 += 1 + b[p2]!; // URL_Flag
        if (flags & 0x20) p2 += 2; // OCRstreamFlag
        const nested = visit(p2, contentEnd);
        if (nested) return nested;
      } else if (header.tag === 4) {
        // DecoderConfigDescriptor: objectType (1), streamType (1), bufferSize (3), maxBitrate (4), avgBitrate (4).
        const nested = visit(contentStart + 13, contentEnd);
        if (nested) return nested;
      }
      if (contentEnd <= o) break;
      o = contentEnd;
    }
    return null;
  };
  return visit(p, end);
}

function parseAudioSpecificConfig(asc: Uint8Array): { objectType: number; sampleRate: number; channels: number } {
  let bit = 0;
  const read = (count: number): number => {
    let value = 0;
    for (let i = 0; i < count; i++) {
      const byte = asc[bit >> 3] ?? 0;
      const b = (byte >> (7 - (bit & 7))) & 1;
      value = (value << 1) | b;
      bit++;
    }
    return value;
  };
  let objectType = read(5);
  if (objectType === 31) objectType = 32 + read(6);
  const freqIndex = read(4);
  let sampleRate = AAC_SAMPLE_RATES[freqIndex] ?? 0;
  if (freqIndex === 15) sampleRate = read(24);
  const channelConfig = read(4);
  const channels = channelConfig === 7 ? 8 : channelConfig === 0 ? 0 : channelConfig;
  return { objectType, sampleRate, channels };
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, '0');
}

function parseStsd(
  b: Uint8Array,
  moov: Uint8Array,
  stsdContent: number,
  stsdEnd: number,
  handler: 'vide' | 'soun',
): { avcC?: Uint8Array; asc?: Uint8Array; width?: number; height?: number } | null {
  void moov;
  const entries = readBoxes(b, stsdContent + 8, stsdEnd);
  for (const entry of entries) {
    if (handler === 'vide') {
      if (entry.type !== 'avc1' && entry.type !== 'avc3') continue;
      const avcC = findBox(b, entry.content + 78, entry.end, 'avcC');
      if (!avcC) continue;
      return {
        avcC: b.slice(avcC.content, avcC.end),
        width: u16(b, entry.content + 24),
        height: u16(b, entry.content + 26),
      };
    }
    if (entry.type !== 'mp4a') continue;
    const esds = findBox(b, entry.content + 28, entry.end, 'esds');
    if (!esds) continue;
    const asc = findAudioSpecificConfig(esds.content, b, esds.end);
    if (!asc) continue;
    return { asc };
  }
  return null;
}

/** Parse an fMP4 init segment (ftyp + moov). */
export function parseInit(bytes: Uint8Array): Mp4Init {
  const init: Mp4Init = { video: null, audio: null, trex: new Map() };
  const top = readBoxes(bytes, 0, bytes.length);
  for (const box of top) {
    if (box.type !== 'moov') continue;
    for (const child of readBoxes(bytes, box.content, box.end)) {
      if (child.type === 'mvex') {
        for (const trex of readBoxes(bytes, child.content, child.end)) {
          if (trex.type !== 'trex') continue;
          const trackId = u32(bytes, trex.content + 4);
          init.trex.set(trackId, {
            duration: u32(bytes, trex.content + 12),
            size: u32(bytes, trex.content + 16),
            flags: u32(bytes, trex.content + 20),
          });
        }
        continue;
      }
      if (child.type !== 'trak') continue;
      let trackId = 0;
      let tkhdWidth = 0;
      let tkhdHeight = 0;
      let timescale = 0;
      let handler = '';
      let stsdContent = 0;
      let stsdEnd = 0;
      for (const trakChild of readBoxes(bytes, child.content, child.end)) {
        if (trakChild.type === 'tkhd') {
          const version = bytes[trakChild.content]!;
          const off = version === 1 ? 88 : 76;
          trackId = u32(bytes, trakChild.content + (version === 1 ? 20 : 12));
          tkhdWidth = u32(bytes, trakChild.content + off) / 65536;
          tkhdHeight = u32(bytes, trakChild.content + off + 4) / 65536;
        } else if (trakChild.type === 'mdia') {
          for (const mdiaChild of readBoxes(bytes, trakChild.content, trakChild.end)) {
            if (mdiaChild.type === 'mdhd') {
              const version = bytes[mdiaChild.content]!;
              timescale = u32(bytes, mdiaChild.content + (version === 1 ? 20 : 12));
            } else if (mdiaChild.type === 'hdlr') {
              handler = textDecoder.decode(bytes.subarray(mdiaChild.content + 8, mdiaChild.content + 12));
            } else if (mdiaChild.type === 'minf') {
              const stbl = findBox(bytes, mdiaChild.content, mdiaChild.end, 'stbl');
              if (stbl) {
                const stsd = findBox(bytes, stbl.content, stbl.end, 'stsd');
                if (stsd) {
                  stsdContent = stsd.content;
                  stsdEnd = stsd.end;
                }
              }
            }
          }
        }
      }
      if (!timescale || !stsdContent) continue;
      if (handler === 'vide' && !init.video) {
        const info = parseStsd(bytes, bytes, stsdContent, stsdEnd, 'vide');
        if (info?.avcC) {
          const avcC = info.avcC;
          const codec = `avc1.${hex2(avcC[1] ?? 0)}${hex2(avcC[2] ?? 0)}${hex2(avcC[3] ?? 0)}`;
          init.video = {
            kind: 'video',
            trackId,
            timescale,
            codec,
            avcC,
            parameterSets: avcParameterSets(avcC),
            width: info.width || Math.round(tkhdWidth),
            height: info.height || Math.round(tkhdHeight),
          };
        }
      } else if (handler === 'soun' && !init.audio) {
        const info = parseStsd(bytes, bytes, stsdContent, stsdEnd, 'soun');
        if (info?.asc) {
          const cfg = parseAudioSpecificConfig(info.asc);
          init.audio = {
            kind: 'audio',
            trackId,
            timescale,
            codec: `mp4a.40.${cfg.objectType}`,
            audioSpecificConfig: info.asc,
            sampleRate: cfg.sampleRate || timescale,
            channels: cfg.channels,
          };
        }
      }
    }
  }
  return init;
}

/** SPS/PPS NAL units from an AVCDecoderConfigurationRecord. */
function avcParameterSets(avcC: Uint8Array): Uint8Array[] {
  const sets: Uint8Array[] = [];
  if (avcC.length < 7) return sets;
  let o = 5;
  const numSps = avcC[o++]! & 0x1f;
  for (let i = 0; i < numSps; i++) {
    if (o + 2 > avcC.length) return sets;
    const len = u16(avcC, o);
    o += 2;
    if (o + len > avcC.length) return sets;
    sets.push(avcC.slice(o, o + len));
    o += len;
  }
  if (o >= avcC.length) return sets;
  const numPps = avcC[o++]!;
  for (let i = 0; i < numPps; i++) {
    if (o + 2 > avcC.length) return sets;
    const len = u16(avcC, o);
    o += 2;
    if (o + len > avcC.length) return sets;
    sets.push(avcC.slice(o, o + len));
    o += len;
  }
  return sets;
}

/** Convert length-prefixed (AVCC) NAL units to Annex-B and detect an IDR. */
function avccToAnnexB(
  sample: Uint8Array,
  parameterSets?: Uint8Array[],
): { data: Uint8Array; keyframe: boolean } {
  let total = 0;
  let keyframe = false;
  let o = 0;
  while (o + 4 <= sample.length) {
    const len = u32(sample, o);
    o += 4;
    if (len === 0 || o + len > sample.length) break;
    const nalType = sample[o]! & 0x1f;
    if (nalType === 5) keyframe = true;
    total += 4 + len;
    o += len;
  }
  let prefix = 0;
  if (keyframe && parameterSets) {
    for (const set of parameterSets) prefix += 4 + set.length;
  }
  const out = new Uint8Array(prefix + total);
  let dst = 0;
  if (keyframe && parameterSets) {
    for (const set of parameterSets) {
      out[dst++] = 0;
      out[dst++] = 0;
      out[dst++] = 0;
      out[dst++] = 1;
      out.set(set, dst);
      dst += set.length;
    }
  }
  let src = 0;
  while (src + 4 <= sample.length) {
    const len = u32(sample, src);
    src += 4;
    if (len === 0 || src + len > sample.length) break;
    out[dst++] = 0;
    out[dst++] = 0;
    out[dst++] = 0;
    out[dst++] = 1;
    out.set(sample.subarray(src, src + len), dst);
    dst += len;
    src += len;
  }
  return { data: out, keyframe };
}

interface Trun {
  flags: number;
  sampleCount: number;
  dataOffset: number | undefined;
  firstSampleFlags: number | undefined;
  durations: number[] | undefined;
  sizes: number[] | undefined;
  sampleFlags: number[] | undefined;
  cto: number[] | undefined;
}

function parseTrun(b: Uint8Array, box: Box): Trun {
  const version = b[box.content]!;
  const flags = u32(b, box.content) & 0xffffff;
  const sampleCount = u32(b, box.content + 4);
  let o = box.content + 8;
  const dataOffset = flags & 0x1 ? i32(b, o) : undefined;
  if (flags & 0x1) o += 4;
  const firstSampleFlags = flags & 0x4 ? u32(b, o) : undefined;
  if (flags & 0x4) o += 4;
  const durations: number[] = [];
  const sizes: number[] = [];
  const sampleFlags: number[] = [];
  const cto: number[] = [];
  for (let i = 0; i < sampleCount; i++) {
    if (flags & 0x100) {
      durations.push(u32(b, o));
      o += 4;
    }
    if (flags & 0x200) {
      sizes.push(u32(b, o));
      o += 4;
    }
    if (flags & 0x400) {
      sampleFlags.push(u32(b, o));
      o += 4;
    }
    if (flags & 0x800) {
      cto.push(version === 0 ? u32(b, o) : i32(b, o));
      o += 4;
    }
  }
  return {
    flags,
    sampleCount,
    dataOffset,
    firstSampleFlags,
    durations: flags & 0x100 ? durations : undefined,
    sizes: flags & 0x200 ? sizes : undefined,
    sampleFlags: flags & 0x400 ? sampleFlags : undefined,
    cto: flags & 0x800 ? cto : undefined,
  };
}

/**
 * Demux one fMP4 media segment (moof + mdat) with the matching init segment.
 * Timestamps are in source media time (microseconds). Video samples are
 * Annex-B; audio samples are raw AAC access units.
 */
export function demuxSegment(bytes: Uint8Array, init: Mp4Init): DemuxedSegment {
  const result: DemuxedSegment = { video: [], audio: [] };
  const top = readBoxes(bytes, 0, bytes.length);
  for (const moof of top) {
    if (moof.type !== 'moof') continue;
    for (const traf of readBoxes(bytes, moof.content, moof.end)) {
      if (traf.type !== 'traf') continue;
      let trackId = 0;
      let tfhdFlags = 0;
      let baseDataOffset = 0;
      let defaultDuration: number | undefined;
      let defaultSize: number | undefined;
      let defaultFlags: number | undefined;
      let baseDecodeTime = 0;
      const truns: Trun[] = [];
      for (const child of readBoxes(bytes, traf.content, traf.end)) {
        const b = bytes;
        if (child.type === 'tfhd') {
          tfhdFlags = u32(b, child.content) & 0xffffff;
          trackId = u32(b, child.content + 4);
          let o = child.content + 8;
          if (tfhdFlags & 0x1) {
            baseDataOffset = u64(b, o);
            o += 8;
          }
          if (tfhdFlags & 0x2) o += 4; // sampleDescriptionIndex
          if (tfhdFlags & 0x8) {
            defaultDuration = u32(b, o);
            o += 4;
          }
          if (tfhdFlags & 0x10) {
            defaultSize = u32(b, o);
            o += 4;
          }
          if (tfhdFlags & 0x20) {
            defaultFlags = u32(b, o);
            o += 4;
          }
        } else if (child.type === 'tfdt') {
          const version = b[child.content]!;
          baseDecodeTime = version === 1 ? u64(b, child.content + 4) : u32(b, child.content + 4);
        } else if (child.type === 'trun') {
          truns.push(parseTrun(b, child));
        }
      }
      const isVideo = init.video !== null && trackId === init.video.trackId;
      const isAudio = init.audio !== null && trackId === init.audio.trackId;
      if (!isVideo && !isAudio) continue;
      const track = isVideo ? init.video! : init.audio!;
      const trex = init.trex.get(trackId);
      // Base for trun data offsets: base-data-offset when given, otherwise
      // the moof start (default-base-is-moof, as in ffmpeg output).
      const base = tfhdFlags & 0x1 ? baseDataOffset : moof.start;
      let nextDataOffset = base;
      let dts = baseDecodeTime;
      for (const trun of truns) {
        let dataOffset = trun.dataOffset !== undefined ? base + trun.dataOffset : nextDataOffset;
        for (let i = 0; i < trun.sampleCount; i++) {
          const duration =
            trun.durations?.[i] ?? defaultDuration ?? trex?.duration ?? 0;
          const size = trun.sizes?.[i] ?? defaultSize ?? trex?.size ?? 0;
          const flags =
            i === 0 && trun.firstSampleFlags !== undefined
              ? trun.firstSampleFlags
              : trun.sampleFlags?.[i] ?? defaultFlags ?? trex?.flags ?? 0;
          void flags;
          const cto = trun.cto?.[i] ?? 0;
          const sampleBytes = bytes.subarray(dataOffset, dataOffset + size);
          dataOffset += size;
          if (size > 0) {
            const tsUs = Math.round(((dts + cto) * 1_000_000) / track.timescale);
            const durationUs = Math.round((duration * 1_000_000) / track.timescale);
            if (isVideo) {
              const { data, keyframe } = avccToAnnexB(sampleBytes, init.video!.parameterSets);
              result.video.push({ data, timestampUs: tsUs, durationUs, keyframe });
            } else {
              result.audio.push({ data: sampleBytes.slice(), timestampUs: tsUs, durationUs, keyframe: true });
            }
          }
          dts += duration;
          nextDataOffset = dataOffset;
        }
      }
    }
  }
  return result;
}
