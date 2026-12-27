/**
 * YumeServer: HTTP + WebSocket control server with streams and CDN sources.
 *
 * The server is a controller. It keeps the stream plan (timeline, interrupts,
 * mutes) and sends control messages to clients. Media is HLS (m3u8 + fMP4)
 * hosted on a CDN; the owner registers each source with its metadata and
 * playlist URLs, and clients fetch and decode the media directly.
 */

import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type {
  AudioTrackAttributes,
  Instruction,
  InterruptInfo,
  StreamId,
  StreamInfo,
  SourceAttributes,
  SubtitleFormat,
  VideoInterruptRule,
} from '@yume-stream/protocol';
import { buildInterruptInfos, buildPlan, validateInstruction, type SourceLookup } from './plan.js';
import { StreamSession, type SessionHooks } from './session.js';
import {
  buildStreamInfo,
  sourceAttributes,
  type RegisteredSource,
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

/** One HLS rendition variant of a source, as given by the owner. */
export interface SourceRenditionInput {
  width: number;
  height: number;
  /** Total target bitrate in bits per second (video + audio). */
  bitrate: number;
  /** WebCodecs codec string of the H.264 video, e.g. "avc1.64001f". */
  codec: string;
  /** HLS media playlist (m3u8) URL. */
  uri: string;
}

/** Source metadata and CDN URLs passed to addSource. */
export interface AddSourceOptions {
  /** Human-readable name shown to clients. */
  label?: string;
  /** Source duration in seconds. */
  duration: number;
  video: { width: number; height: number; frameRate: number };
  audio?: { codec: string; sampleRate: number; channels: number } | null;
  /** Quality ladder, lowest quality first. */
  renditions: SourceRenditionInput[];
  /** HLS media playlist URL of the audio, or null when the source has no audio. */
  audioUri?: string | null;
}

export interface CreateStreamOptions {
  /** Stream ID clients use in `hello`. */
  id: StreamId;
  /** Registered source ID that is the main video. */
  sourceId: string;
  title?: string;
  /** Subtitle tracks for the stream. Files are served by the CDN. */
  subtitles?: SubtitleTrackOption[];
}

export interface SubtitleTrackOption {
  /** Track ID clients use in `setSubtitleTrack`. Default "sub-1", "sub-2", ... */
  id?: string;
  /** Human-readable name shown to clients. */
  label: string;
  /** Language code, e.g. "en" or "tr". */
  language: string;
  /** URL of the ASS/SSA, SRT or WebVTT subtitle file. */
  uri: string;
  /** Format override; by default it comes from the URL extension. */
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

  /** Stop the server: close sessions and the HTTP listener. */
  async close(): Promise<void> {
    for (const session of [...this.sessions]) session.close();
    this.sessions.clear();
    if (this.listening) {
      await new Promise<void>((resolve) => this.http.close(() => resolve()));
      this.listening = false;
    }
  }

  /**
   * Register a CDN media source (HLS VOD). The server only stores the given
   * metadata and URLs; it never downloads media.
   */
  addSource(id: string, options: AddSourceOptions): SourceAttributes {
    if (this.sources.has(id)) throw new Error(`Source "${id}" already exists`);
    if (!options || typeof options !== 'object') throw new Error('Source options are required');
    const duration = options.duration;
    if (typeof duration !== 'number' || !Number.isFinite(duration) || duration <= 0) {
      throw new Error(`Source "${id}": duration must be a positive number`);
    }
    const video = options.video;
    if (
      !video ||
      !(video.width > 0) ||
      !(video.height > 0) ||
      !(video.frameRate > 0) ||
      !Number.isFinite(video.frameRate)
    ) {
      throw new Error(`Source "${id}": video needs width, height and frameRate`);
    }
    if (!Array.isArray(options.renditions) || options.renditions.length === 0) {
      throw new Error(`Source "${id}": at least one rendition is required`);
    }
    const renditions = options.renditions.map((r) => {
      if (!r || !(r.width > 0) || !(r.height > 0) || !(r.bitrate > 0)) {
        throw new Error(`Source "${id}": every rendition needs width, height and bitrate`);
      }
      if (typeof r.codec !== 'string' || r.codec.length === 0) {
        throw new Error(`Source "${id}": every rendition needs an H.264 codec string`);
      }
      if (typeof r.uri !== 'string' || r.uri.length === 0) {
        throw new Error(`Source "${id}": every rendition needs a playlist URI`);
      }
      return { width: r.width, height: r.height, bitrate: r.bitrate, codec: r.codec, uri: r.uri };
    });
    renditions.sort((a, b) => a.bitrate - b.bitrate || a.height - b.height || a.width - b.width);

    let audio: AudioTrackAttributes | null = null;
    if (options.audio) {
      const a = options.audio;
      if (
        typeof a.codec !== 'string' ||
        a.codec.length === 0 ||
        !(a.sampleRate > 0) ||
        !(a.channels > 0)
      ) {
        throw new Error(`Source "${id}": audio needs codec, sampleRate and channels`);
      }
      audio = { codec: a.codec, sampleRate: a.sampleRate, channels: a.channels };
    }
    const audioUri = typeof options.audioUri === 'string' && options.audioUri.length > 0 ? options.audioUri : null;
    if (audio && !audioUri) {
      throw new Error(`Source "${id}": an audio track needs an audioUri`);
    }
    const top = renditions[renditions.length - 1]!;
    const source: RegisteredSource = {
      id,
      kind: 'hls',
      duration,
      video: {
        codec: top.codec,
        width: video.width,
        height: video.height,
        frameRate: video.frameRate,
      },
      audio,
      renditions: renditions.map((r, index) => ({ index, ...r })),
      audioUri,
      ...(options.label !== undefined ? { label: options.label } : {}),
    };
    this.sources.set(id, source);
    return sourceAttributes(source);
  }

  /** Create a stream on a registered source. The ladder comes from the source metadata. */
  createStream(options: CreateStreamOptions): StreamHandle {
    if (this.streams.has(options.id)) throw new Error(`Stream "${options.id}" already exists`);
    const source = this.sources.get(options.sourceId);
    if (!source) throw new Error(`Unknown source "${options.sourceId}"`);
    const subtitles = validateSubtitleTracks(options.subtitles ?? []);
    const definition: StreamDefinition = {
      id: options.id,
      mainSourceId: options.sourceId,
      renditions: source.renditions.map((r) => ({
        index: r.index,
        width: r.width,
        height: r.height,
        bitrate: r.bitrate,
        codec: r.codec,
      })),
      subtitles,
      ...(options.title !== undefined ? { title: options.title } : {}),
    };
    const runtime: StreamRuntime = {
      definition,
      videoRules: [],
    };
    this.streams.set(definition.id, runtime);
    return {
      id: definition.id,
      mainSourceId: definition.mainSourceId,
      ...(definition.title !== undefined ? { title: definition.title } : {}),
    };
  }

  /** Remove a stream. Current behavior: every open session is closed. */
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
      const plan = buildPlan(interrupts, stream.mainSourceId, source.duration, lookup);
      list.push(buildStreamInfo(stream, source, plan, (id) => this.sources.get(id), 0, 0));
    }
    return list;
  }

  /**
   * Add a persistent video-level interrupt rule to a stream.
   * Every viewer of the stream meets the rule at its point on the timeline.
   * Active sessions get a plan change (new epoch) and keep their position.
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
    const plan = buildPlan(interrupts, runtime.definition.mainSourceId, source.duration, this.sourceLookup);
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
      duration: source.duration,
      hasVideo: true,
      hasAudio: source.audio !== null,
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

const SUBTITLE_FORMATS: Record<string, SubtitleFormat> = {
  '.ass': 'ass',
  '.ssa': 'ass',
  '.srt': 'srt',
  '.vtt': 'vtt',
};

/** Validate the subtitle tracks of a new stream. */
function validateSubtitleTracks(options: SubtitleTrackOption[]): SubtitleTrack[] {
  const tracks: SubtitleTrack[] = [];
  const ids = new Set<string>();
  for (let i = 0; i < options.length; i++) {
    const option = options[i]!;
    const id = option.id ?? `sub-${i + 1}`;
    if (!id) throw new Error(`Subtitle track ${i} has an empty id`);
    if (ids.has(id)) throw new Error(`Subtitle track id "${id}" is used more than once`);
    if (!option.label) throw new Error(`Subtitle track "${id}" needs a label`);
    if (!option.language) throw new Error(`Subtitle track "${id}" needs a language`);
    if (typeof option.uri !== 'string' || option.uri.length === 0) {
      throw new Error(`Subtitle track "${id}" needs a uri`);
    }
    let pathname = option.uri;
    try {
      pathname = new URL(option.uri).pathname;
    } catch {
      // Relative URI: use the text as is.
    }
    const ext = pathname.slice(pathname.lastIndexOf('.')).toLowerCase();
    const format = option.format ?? SUBTITLE_FORMATS[ext];
    if (!format) {
      throw new Error(`Subtitle track "${id}" has an unknown format; use .ass, .ssa, .srt or .vtt`);
    }
    ids.add(id);
    tracks.push({ id, label: option.label, language: option.language, format, uri: option.uri });
  }
  return tracks;
}

/** Create a server and start listening. */
export async function createYumeServer(options: YumeServerOptions = {}): Promise<YumeServer> {
  const server = new YumeServer(options);
  await server.listen();
  return server;
}
