/**
 * Binary media packet format.
 *
 * Control messages travel as JSON text frames on the WebSocket.
 * Media packets travel as binary frames: a fixed 32-byte header,
 * then the encoded payload (H.264 Annex B access unit or an Opus packet).
 *
 * Header layout (little-endian):
 *
 * | offset | size | field                                   |
 * |--------|------|-----------------------------------------|
 * | 0      | 1    | version (1)                             |
 * | 1      | 1    | flags (see PacketFlags)                 |
 * | 2      | 2    | track (see PacketTrack)                 |
 * | 4      | 4    | epoch (uint32)                          |
 * | 8      | 2    | rendition index (uint16)                |
 * | 10     | 2    | reserved (0)                            |
 * | 12     | 8    | presentation time in microseconds (u64) |
 * | 20     | 4    | duration in microseconds (u32)          |
 * | 24     | 4    | payload length in bytes (u32)           |
 * | 28     | 4    | reserved (0)                            |
 */

export const PACKET_VERSION = 1;
export const PACKET_HEADER_SIZE = 32;

export const PacketTrack = {
  Video: 1,
  Audio: 2,
} as const;

export type PacketTrack = (typeof PacketTrack)[keyof typeof PacketTrack];

export const PacketFlags = {
  /** Video: payload is an IDR keyframe. Audio: payload starts a new decode point. */
  Keyframe: 1 << 0,
  /** Decoder configuration (avcC record for video, OpusHead for audio). */
  Config: 1 << 1,
} as const;

export interface PacketHeader {
  version: number;
  flags: number;
  track: PacketTrack;
  epoch: number;
  rendition: number;
  /** Presentation time on the effective timeline, in microseconds. */
  timestampUs: number;
  /** Packet duration in microseconds. */
  durationUs: number;
  payloadLength: number;
}

export function encodePacketHeader(
  header: PacketHeader,
  target: Uint8Array = new Uint8Array(PACKET_HEADER_SIZE),
): Uint8Array {
  if (target.byteLength !== PACKET_HEADER_SIZE) {
    throw new RangeError(`Packet header buffer must be ${PACKET_HEADER_SIZE} bytes`);
  }
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  view.setUint8(0, header.version);
  view.setUint8(1, header.flags);
  view.setUint16(2, header.track, true);
  view.setUint32(4, header.epoch, true);
  view.setUint16(8, header.rendition, true);
  view.setUint16(10, 0, true);
  view.setBigUint64(12, BigInt(Math.max(0, Math.round(header.timestampUs))), true);
  view.setUint32(20, Math.max(0, Math.round(header.durationUs)), true);
  view.setUint32(24, header.payloadLength, true);
  view.setUint32(28, 0, true);
  return target;
}

/** Decode a packet header from the start of `data`. */
export function decodePacketHeader(data: Uint8Array): PacketHeader {
  if (data.byteLength < PACKET_HEADER_SIZE) {
    throw new RangeError('Packet is shorter than the header');
  }
  const view = new DataView(data.buffer, data.byteOffset, PACKET_HEADER_SIZE);
  return {
    version: view.getUint8(0),
    flags: view.getUint8(1),
    track: view.getUint16(2, true) as PacketTrack,
    epoch: view.getUint32(4, true),
    rendition: view.getUint16(8, true),
    timestampUs: Number(view.getBigUint64(12, true)),
    durationUs: view.getUint32(20, true),
    payloadLength: view.getUint32(24, true),
  };
}

/** Split a binary WebSocket frame into header and payload. */
export function readPacket(frame: Uint8Array): { header: PacketHeader; payload: Uint8Array } {
  const header = decodePacketHeader(frame);
  const end = PACKET_HEADER_SIZE + header.payloadLength;
  if (frame.byteLength < end) {
    throw new RangeError('Packet payload is shorter than announced');
  }
  return { header, payload: frame.subarray(PACKET_HEADER_SIZE, end) };
}

/** Build a full binary frame from a header and payload. */
export function writePacket(header: Omit<PacketHeader, 'payloadLength'>, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(PACKET_HEADER_SIZE + payload.byteLength);
  encodePacketHeader({ ...header, payloadLength: payload.byteLength }, frame.subarray(0, PACKET_HEADER_SIZE));
  frame.set(payload, PACKET_HEADER_SIZE);
  return frame;
}
