/**
 * WebSocket transport for the browser client.
 * Text frames are JSON control messages; binary frames are media packets.
 */

import {
  parseServerMessage,
  readPacket,
  type ClientMessage,
  type PacketHeader,
  type ServerMessage,
} from '@yume-stream/protocol';

export interface TransportHandlers {
  onMessage(message: ServerMessage): void;
  onPacket(header: PacketHeader, payload: Uint8Array): void;
  onClose(code: number, reason: string): void;
}

export class StreamTransport {
  private readonly url: string;
  private readonly handlers: TransportHandlers;
  private ws: WebSocket | null = null;

  constructor(url: string, handlers: TransportHandlers) {
    this.url = url;
    this.handlers = handlers;
  }

  connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error(`WebSocket connection to ${this.url} failed`));
      ws.onclose = (event) => {
        this.ws = null;
        this.handlers.onClose(event.code, event.reason);
      };
      ws.onmessage = (event) => {
        if (typeof event.data === 'string') {
          const message = parseServerMessage(event.data);
          if (message) this.handlers.onMessage(message);
          return;
        }
        if (event.data instanceof ArrayBuffer) {
          try {
            const { header, payload } = readPacket(new Uint8Array(event.data));
            this.handlers.onPacket(header, payload);
          } catch (err) {
            console.error('[YumeStream] bad media packet:', err);
          }
        }
      };
    });
  }

  send(message: ClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
    }
  }

  /** WebSocket readyState (0 connecting, 1 open, ...), or null before connect / after close. */
  get readyState(): number | null {
    return this.ws ? this.ws.readyState : null;
  }

  /** Bytes waiting in the browser send buffer. */
  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  close(): void {
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.close();
      this.ws = null;
    }
  }
}
