/**
 * @yume-stream/client
 *
 * Browser client: WebSocket transport, WebCodecs decoding (H.264 + Opus),
 * WebGPU / WebGL2 rendering and the playback clock.
 */

import {
  PACKET_VERSION,
  PacketFlags,
  PacketTrack,
  PROTOCOL_VERSION,
  type ClientMessage,
  type PacketHeader,
  type ServerMessage,
  type StreamId,
  type StreamInfo,
} from '@yume-stream/protocol';
import { AbrController } from './abr.js';
import { AudioOutput } from './audio.js';
import { createRenderer, type FrameRenderer, type RenderBackend } from './renderer.js';
import { StreamTransport } from './transport.js';

export type { RenderBackend } from './renderer.js';

export type PlaybackState = 'idle' | 'playing' | 'paused' | 'ended';

/** Quality selection: a rendition index, or 'auto' for bandwidth-based ABR. */
export type QualityChoice = number | 'auto';

/** Payload of the `quality` event: the rendition that is now in use. */
export interface QualityEvent {
  rendition: number;
  /** Total target bitrate of the rendition, in bits per second. */
  bitrate: number;
  /** True when the rendition was chosen by ABR, false for a manual choice. */
  auto: boolean;
}

/** How often ABR checks the media lead, in milliseconds. */
const ABR_CHECK_INTERVAL_MS = 500;
/** How often the playhead is sent to the server, in milliseconds. */
const PROGRESS_INTERVAL_MS = 500;
/** How often the playback service runs from the ticker worker, in milliseconds. */
const TICK_INTERVAL_MS = 50;
/** Playback rate limits. */
const MIN_RATE = 0.25;
const MAX_RATE = 4;
/**
 * Tiny worker used as a timer. Main-thread timers are throttled in hidden
 * tabs (to 1 s, then 1 min), and requestAnimationFrame stops completely.
 * Worker timers keep running, so audio scheduling and progress messages
 * continue when the tab is in the background.
 */
const TICK_WORKER_SOURCE = `
let timer = null;
self.onmessage = (event) => {
  const data = event.data;
  if (data && data.type === 'start') {
    if (timer !== null) clearInterval(timer);
    timer = setInterval(() => self.postMessage('tick'), data.interval);
  } else if (data === 'stop') {
    if (timer !== null) clearInterval(timer);
    timer = null;
  }
};
`;

export interface YumeStreamOptions {
  /** WebSocket URL of the server, e.g. "ws://localhost:8080/ws". */
  url: string;
  /** Stream to play. */
  streamId: StreamId;
  /** Canvas that receives the image. The client sets its size to the video size. */
  canvas: HTMLCanvasElement;
  /** Optional token passed to the server's connection validator. */
  token?: string;
  /** Start position on the effective timeline, in seconds. Default 0. */
  startTime?: number;
}

export interface YumeEventMap {
  /** Full stream state: sent on connect and after every plan change (new epoch). */
  info: StreamInfo;
  state: PlaybackState;
  /** The rendition in use changed (manual choice, ABR or server default). */
  quality: QualityEvent;
  ended: undefined;
  error: Error;
}

interface BufferedFrame {
  frame: VideoFrame;
  tsUs: number;
  durUs: number;
}

type AudioItem =
  | { kind: 'config'; description: Uint8Array }
  | { kind: 'packet'; data: Uint8Array; timestampUs: number; durationUs: number }
  | { kind: 'end' };

export class YumeStream {
  private readonly options: YumeStreamOptions;
  private readonly output = new AudioOutput();
  private transport: StreamTransport | null = null;
  private renderer: FrameRenderer | null = null;

  private info: StreamInfo | null = null;
  private currentEpoch = 0;
  private playbackState: PlaybackState = 'idle';
  private durationUs = 0;
  private pausedPositionUs = 0;
  private endedReceived = false;
  private endedEmitted = false;
  private autoPlayOnInfo = false;

  private videoDecoder: VideoDecoder | null = null;
  private audioDecoder: AudioDecoder | null = null;
  private videoConfigured = false;
  private audioConfigured = false;
  /**
   * Audio configs, packets and the end marker are handled in arrival order.
   * A new audio segment config flushes and reconfigures the decoder, so the
   * packets that arrive during the flush wait in this queue.
   */
  private audioQueue: AudioItem[] = [];
  private audioProcessing = false;
  private audioWorkerToken = 0;
  private frames: BufferedFrame[] = [];
  private renderedFrame: BufferedFrame | null = null;

  private rafId = 0;
  private destroyed = false;
  private connectResolve: (() => void) | null = null;
  private connectReject: ((err: Error) => void) | null = null;
  private tickWorker: Worker | null = null;
  private tickWorkerUrl: string | null = null;
  private fallbackTimer: ReturnType<typeof setInterval> | null = null;
  /** Bumped on every media reset; stale decoder flush callbacks compare against it. */
  private mediaGeneration = 0;

  // Quality / ABR
  private qualityMode: 'auto' | 'manual' = 'auto';
  private manualQuality: number | null = null;
  /** Rendition requested from the server; becomes `videoRendition` when its config arrives. */
  private targetRendition: number | null = null;
  /** Rendition of the last video config packet (the rendition being decoded). */
  private videoRendition: number | null = null;
  private readonly abr = new AbrController();
  private lastAbrCheckMs = 0;

  // Playback controls
  private videoOn = true;
  private playbackRateValue = 1;
  private lastProgressSentMs = 0;

  private readonly listeners = new Map<keyof YumeEventMap, Set<(payload: unknown) => void>>();

  constructor(options: YumeStreamOptions) {
    this.options = options;
  }

  // ---- Public API ----

  /** Open the connection and start receiving the stream. Resolves after the server welcome. */
  async connect(): Promise<void> {
    if (this.transport) throw new Error('Already connected');
    if (!('VideoDecoder' in window)) {
      throw new Error('WebCodecs (VideoDecoder) is not available in this browser');
    }
    this.renderer = await createRenderer(this.options.canvas);

    const transport = new StreamTransport(this.options.url, {
      onMessage: (message) => this.onMessage(message),
      onPacket: (header, payload) => this.onPacket(header, payload),
      onClose: (code, reason) => this.onClose(code, reason),
    });
    this.transport = transport;

    const welcomed = new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
    });

    await transport.connect();
    if (this.destroyed) return;

    const hello: ClientMessage = {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      streamId: this.options.streamId,
      ...(this.options.token !== undefined ? { token: this.options.token } : {}),
      ...(this.options.startTime !== undefined ? { startTime: this.options.startTime } : {}),
    };
    transport.send(hello);
    this.rafId = requestAnimationFrame(this.frameLoop);
    this.startTicker();
    document.addEventListener('visibilitychange', this.handleVisibility);

    await welcomed;
  }

  /** Start or resume playback. Audio is enabled here, so call it from a user gesture. */
  async play(): Promise<void> {
    if (!this.info || this.destroyed || this.playbackState === 'playing') return;
    if (this.playbackState === 'ended') {
      // Restart from the beginning: ask the server for a fresh plan at time 0,
      // then start playing when the new info arrives.
      this.seekInternal(0);
      this.autoPlayOnInfo = true;
      return;
    }
    await this.startPlayback(this.positionUs);
  }

  pause(): void {
    if (this.playbackState !== 'playing') return;
    this.pausedPositionUs = this.positionUs;
    this.output.pause();
    this.setState('paused');
    this.sendProgress();
  }

  /** Jump to a time in seconds on the effective timeline. */
  seek(time: number): void {
    if (!this.info || this.destroyed) return;
    this.seekInternal(time);
  }

  setVolume(value: number): void {
    this.output.setVolume(value);
  }

  /**
   * Change the playback speed (0.25 to 4). Video and audio follow the new
   * rate. The audio pitch stays the same (WSOLA time stretch).
   */
  setPlaybackRate(rate: number): void {
    if (!Number.isFinite(rate)) return;
    const clamped = Math.min(MAX_RATE, Math.max(MIN_RATE, rate));
    if (clamped === this.playbackRateValue) return;
    this.playbackRateValue = clamped;
    this.output.setRate(clamped);
    this.sendProgress();
  }

  get playbackRate(): number {
    return this.playbackRateValue;
  }

  /**
   * Pick a rendition, or 'auto' to let ABR choose from the measured bandwidth.
   * The switch starts at the current playback position and does not stop
   * audio or bump the epoch. Throws when the rendition does not exist.
   */
  setQuality(quality: QualityChoice): void {
    if (!this.info || this.destroyed) return;
    if (quality === 'auto') {
      this.qualityMode = 'auto';
      this.manualQuality = null;
      this.abr.resetAll();
      return;
    }
    const rendition = this.info.attributes.renditions.find((r) => r.index === quality);
    if (!rendition) throw new Error(`No rendition ${String(quality)} in this stream`);
    this.qualityMode = 'manual';
    this.manualQuality = quality;
    this.sendRendition(quality);
  }

  /** Current quality choice: 'auto' for ABR, or the manual rendition index. */
  get quality(): QualityChoice {
    return this.qualityMode === 'auto' ? 'auto' : (this.manualQuality ?? 'auto');
  }

  /** Rendition of the video frames that are being decoded, or null before the first config. */
  get activeRendition(): number | null {
    return this.videoRendition;
  }

  /**
   * Turn the video image on or off. When off, video packets are ignored and
   * decoded frames are freed (the canvas holds the last image); audio keeps
   * playing. Turning it on again asks the server to restart video from the
   * current position, so decoding starts from a keyframe at once.
   */
  setVideoEnabled(enabled: boolean): void {
    if (this.videoOn === enabled) return;
    this.videoOn = enabled;
    if (!enabled) {
      for (const buffered of this.frames) buffered.frame.close();
      this.frames = [];
      if (this.videoDecoder && this.videoDecoder.state === 'configured') this.videoDecoder.reset();
      this.videoConfigured = false;
      this.abr.resetAll();
      return;
    }
    this.videoConfigured = false;
    const renditions = this.info?.attributes.renditions ?? [];
    if (renditions.length > 0) {
      const index = this.targetRendition ?? this.videoRendition ?? renditions[renditions.length - 1]!.index;
      this.sendRendition(index);
    }
  }

  get videoEnabled(): boolean {
    return this.videoOn;
  }

  on<E extends keyof YumeEventMap>(event: E, listener: (payload: YumeEventMap[E]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = listener as (payload: unknown) => void;
    set.add(wrapped);
    return () => {
      set.delete(wrapped);
    };
  }

  /** Current position on the effective timeline, in seconds. */
  get position(): number {
    return this.positionUs / 1_000_000;
  }

  /** Effective timeline length in seconds (0 until the first info arrives). */
  get duration(): number {
    return this.durationUs / 1_000_000;
  }

  get state(): PlaybackState {
    return this.playbackState;
  }

  get backend(): RenderBackend | null {
    return this.renderer?.backend ?? null;
  }

  get streamInfo(): StreamInfo | null {
    return this.info;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    cancelAnimationFrame(this.rafId);
    this.stopTicker();
    document.removeEventListener('visibilitychange', this.handleVisibility);
    this.transport?.close();
    this.transport = null;
    this.resetMedia();
    if (this.videoDecoder && this.videoDecoder.state !== 'closed') this.videoDecoder.close();
    if (this.audioDecoder && this.audioDecoder.state !== 'closed') this.audioDecoder.close();
    this.output.close();
    this.renderer?.destroy();
    this.renderer = null;
  }

  // ---- Internals ----

  private get positionUs(): number {
    if (this.playbackState === 'playing') {
      const clock = this.output.clockUs();
      if (clock !== null) return Math.min(clock, this.durationUs);
      return Math.min(this.pausedPositionUs, this.durationUs);
    }
    return Math.min(this.pausedPositionUs, this.durationUs);
  }

  private async startPlayback(mediaUs: number): Promise<void> {
    try {
      await this.output.start(mediaUs);
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (this.destroyed) return;
    this.setState('playing');
    this.sendProgress();
  }

  private seekInternal(time: number): void {
    if (!this.info) return;
    const maxTime = Math.max(0, this.durationUs / 1_000_000 - 0.05);
    const clamped = Math.min(Math.max(0, time), maxTime);
    this.autoPlayOnInfo = this.playbackState === 'playing';
    this.resetMedia();
    this.pausedPositionUs = clamped * 1_000_000;
    this.transport?.send({ type: 'seek', time: clamped });
    this.sendProgress();
  }

  /** Tell the server where playback is, so it sends only a small lead ahead. */
  private sendProgress(): void {
    if (!this.info || this.destroyed) return;
    this.lastProgressSentMs = performance.now();
    const time = Math.min(Math.max(0, this.position), Math.max(0, this.duration - 0.05));
    this.transport?.send({ type: 'progress', time, paused: this.playbackState !== 'playing' });
  }

  private setState(next: PlaybackState): void {
    if (this.playbackState === next) return;
    this.playbackState = next;
    this.emit('state', next);
  }

  private emit<E extends keyof YumeEventMap>(event: E, payload: YumeEventMap[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        (listener as (value: YumeEventMap[E]) => void)(payload);
      } catch (err) {
        console.error(`[YumeStream] "${event}" listener failed:`, err);
      }
    }
  }

  // ---- Server messages ----

  private onMessage(message: ServerMessage): void {
    switch (message.type) {
      case 'welcome':
        this.connectResolve?.();
        this.connectResolve = null;
        this.connectReject = null;
        break;
      case 'info':
        this.onInfo(message.info);
        break;
      case 'end':
        if (message.epoch === this.currentEpoch) {
          this.endedReceived = true;
          this.enqueueAudio({ kind: 'end' });
        }
        break;
      case 'error': {
        const error = new Error(`${message.code}: ${message.message}`);
        if (this.connectReject) {
          const reject = this.connectReject;
          this.connectReject = null;
          this.connectResolve = null;
          reject(error);
        }
        this.emit('error', error);
        break;
      }
      default:
        // interrupt and subtitle messages arrive in later steps.
        break;
    }
  }

  private onInfo(info: StreamInfo): void {
    const wasPlaying = this.playbackState === 'playing';
    const autoPlay = wasPlaying || this.autoPlayOnInfo;
    this.autoPlayOnInfo = false;

    const startUs = info.attributes.startTime * 1_000_000;
    this.info = info;
    this.currentEpoch = info.attributes.epoch;
    this.durationUs = info.attributes.duration * 1_000_000;

    this.resetMedia();
    this.pausedPositionUs = Math.min(Math.max(0, startUs), this.durationUs);
    // A new epoch restarts both decoders with fresh config packets.
    this.videoConfigured = false;
    this.audioConfigured = false;

    if (autoPlay) {
      void this.startPlayback(this.pausedPositionUs);
    } else if (!wasPlaying && this.playbackState === 'ended') {
      this.setState('paused');
    }

    this.emit('info', info);
  }

  // ---- Media packets ----

  private onPacket(header: PacketHeader, payload: Uint8Array): void {
    if (header.version !== PACKET_VERSION) return;
    if (header.epoch !== this.currentEpoch) return; // packet from an old plan
    const isConfig = (header.flags & PacketFlags.Config) !== 0;
    const isKeyframe = (header.flags & PacketFlags.Keyframe) !== 0;

    if (header.track === PacketTrack.Video) {
      if (!this.videoOn) return;
      this.abr.noteMedia(header.timestampUs + header.durationUs);
      if (isConfig) this.configureVideo(payload, header);
      else this.decodeVideo(payload, header, isKeyframe);
    } else if (header.track === PacketTrack.Audio) {
      this.abr.noteMedia(header.timestampUs + header.durationUs);
      if (isConfig) {
        this.enqueueAudio({ kind: 'config', description: new Uint8Array(payload) });
      } else {
        this.enqueueAudio({
          kind: 'packet',
          data: new Uint8Array(payload),
          timestampUs: header.timestampUs,
          durationUs: header.durationUs,
        });
      }
    }
  }

  private configureVideo(avcC: Uint8Array, header: PacketHeader): void {
    const info = this.info;
    if (!info) return;
    const renditions = info.attributes.renditions;
    const rendition =
      renditions.find((r) => r.index === header.rendition) ?? renditions[renditions.length - 1] ?? null;
    if (!rendition) return;
    const switching = this.videoRendition !== null && this.videoRendition !== rendition.index;

    if (!this.videoDecoder) {
      this.videoDecoder = new VideoDecoder({
        output: (frame) => this.onVideoFrame(frame),
        error: (err) => this.emit('error', err),
      });
    }
    try {
      if (this.videoDecoder.state === 'configured') this.videoDecoder.reset();
      this.videoDecoder.configure({
        codec: rendition.codec,
        codedWidth: rendition.width,
        codedHeight: rendition.height,
        optimizeForLatency: true,
        // AVC codec registration: packets are Annex B, so no avcC description is needed.
        avc: { format: 'annexb' },
      } as VideoDecoderConfig);
      this.videoConfigured = true;
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
    void avcC;

    if (switching) {
      // Old-rendition frames at or after the switch point are replaced by the new rendition.
      const remaining: BufferedFrame[] = [];
      for (const buffered of this.frames) {
        if (buffered.tsUs >= header.timestampUs) buffered.frame.close();
        else remaining.push(buffered);
      }
      this.frames = remaining;
    }
    if (this.videoRendition !== rendition.index) {
      this.videoRendition = rendition.index;
      if (this.targetRendition === null || this.targetRendition === rendition.index) {
        this.targetRendition = rendition.index;
      }
      this.emit('quality', {
        rendition: rendition.index,
        bitrate: rendition.bitrate,
        auto: this.qualityMode === 'auto',
      });
    }
  }

  /** Add one audio item and drain the queue in order. */
  private enqueueAudio(item: AudioItem): void {
    this.audioQueue.push(item);
    void this.drainAudio();
  }

  /**
   * Process audio items in arrival order. Packets decode at once; a config
   * flushes the decoder first, then resets and configures it for the new
   * segment. Items that arrive during that wait stay in the queue.
   */
  private async drainAudio(): Promise<void> {
    if (this.audioProcessing) return;
    this.audioProcessing = true;
    const token = this.audioWorkerToken;
    try {
      while (this.audioQueue.length > 0) {
        if (this.destroyed || this.audioWorkerToken !== token) return;
        const item = this.audioQueue.shift()!;
        if (item.kind === 'config') {
          await this.configureAudio(item.description, token);
        } else if (item.kind === 'packet') {
          this.decodeAudio(item.data, item.timestampUs, item.durationUs);
        } else {
          await this.markAudioEnd(token);
        }
      }
    } finally {
      if (this.audioWorkerToken === token) this.audioProcessing = false;
    }
  }

  private async configureAudio(opusHead: Uint8Array, token: number): Promise<void> {
    if (!this.info) return;
    if (!this.audioDecoder) {
      this.audioDecoder = new AudioDecoder({
        output: (data) => this.output.enqueue(data),
        error: (err) => this.emit('error', err),
      });
    }
    const decoder = this.audioDecoder;
    // Each audio segment is encoded on its own. Flush the previous segment's
    // packets, then reset and configure so the new segment starts clean (its
    // pre-skip is skipped and no state leaks from the old segment).
    if (decoder.state === 'configured') {
      try {
        await decoder.flush();
      } catch {
        // reset() or close() cancelled the flush (seek, epoch change, destroy).
        return;
      }
      if (this.destroyed || this.audioWorkerToken !== token) return;
    }
    try {
      if (decoder.state === 'configured') decoder.reset();
      decoder.configure({
        codec: 'opus',
        sampleRate: 48000,
        numberOfChannels: this.info.attributes.audio?.channels ?? 2,
        description: new Uint8Array(opusHead),
      });
      this.audioConfigured = true;
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  private decodeVideo(data: Uint8Array, header: PacketHeader, keyframe: boolean): void {
    if (!this.videoDecoder || !this.videoConfigured) return;
    try {
      this.videoDecoder.decode(
        new EncodedVideoChunk({
          type: keyframe ? 'key' : 'delta',
          timestamp: header.timestampUs,
          duration: header.durationUs,
          data: new Uint8Array(data),
        }),
      );
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  private decodeAudio(data: Uint8Array, timestampUs: number, durationUs: number): void {
    if (!this.audioDecoder || !this.audioConfigured) return;
    try {
      this.audioDecoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: timestampUs,
          duration: durationUs,
          data,
        }),
      );
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  private onVideoFrame(frame: VideoFrame): void {
    if (!this.videoOn) {
      frame.close();
      return;
    }
    const frameRate = this.info?.attributes.video.frameRate ?? 30;
    const durUs = frame.duration ?? Math.round(1_000_000 / frameRate);
    this.frames.push({ frame, tsUs: frame.timestamp, durUs });
  }

  /** Ask the server to use `index` from the current playback position on. */
  private sendRendition(index: number): void {
    this.targetRendition = index;
    const time = Math.min(Math.max(0, this.position), Math.max(0, this.duration - 0.05));
    this.transport?.send({ type: 'selectRendition', index, time });
  }

  /** ABR: check the media lead and step the rendition up or down when needed. */
  private updateAbr(nowMs: number): void {
    if (this.qualityMode !== 'auto' || !this.info || !this.videoOn) return;
    if (this.playbackState !== 'playing') return;
    // Near the end of the stream the lead is small because little media is left,
    // not because the connection is slow.
    if (this.endedReceived || this.durationUs - this.positionUs < 2_000_000) return;
    if (nowMs - this.lastAbrCheckMs < ABR_CHECK_INTERVAL_MS) return;
    this.lastAbrCheckMs = nowMs;
    const renditions = this.info.attributes.renditions;
    if (renditions.length < 2) return;
    // Wait for a requested switch to arrive before deciding again.
    if (this.videoRendition === null || this.targetRendition !== this.videoRendition) return;
    const next = this.abr.decide(nowMs, this.positionUs, renditions, this.videoRendition);
    if (next !== null) this.sendRendition(next);
  }

  private resetMedia(): void {
    this.mediaGeneration++;
    if (this.videoDecoder && this.videoDecoder.state === 'configured') this.videoDecoder.reset();
    this.videoConfigured = false;
    this.audioWorkerToken++;
    this.audioQueue = [];
    this.audioProcessing = false;
    if (this.audioDecoder && this.audioDecoder.state === 'configured') this.audioDecoder.reset();
    this.audioConfigured = false;
    for (const buffered of this.frames) buffered.frame.close();
    this.frames = [];
    if (this.renderedFrame) {
      this.renderedFrame.frame.close();
      this.renderedFrame = null;
    }
    this.output.reset();
    this.abr.resetMedia();
    this.endedReceived = false;
    this.endedEmitted = false;
  }

  // ---- Playback loops ----

  /**
   * Timer worker that keeps audio scheduling, progress and state checks
   * running while the tab is hidden (requestAnimationFrame is paused there).
   */
  private startTicker(): void {
    const startFallback = (): void => {
      if (this.fallbackTimer === null && !this.destroyed) {
        this.fallbackTimer = setInterval(() => this.servicePlayback(), TICK_INTERVAL_MS);
      }
    };
    try {
      const url = URL.createObjectURL(new Blob([TICK_WORKER_SOURCE], { type: 'text/javascript' }));
      this.tickWorkerUrl = url;
      const worker = new Worker(url);
      this.tickWorker = worker;
      worker.onmessage = () => {
        if (!this.destroyed) this.servicePlayback();
      };
      worker.onerror = () => {
        worker.terminate();
        if (this.tickWorker === worker) this.tickWorker = null;
        startFallback();
      };
      worker.postMessage({ type: 'start', interval: TICK_INTERVAL_MS });
    } catch {
      startFallback();
    }
  }

  private stopTicker(): void {
    if (this.tickWorker) {
      this.tickWorker.terminate();
      this.tickWorker = null;
    }
    if (this.tickWorkerUrl) {
      URL.revokeObjectURL(this.tickWorkerUrl);
      this.tickWorkerUrl = null;
    }
    if (this.fallbackTimer !== null) {
      clearInterval(this.fallbackTimer);
      this.fallbackTimer = null;
    }
  }

  private readonly handleVisibility = (): void => {
    if (this.destroyed) return;
    this.output.ensureRunning();
    if (!document.hidden) this.servicePlayback();
  };

  private readonly frameLoop = (): void => {
    if (this.destroyed) return;
    this.rafId = requestAnimationFrame(this.frameLoop);
    this.servicePlayback();
    if (!document.hidden) this.renderAt(this.positionUs);
  };

  /**
   * Audio scheduling, progress reporting, ABR and end detection. Driven by
   * both the ticker worker and requestAnimationFrame; the calls are safe to
   * repeat because scheduling and progress are guarded by time checks.
   */
  private servicePlayback(): void {
    if (this.destroyed) return;
    const nowMs = performance.now();
    const posUs = this.positionUs;
    this.output.ensureRunning();
    this.output.schedule();
    if (document.hidden) this.trimExpiredFrames(posUs);
    this.updateAbr(nowMs);
    if (this.playbackState === 'playing' && nowMs - this.lastProgressSentMs >= PROGRESS_INTERVAL_MS) {
      this.sendProgress();
    }

    if (
      this.playbackState === 'playing' &&
      this.endedReceived &&
      !this.endedEmitted &&
      posUs >= this.durationUs - 20_000
    ) {
      this.endedEmitted = true;
      this.pausedPositionUs = this.durationUs;
      this.output.pause();
      this.setState('ended');
      this.sendProgress();
      this.emit('ended', undefined);
    }
  }

  /** Wait for the audio decoder to drain, then let the stretcher flush its tail. */
  private async markAudioEnd(token: number): Promise<void> {
    const decoder = this.audioDecoder;
    if (!decoder || decoder.state !== 'configured' || !this.audioConfigured) {
      if (!this.destroyed && this.audioWorkerToken === token) this.output.markEndOfStream();
      return;
    }
    try {
      await decoder.flush();
    } catch {
      // A reset or seek cancelled the flush; the next epoch sends its own end.
      return;
    }
    if (!this.destroyed && this.audioWorkerToken === token) this.output.markEndOfStream();
  }

  private trimExpiredFrames(posUs: number): void {
    while (this.frames.length > 0 && this.frames[0]!.tsUs + this.frames[0]!.durUs <= posUs) {
      this.frames.shift()!.frame.close();
    }
  }

  private renderAt(posUs: number): void {
    // Frames that ended before the current position were skipped (or are late).
    this.trimExpiredFrames(posUs);

    let chosenIndex = -1;
    for (let i = 0; i < this.frames.length; i++) {
      if (this.frames[i]!.tsUs <= posUs + 1_000) chosenIndex = i;
      else break;
    }
    if (chosenIndex < 0) return;

    const chosen = this.frames[chosenIndex]!;
    if (chosen.frame !== this.renderedFrame?.frame && this.renderer) {
      try {
        this.renderer.render(chosen.frame);
      } catch (err) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      }
      if (this.renderedFrame) this.renderedFrame.frame.close();
      this.renderedFrame = chosen;
    }

    const removed = this.frames.splice(0, chosenIndex + 1);
    for (const buffered of removed) {
      if (buffered.frame !== this.renderedFrame?.frame) buffered.frame.close();
    }
  }

  private onClose(code: number, reason: string): void {
    if (this.destroyed) return;
    const error = new Error(`Connection closed (${code}${reason ? `: ${reason}` : ''})`);
    if (this.connectReject) {
      const reject = this.connectReject;
      this.connectReject = null;
      this.connectResolve = null;
      reject(error);
    }
    this.emit('error', error);
  }
}
