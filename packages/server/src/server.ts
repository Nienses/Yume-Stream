/**
 * YumeServer: HTTP + WebSocket server with streams and media sources.
 * See README.md for the overview.
 */

import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { StreamId, StreamInfo, SourceAttributes } from '@yume-stream/protocol';
import { probeVideoCodec } from './encoder.js';
import { probeFile } from './probe.js';
import { StreamSession, type SessionHooks } from './session.js';
import {
  buildStreamInfo,
  sourceAttributes,
  type RegisteredSource,
  type StreamDefinition,
} from './stream.js';
import { acceptWebSocket } from './ws.js';

export interface YumeServerOptions {
  /** HTTP listen port. 0 picks a free port. Default 8080. */
  port?: number;
  /** Listen address. Default "127.0.0.1". */
  host?: string;
}

export interface AddSourceOptions {
  /** Human-readable name shown to clients. */
  label?: string;
}

export interface CreateStreamOptions {
  /** Stream ID clients use in `hello`. */
  id: StreamId;
  /** Registered source ID that is the main video. */
  sourceId: string;
  title?: string;
  /** Seconds between forced keyframes and known interrupt points. Default 2. */
  gopSeconds?: number;
  /** Target video bitrate for rendition 0. Default "1500k". */
  videoBitrate?: string;
  /** Target audio bitrate. Default "128k". */
  audioBitrate?: string;
}

export interface StreamHandle {
  readonly id: StreamId;
  readonly mainSourceId: string;
  readonly title?: string;
}

export class YumeServer implements SessionHooks {
  private readonly options: Required<YumeServerOptions>;
  private readonly http: HttpServer;
  private readonly sources = new Map<string, RegisteredSource>();
  private readonly streams = new Map<string, StreamDefinition>();
  private readonly sessions = new Set<StreamSession>();
  private listening = false;
  private boundPort = 0;

  constructor(options: YumeServerOptions = {}) {
    this.options = {
      port: options.port ?? 8080,
      host: options.host ?? '127.0.0.1',
    };
    this.http = createServer((req, res) => this.handleHttp(req, res));
    this.http.on('upgrade', (req, socket) => this.handleUpgrade(req, socket as Duplex));
    this.http.on('clientError', (_err, socket) => {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
  }

  /** Actual port after listen(), useful with port 0. */
  get port(): number {
    return this.boundPort || this.options.port;
  }

  /** Start listening. Resolves with the bound address. */
  async listen(): Promise<{ host: string; port: number }> {
    if (!this.listening) {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        this.http.once('error', onError);
        this.http.listen(this.options.port, this.options.host, () => {
          this.http.off('error', onError);
          resolve();
        });
      });
      const address = this.http.address();
      this.boundPort = typeof address === 'object' && address ? address.port : this.options.port;
      this.listening = true;
    }
    return { host: this.options.host, port: this.port };
  }

  /** Stop the server: close sessions, stop encoders and close the HTTP listener. */
  async close(): Promise<void> {
    for (const session of [...this.sessions]) session.close();
    this.sessions.clear();
    if (this.listening) {
      await new Promise<void>((resolve) => this.http.close(() => resolve()));
      this.listening = false;
    }
  }

  /** Register a media file as a source. The file is probed with ffprobe. */
  async addSource(id: string, filePath: string, options: AddSourceOptions = {}): Promise<SourceAttributes> {
    if (this.sources.has(id)) throw new Error(`Source "${id}" already exists`);
    const probe = await probeFile(filePath);
    const source: RegisteredSource = {
      id,
      kind: 'file',
      path: filePath,
      probe,
      ...(options.label !== undefined ? { label: options.label } : {}),
    };
    this.sources.set(id, source);
    return sourceAttributes(source);
  }

  /** Create a stream on a registered source. Runs a tiny encode to learn the H.264 codec string. */
  async createStream(options: CreateStreamOptions): Promise<StreamHandle> {
    if (this.streams.has(options.id)) throw new Error(`Stream "${options.id}" already exists`);
    const source = this.sources.get(options.sourceId);
    if (!source) throw new Error(`Unknown source "${options.sourceId}"`);

    const gopSeconds = options.gopSeconds ?? 2;
    const videoBitrate = options.videoBitrate ?? '1500k';
    const audioBitrate = options.audioBitrate ?? '128k';
    const { codec } = await probeVideoCodec({
      filePath: source.path,
      startTime: 0,
      fps: source.probe.video.frameRate,
      gopSeconds,
      videoBitrate,
    });

    const stream: StreamDefinition = {
      id: options.id,
      mainSourceId: options.sourceId,
      gopSeconds,
      videoBitrate,
      audioBitrate,
      videoCodec: codec,
      ...(options.title !== undefined ? { title: options.title } : {}),
    };
    this.streams.set(stream.id, stream);
    return { id: stream.id, mainSourceId: stream.mainSourceId, ...(stream.title !== undefined ? { title: stream.title } : {}) };
  }

  /** Remove a stream. Open sessions of that stream are closed. */
  removeStream(id: StreamId): boolean {
    const existed = this.streams.delete(id);
    for (const session of [...this.sessions]) {
      session.close();
    }
    return existed;
  }

  /** List active streams with all attributes (for the server owner). */
  getStreams(): StreamInfo[] {
    const list: StreamInfo[] = [];
    for (const stream of this.streams.values()) {
      const source = this.sources.get(stream.mainSourceId);
      if (!source) continue;
      list.push(buildStreamInfo(stream, source, 0, 0));
    }
    return list;
  }

  // ---- SessionHooks ----

  getStream(id: string): StreamDefinition | undefined {
    return this.streams.get(id);
  }

  getSource(id: string): RegisteredSource | undefined {
    return this.sources.get(id);
  }

  removeSession(session: StreamSession): void {
    this.sessions.delete(session);
  }

  // ---- HTTP ----

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/streams') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(this.getStreams(), null, 2));
      return;
    }
    if (req.method === 'GET' && url === '/') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Yume-Stream server\nWebSocket endpoint: /ws\nStream list: /streams\n');
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
  }

  // ---- WebSocket ----

  private handleUpgrade(req: IncomingMessage, socket: Duplex): void {
    let session: StreamSession | null = null;
    const conn = acceptWebSocket(req, socket, {
      onText: (text) => session?.handleText(text),
      onClose: () => {
        if (session) this.removeSession(session);
      },
    });
    if (!conn) return;
    session = new StreamSession(conn, this);
    this.sessions.add(session);
  }
}

/** Create a server and start listening. */
export async function createYumeServer(options: YumeServerOptions = {}): Promise<YumeServer> {
  const server = new YumeServer(options);
  await server.listen();
  return server;
}
