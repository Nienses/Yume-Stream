/**
 * Minimal WebSocket server connection (RFC 6455), built on Node's http upgrade.
 * Text frames carry JSON control messages; binary frames carry media packets.
 * Client-to-server frames must be masked; server-to-client frames are not.
 */

import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_INCOMING_BYTES = 1 << 20; // Control messages are small; 1 MiB is plenty.

const OPCODE = {
  Continuation: 0x0,
  Text: 0x1,
  Binary: 0x2,
  Close: 0x8,
  Ping: 0x9,
  Pong: 0xa,
} as const;

export interface WsHandlers {
  onText?: (text: string) => void;
  onBinary?: (data: Uint8Array) => void;
  onClose?: () => void;
  onDrain?: () => void;
}

function buildFrame(opcode: number, payload: Uint8Array): Buffer {
  const length = payload.byteLength;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

export class WsConnection {
  private readonly socket: Duplex;
  private readonly handlers: WsHandlers;
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private fragmentSize = 0;
  private closeSent = false;
  private isClosed = false;

  constructor(socket: Duplex, handlers: WsHandlers) {
    this.socket = socket;
    this.handlers = handlers;

    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('drain', () => this.handlers.onDrain?.());
    socket.on('error', () => this.finish());
    socket.on('close', () => this.finish());
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /** Bytes waiting in the socket send buffer. */
  bufferedAmount(): number {
    return this.socket.writableLength;
  }

  sendText(text: string): void {
    this.write(buildFrame(OPCODE.Text, Buffer.from(text, 'utf8')));
  }

  sendBinary(data: Uint8Array): void {
    this.write(buildFrame(OPCODE.Binary, data));
  }

  close(code = 1000, reason = ''): void {
    if (this.closeSent) return;
    this.closeSent = true;
    const reasonBytes = Buffer.from(reason, 'utf8');
    const payload = Buffer.allocUnsafe(2 + reasonBytes.byteLength);
    payload.writeUInt16BE(code, 0);
    reasonBytes.copy(payload, 2);
    this.write(buildFrame(OPCODE.Close, payload));
    this.socket.end();
  }

  private write(frame: Buffer): void {
    if (this.isClosed || this.closeSent) return;
    this.socket.write(frame);
  }

  private finish(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.handlers.onClose?.();
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    for (;;) {
      const frame = this.tryParseFrame();
      if (!frame) return;
      this.handleFrame(frame.fin, frame.opcode, frame.payload);
      if (this.isClosed) return;
    }
  }

  private tryParseFrame(): { fin: boolean; opcode: number; payload: Buffer } | null {
    const buf = this.buffer;
    if (buf.length < 2) return null;

    const b0 = buf[0]!;
    const b1 = buf[1]!;
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (buf.length < offset + 2) return null;
      length = buf.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      if (big > BigInt(MAX_INCOMING_BYTES)) {
        this.close(1009, 'message too big');
        return null;
      }
      length = Number(big);
      offset += 8;
    }

    // RFC 6455: every frame from a client must be masked.
    if (!masked) {
      this.close(1002, 'unmasked frame');
      return null;
    }
    if (length > MAX_INCOMING_BYTES) {
      this.close(1009, 'message too big');
      return null;
    }
    if (buf.length < offset + 4 + length) return null;

    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) {
      payload[i] = buf[offset + i]! ^ mask[i & 3]!;
    }
    this.buffer = buf.subarray(offset + length);
    return { fin, opcode, payload };
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    if (opcode === OPCODE.Ping) {
      this.write(buildFrame(OPCODE.Pong, payload));
      return;
    }
    if (opcode === OPCODE.Pong) return;
    if (opcode === OPCODE.Close) {
      if (!this.closeSent) {
        this.closeSent = true;
        this.write(buildFrame(OPCODE.Close, payload.subarray(0, 2)));
      }
      this.socket.end();
      return;
    }

    if (opcode === OPCODE.Continuation) {
      if (this.fragmentOpcode === 0) {
        this.close(1002, 'unexpected continuation');
        return;
      }
      this.fragments.push(payload);
      this.fragmentSize += payload.length;
      if (this.fragmentSize > MAX_INCOMING_BYTES) {
        this.close(1009, 'message too big');
        return;
      }
      if (fin) {
        const full = Buffer.concat(this.fragments);
        const op = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.fragmentSize = 0;
        this.deliver(op, full);
      }
      return;
    }

    if (opcode === OPCODE.Text || opcode === OPCODE.Binary) {
      if (!fin) {
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        this.fragmentSize = payload.length;
        return;
      }
      this.deliver(opcode, payload);
      return;
    }

    this.close(1002, 'unknown opcode');
  }

  private deliver(opcode: number, payload: Buffer): void {
    if (opcode === OPCODE.Text) {
      this.handlers.onText?.(payload.toString('utf8'));
    } else if (opcode === OPCODE.Binary) {
      this.handlers.onBinary?.(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
    }
  }
}

/** Complete the opening handshake and return a connection, or null on a bad request. */
export function acceptWebSocket(req: IncomingMessage, socket: Duplex, handlers: WsHandlers): WsConnection | null {
  const key = req.headers['sec-websocket-key'];
  const upgrade = req.headers.upgrade;
  if (typeof key !== 'string' || typeof upgrade !== 'string' || upgrade.toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n',
  );
  return new WsConnection(socket, handlers);
}
