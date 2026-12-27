/**
 * WebSocket transport for the browser client.
 * Text frames are JSON control messages; media comes from the CDN over HTTP.
 */

import { parseServerMessage, type ClientMessage, type ServerMessage } from '@yume-stream/protocol';

export interface TransportHandlers {
  onMessage(message: ServerMessage): void;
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

  /** Open the WebSocket. Resolves when the connection is open. */
  connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let opened = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      this.ws = ws;
      ws.onopen = () => {
        opened = true;
        resolve();
      };
      ws.onerror = () => {
        if (!opened) {
          reject(new Error(`Could not connect to ${this.url}`));
        }
      };
      ws.onclose = (event) => {
        if (!opened) {
          reject(new Error(`Connection closed before open (${event.code})`));
          return;
        }
        if (this.ws === ws) {
          this.ws = null;
          this.handlers.onClose(event.code, event.reason);
        }
      };
      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;
        const message = parseServerMessage(event.data);
        if (message) this.handlers.onMessage(message);
        else console.error('[YumeStream] bad control message');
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
