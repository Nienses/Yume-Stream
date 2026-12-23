/**
 * YumeServer: HTTP + WebSocket server with streams and media sources.
 * See README.md for the overview.
 */

import { readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { extname, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import type {
  Instruction,
  InterruptInfo,
  StreamId,
  StreamInfo,
  SourceAttributes,
  SubtitleFormat,
  VideoInterruptRule,
} from '@yume-stream/protocol';
import { probeVideoCodec } from './encoder.js';
import { buildPlan, buildInterruptInfos, validateInstruction, type SourceLookup } from './plan.js';
import { probeFile } from './probe.js';
import { StreamSession, type SessionHooks } from './session.js';
import {
  buildStreamInfo,
  parseBitrate,
  sourceAttributes,
  type RegisteredSource,
  type RenditionSpec,
  type StreamDefinition,
  type StreamRuntime,
  type SubtitleTrack,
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

/** One step of the quality ladder passed to createStream. */
export interface RenditionOption {
  /** Target height in pixels. Default: main source height. */
  height?: number;
  /** Target width in pixels. Default: keeps the source aspect ratio. */
  width?: number;
  /** Target video bitrate, e.g. "1500k". Default: chosen from the height. */
  videoBitrate?: string;
}

export interface CreateStreamOptions {
  /** Stream ID clients use in `hello`. */
  id: StreamId;
  /** Registered source ID that is the main video. */
  sourceId: string;
  title?: string;
  /** Seconds between forced keyframes and known interrupt points. Default 2. */
  gopSeconds?: number;
  /** Target audio bitrate. Default "128k". */
  audioBitrate?: string;
  /**
   * Quality ladder. Renditions are sorted from lowest to highest bitrate and
   * get indexes in that order. When omitted, a ladder is built from the
   * source height (1080p / 720p / 480p / 360p steps that fit the source).
   */
  renditions?: RenditionOption[];
  /** Subtitle tracks for the stream. Files are local paths on the server. */
  subtitles?: SubtitleTrackOption[];
}

export interface SubtitleTrackOption {
  /** Track ID clients use in `requestSubtitle`. Default "sub-1", "sub-2", ... */
  id?: string;
  /** Human-readable name shown to clients. */
  label: string;
  /** Language code, e.g. "en" or "tr". */
  language: string;
  /** Local path to an ASS/SSA, SRT or WebVTT subtitle file. */
  file: string;
  /** Format override; by default it comes from the file extension. */
  format?: SubtitleFormat;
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
  private readonly streams = new Map<string, StreamRuntime>();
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

  /** Create a stream on a registered source. Runs a tiny encode per rendition to learn its H.264 codec string. */
  async createStream(options: CreateStreamOptions): Promise<StreamHandle> {
    if (this.streams.has(options.id)) throw new Error(`Stream "${options.id}" already exists`);
    const source = this.sources.get(options.sourceId);
    if (!source) throw new Error(`Unknown source "${options.sourceId}"`);

    const gopSeconds = options.gopSeconds ?? 2;
    const audioBitrate = options.audioBitrate ?? '128k';
    const subtitles = loadSubtitleTracks(options.subtitles ?? []);
    const renditions = await buildRenditions(options, source, audioBitrate, gopSeconds);

    const definition: StreamDefinition = {
      id: options.id,
      mainSourceId: options.sourceId,
      gopSeconds,
      audioBitrate,
      renditions,
      subtitles,
      ...(options.title !== undefined ? { title: options.title } : {}),
    };
    const runtime: StreamRuntime = {
      definition,
      sourceCaches: new Map(),
      videoRules: [],
    };
    this.streams.set(definition.id, runtime);
    return {
      id: definition.id,
      mainSourceId: definition.mainSourceId,
      ...(definition.title !== undefined ? { title: definition.title } : {}),
    };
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
    for (const runtime of this.streams.values()) {
      const stream = runtime.definition;
      const source = this.sources.get(stream.mainSourceId);
      if (!source) continue;
      const lookup = this.sourceLookup;
      const interrupts = runtime.videoRules.map((rule) => ({
        id: rule.id,
        scope: rule.scope,
        instruction: rule.instruction,
      }));
      const plan = buildPlan(interrupts, stream.mainSourceId, source.probe.duration, lookup);
      list.push(buildStreamInfo(stream, source, plan, (id) => this.sources.get(id), 0, 0));
    }
    return list;
  }

  /**
   * Add a persistent video-level interrupt rule to a stream.
   * Every viewer of the stream meets the rule at its point on the timeline.
   * Active sessions of the stream restart at their current position with the
   * new plan (new epoch).
   */
  addVideoInterrupt(streamId: StreamId, instruction: Instruction): InterruptInfo {
    const runtime = this.streams.get(streamId);
    if (!runtime) throw new Error(`Unknown stream "${streamId}"`);
    const stream = runtime.definition;
    const source = this.sources.get(stream.mainSourceId);
    if (!source) throw new Error(`Main source "${stream.mainSourceId}" is missing`);
    const error = validateInstruction(instruction, stream.mainSourceId, this.sourceLookup);
    if (error) throw new Error(error);
    const rule: VideoInterruptRule = {
      id: `rule-${runtime.videoRules.length + 1}-${Math.random().toString(36).slice(2, 6)}`,
      scope: 'video',
      instruction,
    };
    runtime.videoRules.push(rule);
    for (const session of this.sessions) {
      session.handleStreamRuleAdded(streamId, rule.id);
    }
    return this.getStreamInterrupt(streamId, rule.id);
  }

  /** Remove a video-level interrupt rule by ID. Returns false when it does not exist. */
  removeVideoInterrupt(streamId: StreamId, id: string): boolean {
    const runtime = this.streams.get(streamId);
    if (!runtime) return false;
    const index = runtime.videoRules.findIndex((rule) => rule.id === id);
    if (index < 0) return false;
    const [rule] = runtime.videoRules.splice(index, 1);
    if (!rule) return false;
    for (const session of this.sessions) {
      session.handleStreamRuleRemoved(streamId, rule);
    }
    return true;
  }

  /** List the video-level interrupt rules of a stream. */
  getVideoInterrupts(streamId: StreamId): InterruptInfo[] {
    const runtime = this.streams.get(streamId);
    if (!runtime) return [];
    const source = this.sources.get(runtime.definition.mainSourceId);
    if (!source) return [];
    const interrupts = runtime.videoRules.map((rule) => ({
      id: rule.id,
      scope: rule.scope,
      instruction: rule.instruction,
    }));
    const plan = buildPlan(interrupts, runtime.definition.mainSourceId, source.probe.duration, this.sourceLookup);
    return buildInterruptInfos(plan, 0).filter((entry) => entry.scope === 'video');
  }

  private getStreamInterrupt(streamId: StreamId, id: string): InterruptInfo {
    const list = this.getVideoInterrupts(streamId);
    const found = list.find((entry) => entry.id === id);
    if (found) return found;
    return { id, scope: 'video', instruction: { type: 'mute', track: 'audio', sourceId: '', from: 0, to: 0 }, status: 'scheduled' };
  }

  private readonly sourceLookup: SourceLookup = (id) => {
    const source = this.sources.get(id);
    if (!source) return undefined;
    return {
      duration: source.probe.duration,
      hasVideo: true,
      hasAudio: source.probe.audio !== null,
    };
  };

  // ---- SessionHooks ----

  getStream(id: string): StreamRuntime | undefined {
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

const MAX_SUBTITLE_BYTES = 4 * 1024 * 1024;

const SUBTITLE_FORMATS: Record<string, SubtitleFormat> = {
  '.ass': 'ass',
  '.ssa': 'ass',
  '.srt': 'srt',
  '.vtt': 'vtt',
};

/** Read and validate the subtitle tracks of a new stream. */
function loadSubtitleTracks(options: SubtitleTrackOption[]): SubtitleTrack[] {
  const tracks: SubtitleTrack[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < options.length; i++) {
    const option = options[i]!;
    const id = option.id ?? `sub-${i + 1}`;
    if (!id) throw new Error(`Subtitle track ${i} has an empty id`);
    if (ids.has(id)) throw new Error(`Subtitle track id "${id}" is used more than once`);
    if (!option.label) throw new Error(`Subtitle track "${id}" needs a label`);
    if (!option.language) throw new Error(`Subtitle track "${id}" needs a language`);
    const file = resolve(option.file);
    const format = option.format ?? SUBTITLE_FORMATS[extname(file).toLowerCase()];
    if (!format) {
      throw new Error(`Subtitle track "${id}" has an unknown format; use .ass, .ssa, .srt or .vtt`);
    }
    let stats;
    try {
      stats = statSync(file);
    } catch {
      throw new Error(`Subtitle track "${id}": file "${file}" is not readable`);
    }
    if (!stats.isFile()) throw new Error(`Subtitle track "${id}": "${file}" is not a file`);
    if (stats.size > MAX_SUBTITLE_BYTES) {
      throw new Error(`Subtitle track "${id}": file is larger than ${MAX_SUBTITLE_BYTES / (1024 * 1024)} MB`);
    }
    if (stats.size === 0) throw new Error(`Subtitle track "${id}": file is empty`);
    const text = readFileSync(file, 'utf8');
    const data = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    ids.add(id);
    tracks.push({ id, label: option.label, language: option.language, format, data });
  }
  return tracks;
}

const DEFAULT_HEIGHTS = [1080, 720, 480, 360];

function defaultVideoBitrate(height: number): string {
  if (height >= 1000) return '4000k';
  if (height >= 700) return '2500k';
  if (height >= 450) return '1200k';
  if (height >= 330) return '700k';
  return '400k';
}

function even(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2);
}

/** Resolve the stream's rendition ladder and probe each rendition's codec string. */
async function buildRenditions(
  options: CreateStreamOptions,
  source: RegisteredSource,
  audioBitrate: string,
  gopSeconds: number,
): Promise<RenditionSpec[]> {
  const sourceWidth = source.probe.video.width;
  const sourceHeight = source.probe.video.height;
  let specs = options.renditions ?? [];
  if (specs.length === 0) {
    const heights = [...new Set([...DEFAULT_HEIGHTS.filter((h) => h <= sourceHeight), sourceHeight])].sort((a, b) => a - b);
    specs = heights.map((height) => ({ height }));
  }
  const resolved = specs.map((spec) => {
    const height = even(
      spec.height ?? (spec.width !== undefined ? Math.round((sourceHeight * spec.width) / sourceWidth) : sourceHeight),
    );
    const width = even(spec.width ?? Math.round((sourceWidth * height) / sourceHeight));
    return { width, height, videoBitrate: spec.videoBitrate ?? defaultVideoBitrate(height) };
  });
  // Lowest quality first. Index follows that order.
  resolved.sort(
    (a, b) =>
      parseBitrate(a.videoBitrate) - parseBitrate(b.videoBitrate) ||
      a.height - b.height ||
      a.width - b.width,
  );
  const unique = resolved.filter(
    (r, i) =>
      i === 0 ||
      r.width !== resolved[i - 1]!.width ||
      r.height !== resolved[i - 1]!.height ||
      r.videoBitrate !== resolved[i - 1]!.videoBitrate,
  );
  const audioBits = source.probe.audio ? parseBitrate(audioBitrate) : 0;
  const ladder: RenditionSpec[] = [];
  for (const r of unique) {
    const { codec } = await probeVideoCodec({
      filePath: source.path,
      startTime: 0,
      fps: source.probe.video.frameRate,
      gopSeconds,
      videoBitrate: r.videoBitrate,
      width: r.width,
      height: r.height,
    });
    ladder.push({
      index: ladder.length,
      width: r.width,
      height: r.height,
      videoBitrate: r.videoBitrate,
      bitrate: parseBitrate(r.videoBitrate) + audioBits,
      codec,
    });
  }
  if (ladder.length === 0) throw new Error('A stream needs at least one rendition');
  return ladder;
}

/** Create a server and start listening. */
export async function createYumeServer(options: YumeServerOptions = {}): Promise<YumeServer> {
  const server = new YumeServer(options);
  await server.listen();
  return server;
}
