/**
 * One viewer session = one WebSocket connection.
 *
 * Flow: hello -> welcome -> info (full stream state) -> media packets.
 * A seek stops the running encoder, bumps the epoch, sends a new info and
 * starts a new encoder at the requested time.
 */

import { randomUUID } from 'node:crypto';
import {
  PACKET_VERSION,
  PacketFlags,
  PacketTrack,
  PROTOCOL_VERSION,
  parseClientMessage,
  writePacket,
  type ClientMessage,
  type ServerMessage,
} from '@yume-stream/protocol';
import type { EncodedPacket } from './encoder.js';
import { encodeStream } from './encoder.js';
import type { RegisteredSource, StreamDefinition } from './stream.js';
import { buildStreamInfo } from './stream.js';
import type { WsConnection } from './ws.js';

export interface SessionHooks {
  getStream(id: string): StreamDefinition | undefined;
  getSource(id: string): RegisteredSource | undefined;
  removeSession(session: StreamSession): void;
}

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class StreamSession {
  readonly id = randomUUID();
  private readonly conn: WsConnection;
  private readonly hooks: SessionHooks;
  private stream: StreamDefinition | null = null;
  private source: RegisteredSource | null = null;
  private epoch = 0;
  private encoder: AsyncGenerator<EncodedPacket, void, void> | null = null;
  private closed = false;

  constructor(conn: WsConnection, hooks: SessionHooks) {
    this.conn = conn;
    this.hooks = hooks;
  }

  handleText(text: string): void {
    const message = parseClientMessage(text);
    if (!message) {
      this.sendError('bad_message', 'Message is not valid JSON or has no type');
      return;
    }
    this.handleMessage(message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopEncoder();
    this.conn.close();
  }

  private handleMessage(message: ClientMessage): void {
    switch (message.type) {
      case 'hello':
        this.handleHello(message);
        break;
      case 'seek':
        if (this.stream && this.source) {
          this.startPipeline(clampTime(message.time, this.source.probe.duration));
        }
        break;
      case 'selectRendition':
        if (message.index !== null && message.index !== 0) {
          this.sendError('unknown_rendition', 'Only rendition 0 exists in this version');
        }
        break;
      default:
        this.sendError('not_implemented', `${message.type} is not available yet`);
        break;
    }
  }

  private handleHello(message: Extract<ClientMessage, { type: 'hello' }>): void {
    if (this.stream) {
      this.sendError('already_started', 'Session is already open');
      return;
    }
    if (message.protocol !== PROTOCOL_VERSION) {
      this.sendError('protocol_mismatch', `Server protocol is ${PROTOCOL_VERSION}`);
      this.conn.close(1002, 'protocol mismatch');
      return;
    }
    const stream = this.hooks.getStream(message.streamId);
    if (!stream) {
      this.sendError('unknown_stream', `No stream with id "${message.streamId}"`);
      this.conn.close(1008, 'unknown stream');
      return;
    }
    const source = this.hooks.getSource(stream.mainSourceId);
    if (!source) {
      this.sendError('unknown_source', `Main source "${stream.mainSourceId}" is missing`);
      this.conn.close(1011, 'source missing');
      return;
    }
    this.stream = stream;
    this.source = source;
    this.send({
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      sessionId: this.id,
    });
    const startTime = clampTime(message.startTime ?? 0, source.probe.duration);
    this.startPipeline(startTime);
  }

  /** Stop the current encoder (if any), bump the epoch and start at `startTime`. */
  private startPipeline(startTime: number): void {
    const stream = this.stream;
    const source = this.source;
    if (!stream || !source || this.closed) return;

    this.stopEncoder();
    this.epoch++;
    const epoch = this.epoch;

    const info = buildStreamInfo(stream, source, epoch, startTime);
    this.send({ type: 'info', info });

    const generator = encodeStream({
      filePath: source.path,
      startTime,
      fps: source.probe.video.frameRate,
      hasAudio: source.probe.audio !== null,
      gopSeconds: stream.gopSeconds,
      videoBitrate: stream.videoBitrate,
      audioBitrate: stream.audioBitrate,
    });
    this.encoder = generator;
    void this.pump(generator, epoch, startTime);
  }

  private async pump(
    generator: AsyncGenerator<EncodedPacket, void, void>,
    epoch: number,
    _startTime: number,
  ): Promise<void> {
    try {
      for await (const packet of generator) {
        if (this.closed || epoch !== this.epoch) break;
        await this.waitForSendBuffer();
        if (this.closed || epoch !== this.epoch) break;
        this.sendPacket(packet, epoch);
      }
      if (!this.closed && epoch === this.epoch) {
        this.send({ type: 'end', epoch });
      }
    } catch (err) {
      if (!this.closed && epoch === this.epoch) {
        this.sendError('encode_failed', (err as Error).message);
      }
    } finally {
      if (this.encoder === generator) this.encoder = null;
    }
  }

  private async waitForSendBuffer(): Promise<void> {
    while (!this.closed && this.conn.bufferedAmount() > MAX_BUFFERED_BYTES) {
      await sleep(10);
    }
  }

  private sendPacket(packet: EncodedPacket, epoch: number): void {
    const flags =
      (packet.keyframe ? PacketFlags.Keyframe : 0) | (packet.config ? PacketFlags.Config : 0);
    const frame = writePacket(
      {
        version: PACKET_VERSION,
        flags,
        track: packet.track === 'video' ? PacketTrack.Video : PacketTrack.Audio,
        epoch,
        rendition: 0,
        timestampUs: packet.timestampUs,
        durationUs: packet.durationUs,
      },
      packet.payload,
    );
    this.conn.sendBinary(frame);
  }

  private stopEncoder(): void {
    const generator = this.encoder;
    if (!generator) return;
    this.encoder = null;
    void generator.return(undefined).catch(() => {});
  }

  private send(message: ServerMessage): void {
    if (this.closed) return;
    this.conn.sendText(JSON.stringify(message));
  }

  private sendError(code: string, message: string): void {
    this.send({ type: 'error', code, message });
  }
}

function clampTime(time: number, duration: number): number {
  if (!Number.isFinite(time)) return 0;
  return Math.min(Math.max(0, time), Math.max(0, duration - 0.05));
}
