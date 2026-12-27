/**
 * @yume-stream/client
 *
 * Browser client: WebSocket control transport, HLS (m3u8 + fMP4) fetcher
 * and demuxer, WebCodecs decoding (H.264 + AAC), WebGPU / WebGL2 rendering
 * and the playback clock.
 *
 * The server is a controller: it sends the plan (runs, mutes, interrupts) and
 * plan changes over the WebSocket. The client fetches media from the CDN URLs
 * in the stream info and decodes it locally.
 */

import {
  PROTOCOL_VERSION,
  type ClientMessage,
  type Instruction,
  type InterruptInfo,
  type MuteInterval,
  type ServerMessage,
  type SourceAttributes,
  type StreamId,
  type StreamInfo,
  type SubtitleTrackId,
  type TrackRun,
} from '@yume-stream/protocol';
import { AbrController } from './abr.js';
import { AudioOutput, type AudioDiagnostics } from './audio.js';
import { FrameCompositor } from './compositor.js';
import {
  DEFAULT_FILTER_STRENGTH,
  isVideoFilterId,
  type FilterOptions,
  type VideoFilterId,
} from './filters.js';
import {
  createRenderer,
  type FrameRenderer,
  type GpuEffectDescriptor,
  type RenderBackend,
} from './renderer.js';
import { SubtitleController, type SubtitleCueEvent, type SubtitleTrackEvent } from './subtitle-controller.js';
import type { OctopusOptions } from './subtitle-octopus.js';
import type { SubtitleCue } from './subtitle-parse.js';
import type { SubtitleStyle } from './subtitle-render.js';
import { segmentAt } from './hls.js';
import { demuxSegment } from './mp4.js';
import { HlsMediaLoader } from './media-loader.js';
import { StreamTransport } from './transport.js';

export type {
  RenderBackend,
  RendererStats,
  GpuEffectContext,
  GpuEffectDescriptor,
  GpuEffectPipeline,
  Size,
} from './renderer.js';
export type { FilterOptions, VideoFilterId } from './filters.js';
export type { AudioDiagnostics } from './audio.js';
export type { SubtitleTrackEvent, SubtitleCueEvent } from './subtitle-controller.js';
export type { OctopusOptions } from './subtitle-octopus.js';
export type { SubtitleCue } from './subtitle-parse.js';
export type { SubtitleStyle } from './subtitle-render.js';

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

/** Steps of a rendition switch. */
export type QualitySwitchPhase = 'pending' | 'applying' | 'waiting' | 'done' | 'cancelled';

/** Payload of the `qualitySwitch` event: a rendition switch is starting or ending. */
export interface QualitySwitchEvent {
  /** Rendition that the switch goes to. */
  rendition: number;
  /** Rendition that was active before the switch, or null before the first config. */
  from: number | null;
  /** True when the switch came from ABR, false for a manual choice. */
  auto: boolean;
  /**
   * True only during the visible hiccup (`waiting`): the old frames are used
   * up, no frame of the new rendition has been on screen for about 100 ms,
   * and the first new frame has not been rendered yet. A spinner can be shown
   * while this is true.
   */
  active: boolean;
  phase: QualitySwitchPhase;
  /** For a finished switch: time between the last old frame and the first new frame, in ms. */
  gapMs?: number;
}

/** Why the picture is not advancing. */
export type StallReason = 'buffering' | 'quality-switch' | 'network' | 'decode' | 'unknown';

/** Payload of the `stall` event: the picture stopped or started moving again. */
export interface StallEvent {
  /** True when the stall starts, false when playback runs again. */
  active: boolean;
  reason: StallReason;
  /** Human-readable cause with numbers, e.g. the lead and the playback rate. */
  detail: string;
  /** Playback position when the stall started or ended, in seconds. */
  position: number;
  playbackRate: number;
  /** For the end event: time since the last rendered frame, in ms. */
  gapMs?: number;
}

/** How often ABR checks the media lead, in milliseconds. */
const ABR_CHECK_INTERVAL_MS = 500;
/** How often the playhead is sent to the server, in milliseconds. */
const PROGRESS_INTERVAL_MS = 500;
/** How often the playback service runs from the ticker worker, in milliseconds. */
const TICK_INTERVAL_MS = 50;
/** A gap without a rendered frame shorter than this is only frame jitter, not a visible stall. */
const STALL_THRESHOLD_MS = 100;
/** Media buffered ahead of the playhead before video starts or resumes, in microseconds. */
const BUFFER_AHEAD_US = 10_000_000;
/** Accepted shortfall against the buffer goal (packet and duration rounding), in microseconds. */
const BUFFER_SLACK_US = 100_000;
/** How far ahead of the playhead video packets are decoded, in microseconds. */
const DECODE_AHEAD_US = 2_000_000;
/** Maximum video chunks in the decoder queue before new packets wait in the packet queue. */
const MAX_DECODE_QUEUE = 16;
/** Media fetched ahead of the playhead while playing, in microseconds. */
const PLAYING_LEAD_US = 12_000_000;
/** Media fetched ahead of the playhead while paused or idle, in microseconds. */
const PAUSED_LEAD_US = 1_500_000;
/** How often an idle pump checks whether the lead window moved, in milliseconds. */
const PUMP_IDLE_MS = 40;
/** A decoded frame this far ahead of the playhead still counts as usable video. */
const FRAME_GAP_TOLERANCE_US = 500_000;
/** Time after a hold starts before ABR may step down while buffering, in milliseconds. */
const ABR_HOLD_GRACE_MS = 2500;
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
  /** Optional token sent in hello. The current server does not validate it. */
  token?: string;
  /** Start position on the effective timeline, in seconds. Default 0. */
  startTime?: number;
  /** Subtitle options: text style for SRT/VTT, SubtitlesOctopus URLs for ASS/SSA. */
  subtitles?: {
    style?: SubtitleStyle;
    octopus?: OctopusOptions;
  };
}

/** Options of `screenshot()`. */
export interface ScreenshotOptions {
  /** Include the selected subtitle layer on top of the filtered video. Default true. */
  includeSubtitles?: boolean;
  /** Image type. Default 'image/png'. */
  type?: 'image/png' | 'image/jpeg';
  /** JPEG quality between 0 and 1. Ignored for PNG. */
  quality?: number;
}

/** Snapshot of playback timing, queues and network state, for diagnostics. */
export interface YumeDiagnostics {
  /** Milliseconds since page load (performance.now()). */
  nowMs: number;
  state: PlaybackState;
  positionUs: number;
  durationUs: number;
  epoch: number;
  quality: QualityChoice;
  activeRendition: number | null;
  targetRendition: number | null;
  videoEnabled: boolean;
  /** Active post-processing filter. */
  filter: VideoFilterId;
  /** External GPU effect name, or null when none is set. */
  gpuEffect: string | null;
  /** True while the external GPU effect runs (WebGPU only). */
  gpuEffectActive: boolean;
  /** Current render output size (video canvas) in pixels. */
  outputWidth: number;
  outputHeight: number;
  /** Smoothed GPU time per drawn frame, in milliseconds, or null. */
  gpuRenderMs: number | null;
  /** Frames skipped because the GPU was still busy with the previous frame. */
  gpuSkippedFrames: number;
  /** Frames finished on the GPU (WebGPU only). */
  gpuFrames: number;
  rate: number;
  videoConfigured: boolean;
  audioConfigured: boolean;
  framesBuffered: number;
  videoDecodeQueue: number;
  audioDecodeQueue: number;
  /** Audio items waiting in the client queue (config/packet/end). */
  audioQueue: number;
  audioProcessing: boolean;
  /** True while a stall holds the clock, audio and position (waiting for buffer). */
  buffering: boolean;
  /** Encoded video packets received but not decoded yet. */
  videoPacketsQueued: number;
  /** Received video ahead of the playhead for the current rendition, in microseconds. */
  renditionLeadUs: number | null;
  /** Received media ahead of the playhead, per track, in microseconds. */
  mediaEndLeadUs: { video: number | null; audio: number | null };
  lastVideoPacketAgeMs: number | null;
  lastVideoKeyframeAgeMs: number | null;
  lastAudioPacketAgeMs: number | null;
  lastAudioConfigAgeMs: number | null;
  lastVideoFrameAgeMs: number | null;
  lastAudioDataAgeMs: number | null;
  lastRenderAgeMs: number | null;
  /** Smoothed video decode time: submit to output frame, in milliseconds. */
  videoDecodeMs: number | null;
  wsReadyState: number | null;
  wsBufferedAmount: number;
  audio: AudioDiagnostics;
  visibility: DocumentVisibilityState;
  endedReceived: boolean;
  /** Selected subtitle track, or null when subtitles are off. */
  subtitleTrack: SubtitleTrackId | null;
  /** True when the selected subtitle track data is loaded. */
  subtitleLoaded: boolean;
  /** Number of cues active at the current position. */
  activeCues: number;
  lastError: string | null;
}

export interface YumeEventMap {
  /** Full stream state: sent on connect and after every plan change (new epoch). */
  info: StreamInfo;
  state: PlaybackState;
  /** The rendition in use changed (manual choice, ABR or server default). */
  quality: QualityEvent;
  /** A rendition switch started, reached the decoder or ended (use `active` for a spinner). */
  qualitySwitch: QualitySwitchEvent;
  /** The picture stopped advancing or started again (any cause: quality switch, network, decode). */
  stall: StallEvent;
  /** An interrupt was added or cancelled by a plan change (session or stream). */
  interrupt: InterruptInfo;
  /** Subtitle track selection or its loaded state changed. */
  subtitleTrack: SubtitleTrackEvent;
  /** The active timed text cues changed at the current position. */
  cue: SubtitleCueEvent;
  ended: undefined;
  error: Error;
}

interface BufferedFrame {
  frame: VideoFrame;
  tsUs: number;
  durUs: number;
}

type VideoQueueItem =
  | {
      kind: 'packet';
      data: Uint8Array;
      timestampUs: number;
      durationUs: number;
      keyframe: boolean;
    }
  | {
      kind: 'config';
      avcC: Uint8Array;
      timestampUs: number;
      rendition: number;
    };

type AudioItem =
  | {
      kind: 'config';
      description: Uint8Array;
      timestampUs: number;
      codec: string;
      sampleRate: number;
      channels: number;
    }
  | { kind: 'packet'; data: Uint8Array; timestampUs: number; durationUs: number }
  | { kind: 'end' };

/** Sort muted ranges by track and start, and merge overlapping ranges on the same track. */
function mergeMutes(input: MuteInterval[]): MuteInterval[] {
  const sorted = [...input].sort((a, b) => (a.track === b.track ? a.start - b.start : a.track < b.track ? -1 : 1));
  const out: MuteInterval[] = [];
  for (const mute of sorted) {
    const last = out[out.length - 1];
    if (last && last.track === mute.track && mute.start <= last.end + 1e-6) {
      if (mute.end > last.end) last.end = mute.end;
    } else {
      out.push({ ...mute });
    }
  }
  return out;
}

export class YumeStream {
  private readonly options: YumeStreamOptions;
  private readonly output = new AudioOutput();
  private transport: StreamTransport | null = null;
  private renderer: FrameRenderer | null = null;
  private compositor: FrameCompositor | null = null;
  private subtitles: SubtitleController | null = null;
  /** True after the video renderer drew a new frame on the video canvas. */
  private videoDirty = false;
  /** True when the subtitle layer must be recomposed (selection or async draw). */
  private subtitleVisualDirty = false;
  /** Active video filter; applies to video frames only, never to subtitles. */
  private videoFilter: VideoFilterId = 'none';
  /** Active filter strength (see FilterOptions.strength). */
  private filterStrengthValue = 1;
  /** External GPU effect chain (WebGPU only). */
  private gpuEffect: GpuEffectDescriptor | null = null;
  /** True after a filter change, so the current frame is drawn again. */
  private filterDirty = false;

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
  /** True while a queued video config waits for the decoder to drain, so no reset loses frames. */
  private videoConfigBusy = false;

  /** Received video configs and packets, processed in arrival order; packets are decoded only up to DECODE_AHEAD_US ahead of the playhead. */
  private videoPackets: VideoQueueItem[] = [];
  /** Media end of the video packets received for the current rendition, in microseconds. */
  private renditionEndUs = 0;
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

  // Diagnostics timing (performance.now() of the last event of each kind).
  private lastVideoPacketMs: number | null = null;
  private lastVideoKeyframeMs: number | null = null;
  private lastAudioPacketMs: number | null = null;
  private lastAudioConfigMs: number | null = null;
  private lastVideoFrameMs: number | null = null;
  private lastAudioDataMs: number | null = null;
  private lastRenderMs: number | null = null;
  /** Decode submit times keyed by frame timestamp, for videoDecodeMs. */
  private decodeSubmittedMs = new Map<number, number>();
  /** Smoothed video decode time in milliseconds, or null before the first frame. */
  private decodeMsAvg: number | null = null;
  /** When the current playing run started, used when no frame was rendered yet. */
  private playbackStartedMs: number | null = null;
  /** Media time where the current playing run started; no stall before it moves. */
  private playbackStartUs = 0;
  /** When the playhead first moved after start; the startup lead is not a stall. */
  private firstPositionMoveMs: number | null = null;
  private seeking = false;
  private activeStall: StallEvent | null = null;
  /** Frozen position while a stall holds the playback clock, or null when the clock runs. */
  private heldPositionUs: number | null = null;
  /** When the current hold started, in performance.now() milliseconds. */
  private holdStartedMs = 0;
  /** True while resumeHold() waits for the audio context. */
  private resuming = false;
  /** True after a rendition request until the server's new video config arrives. */
  private pendingRendition = false;
  private mediaEndUs = { video: 0, audio: 0 };
  private lastErrorText: string | null = null;

  // Quality / ABR
  private qualityMode: 'auto' | 'manual' = 'auto';
  private manualQuality: number | null = null;
  /** Rendition requested from the server; becomes `videoRendition` when its config arrives. */
  private targetRendition: number | null = null;
  /** Rendition of the last video config packet (the rendition being decoded). */
  private videoRendition: number | null = null;
  /** Switch that is requested or being applied, used by the `qualitySwitch` event. */
  private activeQualitySwitch: {
    rendition: number;
    from: number | null;
    auto: boolean;
    phase: 'pending' | 'applying' | 'waiting';
    /** Media time of the new rendition's config packet, in microseconds. */
    timeUs: number | null;
  } | null = null;
  private readonly abr = new AbrController();
  private lastAbrCheckMs = 0;

  /** HLS playlists, init segments and media segments fetched from the CDN. */
  private readonly loader = new HlsMediaLoader();
  /** Bumped on every pump restart; an old pump stops when its token is stale. */
  private videoPumpToken = 0;
  private audioPumpToken = 0;
  private videoPumpFinished = false;
  private audioPumpFinished = false;
  private audioEndQueued = false;
  /** Last `buffered` value reported to the server, in microseconds. */
  private lastBufferedReportUs = 0;
  private pumpErrorText: string | null = null;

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
    const compositor = new FrameCompositor(this.options.canvas);
    this.compositor = compositor;
    this.subtitles = new SubtitleController({
      canvas: compositor.textCanvas,
      context: compositor.textContext,
      assCanvas: compositor.assCanvas,
      style: this.options.subtitles?.style ?? {},
      ...(this.options.subtitles?.octopus ? { octopus: this.options.subtitles.octopus } : {}),
      requestTrack: async (trackId) => {
        const track = this.info?.attributes.subtitles.find((entry) => entry.id === trackId);
        if (!track) throw new Error(`No subtitle track "${trackId}" in this stream`);
        const response = await fetch(track.uri);
        if (!response.ok) throw new Error(`HTTP ${response.status} for subtitle ${track.uri}`);
        const text = await response.text();
        return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
      },
      emitTrack: (event) => {
        this.subtitleVisualDirty = true;
        this.emit('subtitleTrack', event);
      },
      emitCue: (event) => this.emit('cue', event),
      emitError: (error) => this.emit('error', error),
      onOverlayDrawn: () => {
        this.subtitleVisualDirty = true;
      },
      getCanvasSize: () => ({
        width: this.compositor?.videoWidth ?? 0,
        height: this.compositor?.videoHeight ?? 0,
      }),
    });
    this.renderer = await createRenderer(compositor.videoCanvas);
    this.renderer.setFilter(this.videoFilter, { strength: this.filterStrengthValue });
    this.renderer.setGpuEffect(this.gpuEffect);

    const transport = new StreamTransport(this.options.url, {
      onMessage: (message) => this.onMessage(message),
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
    // Tell the server the start position right away, so a late instruction
    // before play starts from this point.
    const initial = this.options.startTime ?? 0;
    transport.send({ type: 'progress', time: initial, paused: true, buffered: initial });
    this.rafId = requestAnimationFrame(this.frameLoop);
    this.startTicker();
    document.addEventListener('visibilitychange', this.handleVisibility);

    await welcomed;
  }

  /** Start or resume playback. Audio is enabled here, so call it from a user gesture. */
  async play(): Promise<void> {
    if (!this.info || this.destroyed || this.playbackState === 'playing') return;
    if (this.playbackState === 'ended') {
      // Restart from the beginning locally, then play when the buffer is ready.
      this.seekInternal(0);
      await this.startPlayback(0);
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

  /**
   * Send session-level interrupt instructions (mute, insert, cut) to the
   * server. They change only this session. The server starts a new epoch at
   * the current position; playback continues with the new plan.
   */
  applySchedule(instructions: Instruction[], options: { replace?: boolean } = {}): void {
    if (!this.info || this.destroyed) return;
    this.transport?.send({
      type: 'schedule',
      schedule: {
        scope: 'session',
        ...(options.replace === true ? { replace: true } : {}),
        instructions,
      },
    });
  }

  /** Remove one of this session's interrupt instructions by ID. */
  cancelInstruction(id: string): void {
    if (!this.info || this.destroyed) return;
    this.transport?.send({ type: 'cancelInstruction', id });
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

  /** True while a rendition switch is requested or being applied. */
  get qualitySwitching(): boolean {
    return this.activeQualitySwitch !== null;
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
      this.videoPumpToken++;
      this.videoPumpFinished = true;
      for (const buffered of this.frames) buffered.frame.close();
      this.frames = [];
      this.videoPackets = [];
      if (this.videoDecoder && this.videoDecoder.state === 'configured') this.videoDecoder.reset();
      this.videoConfigured = false;
      this.decodeSubmittedMs.clear();
      this.renditionEndUs = 0;
      this.mediaEndUs.video = 0;
      this.cancelQualitySwitch();
      this.endStall();
      this.abr.resetAll();
      this.updateEnded();
      // Audio continues without video: let the clock run again.
      if (this.heldPositionUs !== null && this.playbackState === 'playing') void this.resumeHold();
      return;
    }
    this.videoPumpFinished = false;
    this.videoConfigured = false;
    this.renditionEndUs = 0;
    this.mediaEndUs.video = 0;
    const renditions = this.info?.attributes.renditions ?? [];
    if (renditions.length > 0) {
      const index = this.targetRendition ?? this.videoRendition ?? renditions[renditions.length - 1]!.index;
      const posUs = this.positionUs;
      if (this.playbackState === 'playing' && this.heldPositionUs === null) {
        // Video starts again from this position: hold audio/clock until its buffer fills.
        this.beginHold(posUs, 'buffering', this.bufferDetail(posUs));
      }
      this.pendingRendition = true;
      this.videoPackets = [];
      this.mediaEndUs.video = posUs;
      this.renditionEndUs = posUs;
      this.abr.resetMedia();
      this.startVideoPump(posUs);
    }
  }

  get videoEnabled(): boolean {
    return this.videoOn;
  }

  /**
   * Set a post-processing filter on the video image: 'none', 'grayscale',
   * 'sepia', 'invert', 'blur' or 'saturation'. The filter runs in the video
   * renderer, before the subtitle overlay, so subtitles are not filtered.
   * `options.strength` tunes filters that support it (saturation, blur).
   * Throws on an unknown filter name or a bad strength.
   */
  setFilter(filter: VideoFilterId, options: FilterOptions = {}): void {
    if (!isVideoFilterId(filter)) throw new Error(`Unknown video filter: ${String(filter)}`);
    const strength = options.strength ?? DEFAULT_FILTER_STRENGTH[filter];
    if (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0) {
      throw new Error(`Filter strength must be a non-negative number, got: ${String(options.strength)}`);
    }
    if (this.videoFilter === filter && this.filterStrengthValue === strength) return;
    this.videoFilter = filter;
    this.filterStrengthValue = strength;
    this.filterDirty = true;
    this.renderer?.setFilter(filter, { strength });
  }

  /**
   * Set or clear an external GPU effect chain (for example an Anime4K
   * upscaler). The effect runs on the WebGPU renderer only; the effect
   * output size (for example 3840x2160) becomes the render output size,
   * including subtitles and screenshots. On the WebGL2 fallback the renderer
   * logs a warning and skips the effect; built-in filters still work.
   * Pass null to remove the effect.
   */
  setGpuEffect(effect: GpuEffectDescriptor | null): void {
    if (effect) {
      if (typeof effect.name !== 'string' || effect.name.length === 0) {
        throw new Error('A GPU effect needs a name');
      }
      if (typeof effect.create !== 'function') {
        throw new Error(`GPU effect "${effect.name}" needs a create() function`);
      }
      const size = effect.outputSize;
      if (
        size &&
        (!Number.isFinite(size.width) || !Number.isFinite(size.height) ||
          size.width < 1 || size.height < 1)
      ) {
        throw new Error(`GPU effect "${effect.name}" has an invalid output size`);
      }
    }
    if (this.gpuEffect === effect) return;
    this.gpuEffect = effect;
    this.filterDirty = true;
    this.renderer?.setGpuEffect(effect);
  }

  /** Name of the external GPU effect, or null when none is set. */
  get effect(): string | null {
    return this.gpuEffect?.name ?? null;
  }

  /** Current video filter. */
  get filter(): VideoFilterId {
    return this.videoFilter;
  }

  /**
   * Capture the current frame as an image blob. The video filter is always
   * part of the image. With `includeSubtitles` (default true) the selected
   * subtitle layer is drawn on top; set it to false for the clean video.
   */
  async screenshot(options: ScreenshotOptions = {}): Promise<Blob> {
    if (this.destroyed) throw new Error('Client is destroyed');
    const compositor = this.compositor;
    if (!compositor || compositor.videoWidth === 0 || compositor.videoHeight === 0) {
      throw new Error('No video frame to capture yet');
    }
    const canvas = document.createElement('canvas');
    const overlay = this.subtitles?.overlayKind ?? 'none';
    const composed = compositor.composeTo(canvas, overlay, {
      includeSubtitles: options.includeSubtitles !== false,
    });
    if (!composed) throw new Error('No video frame to capture yet');
    const type = options.type ?? 'image/png';
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, type, options.quality);
    });
    if (!blob) throw new Error('Could not encode the screenshot');
    return blob;
  }

  /**
   * Select a subtitle track by ID, or null to turn subtitles off. Sends
   * `requestSubtitle` on first use and resolves when the track data is loaded.
   */
  async setSubtitleTrack(trackId: SubtitleTrackId | null): Promise<void> {
    if (this.destroyed) throw new Error('Client is destroyed');
    if (!this.subtitles) throw new Error('Call connect() first');
    await this.subtitles.selectTrack(trackId);
  }

  /** Selected subtitle track ID, or null when subtitles are off. */
  get subtitleTrack(): SubtitleTrackId | null {
    return this.subtitles?.trackId ?? null;
  }

  /** True when the selected subtitle track data is loaded. */
  get subtitleTrackLoaded(): boolean {
    return this.subtitles?.isLoaded ?? false;
  }

  /**
   * Timed text cues of a track on the effective (output) timeline, in
   * seconds. Uses the selected track when `trackId` is omitted. Loads the
   * track data on first use. Inserted clips split a cue into two entries.
   */
  getSubtitleCues(trackId?: SubtitleTrackId): Promise<SubtitleCue[]> {
    if (this.destroyed) return Promise.reject(new Error('Client is destroyed'));
    if (!this.subtitles) return Promise.reject(new Error('Call connect() first'));
    return this.subtitles.getCues(trackId);
  }

  /** Cues active at the current position for the selected track. */
  getActiveCues(): SubtitleCue[] {
    return this.subtitles?.getActiveCues(this.positionUs) ?? [];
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

  /** Active picture stall (any cause), or null while frames move normally. */
  get stalled(): StallEvent | null {
    return this.activeStall ? { ...this.activeStall } : null;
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

  /** Snapshot of timing, queues and network state, for diagnostics. */
  getDiagnostics(): YumeDiagnostics {
    const nowMs = performance.now();
    const age = (ms: number | null): number | null => (ms === null ? null : Math.round(nowMs - ms));
    const posUs = this.positionUs;
    const rendererStats = this.renderer?.getStats();
    return {
      nowMs: Math.round(nowMs),
      state: this.playbackState,
      positionUs: Math.round(posUs),
      durationUs: Math.round(this.durationUs),
      epoch: this.currentEpoch,
      quality: this.quality,
      activeRendition: this.videoRendition,
      targetRendition: this.targetRendition,
      videoEnabled: this.videoOn,
      filter: this.videoFilter,
      gpuEffect: rendererStats?.effect ?? this.gpuEffect?.name ?? null,
      gpuEffectActive: rendererStats?.effectActive ?? false,
      outputWidth: rendererStats?.outputWidth ?? 0,
      outputHeight: rendererStats?.outputHeight ?? 0,
      gpuRenderMs:
        rendererStats?.gpuMs === null || rendererStats?.gpuMs === undefined
          ? null
          : Math.round(rendererStats.gpuMs * 10) / 10,
      gpuSkippedFrames: rendererStats?.skippedFrames ?? 0,
      gpuFrames: rendererStats?.completedFrames ?? 0,
      rate: this.playbackRateValue,
      videoConfigured: this.videoConfigured,
      audioConfigured: this.audioConfigured,
      framesBuffered: this.frames.length,
      videoDecodeQueue: this.videoDecoder?.decodeQueueSize ?? 0,
      audioDecodeQueue: this.audioDecoder?.decodeQueueSize ?? 0,
      audioQueue: this.audioQueue.length,
      audioProcessing: this.audioProcessing,
      buffering: this.heldPositionUs !== null,
      videoPacketsQueued: this.videoPackets.length,
      renditionLeadUs:
        this.videoOn && this.renditionEndUs > 0 ? Math.round(this.renditionEndUs - posUs) : null,
      mediaEndLeadUs: {
        video: this.mediaEndUs.video > 0 ? Math.round(this.mediaEndUs.video - posUs) : null,
        audio: this.mediaEndUs.audio > 0 ? Math.round(this.mediaEndUs.audio - posUs) : null,
      },
      lastVideoPacketAgeMs: age(this.lastVideoPacketMs),
      lastVideoKeyframeAgeMs: age(this.lastVideoKeyframeMs),
      lastAudioPacketAgeMs: age(this.lastAudioPacketMs),
      lastAudioConfigAgeMs: age(this.lastAudioConfigMs),
      lastVideoFrameAgeMs: age(this.lastVideoFrameMs),
      lastAudioDataAgeMs: age(this.lastAudioDataMs),
      lastRenderAgeMs: age(this.lastRenderMs),
      videoDecodeMs: this.decodeMsAvg === null ? null : Math.round(this.decodeMsAvg * 10) / 10,
      wsReadyState: this.transport?.readyState ?? null,
      wsBufferedAmount: this.transport?.bufferedAmount ?? 0,
      audio: this.output.diagnostics(),
      visibility: document.visibilityState,
      endedReceived: this.endedReceived,
      subtitleTrack: this.subtitles?.trackId ?? null,
      subtitleLoaded: this.subtitles?.isLoaded ?? false,
      activeCues: this.subtitles?.getActiveCues(posUs).length ?? 0,
      lastError: this.lastErrorText,
    };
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
    this.subtitles?.destroy();
    this.subtitles = null;
    this.renderer?.destroy();
    this.renderer = null;
    this.compositor = null;
  }

  // ---- Internals ----

  private get positionUs(): number {
    if (this.playbackState === 'playing') {
      if (this.heldPositionUs !== null) return Math.min(this.heldPositionUs, this.durationUs);
      const clock = this.output.clockUs();
      if (clock !== null) return Math.min(clock, this.durationUs);
      return Math.min(this.pausedPositionUs, this.durationUs);
    }
    return Math.min(this.pausedPositionUs, this.durationUs);
  }

  /**
   * Start playback at `mediaUs`. Audio starts only when enough media is
   * buffered ahead; until then the player is in a buffering stall with the
   * clock held at `mediaUs`.
   */
  private async startPlayback(mediaUs: number): Promise<void> {
    const generation = this.mediaGeneration;
    try {
      await this.output.prepare();
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (this.destroyed || this.mediaGeneration !== generation) return;
    if (this.playbackState !== 'playing') this.setState('playing');
    this.sendProgress();
    if (!this.bufferReady(mediaUs)) {
      this.beginHold(mediaUs, 'buffering', this.bufferDetail(mediaUs));
      return;
    }
    this.heldPositionUs = null;
    await this.startAudioAt(mediaUs, generation);
  }

  private async startAudioAt(mediaUs: number, generation: number): Promise<void> {
    try {
      await this.output.start(mediaUs);
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (this.destroyed || this.mediaGeneration !== generation) return;
    this.heldPositionUs = null;
    this.playbackStartedMs = performance.now();
    this.playbackStartUs = mediaUs;
    this.firstPositionMoveMs = null;
    this.setState('playing');
    this.sendProgress();
  }

  /** True when the track is in a planned muted range at `posUs`. */
  private isMutedAt(track: 'video' | 'audio', posUs: number): boolean {
    const mutes = this.info?.mutes;
    if (!mutes || mutes.length === 0) return false;
    const pos = posUs / 1_000_000;
    for (const mute of mutes) {
      if (mute.track === track && pos >= mute.start && pos < mute.end) return true;
    }
    return false;
  }

  /**
   * Extend a media end with planned muted ranges that touch it, so a muted
   * track does not count as missing media. Takes and returns microseconds.
   */
  private coveredEndUs(track: 'video' | 'audio', baseUs: number): number {
    const mutes = this.info?.mutes;
    if (!mutes || mutes.length === 0) return baseUs;
    let endSec = baseUs / 1_000_000;
    const slackSec = BUFFER_SLACK_US / 1_000_000;
    let changed = true;
    while (changed) {
      changed = false;
      for (const mute of mutes) {
        if (mute.track !== track) continue;
        if (mute.start <= endSec + slackSec && mute.end > endSec) {
          endSec = mute.end;
          changed = true;
        }
      }
    }
    return Math.max(baseUs, Math.round(endSec * 1_000_000));
  }

  /** True when enough media for a smooth run is buffered ahead of `posUs`. */
  private bufferReady(posUs: number): boolean {
    const remaining = Math.max(0, this.durationUs - posUs);
    const needUs = Math.min(BUFFER_AHEAD_US, remaining);
    const videoEndUs = this.coveredEndUs('video', this.renditionEndUs);
    const audioEndUs = this.coveredEndUs('audio', this.mediaEndUs.audio);
    if (this.videoOn) {
      if (!this.endedReceived) {
        if (videoEndUs + BUFFER_SLACK_US - posUs < needUs) return false;
        if (this.info?.attributes.audio && audioEndUs + BUFFER_SLACK_US - posUs < needUs) {
          return false;
        }
      }
      // The first frame at the resume position must be decoded and ready.
      // A planned mute starting just ahead also counts: the clock advances
      // into the mute and holds the last picture.
      if (!this.videoConfigured) return false;
      if (
        !this.isMutedAt('video', posUs) &&
        !this.hasFrameAt(posUs) &&
        !this.isMutedAt('video', posUs + FRAME_GAP_TOLERANCE_US)
      ) {
        return false;
      }
    } else if (!this.endedReceived) {
      if (this.info?.attributes.audio && audioEndUs + BUFFER_SLACK_US - posUs < needUs) {
        return false;
      }
    }
    return true;
  }

  private hasFrameAt(posUs: number): boolean {
    const first = this.frames[0];
    if (first && first.tsUs <= posUs + 1_000) return true;
    // A decoded frame just ahead of the position is also usable: the clock
    // advances to it. Without this, a short gap (decoder hiccup or a
    // non-frame-aligned cut) would hold playback forever at a position that
    // no buffered frame covers.
    if (first && first.tsUs > posUs && first.tsUs - posUs <= FRAME_GAP_TOLERANCE_US) return true;
    // The frame already on screen also counts while it still covers the position.
    const shown = this.renderedFrame;
    if (!shown || shown.tsUs > posUs + 1_000) return false;
    return shown.tsUs + shown.durUs > posUs;
  }

  /** Human-readable buffer state, used as the stall detail. */
  private bufferDetail(posUs: number): string {
    const remaining = Math.max(0, this.durationUs - posUs);
    const needUs = Math.min(BUFFER_AHEAD_US, remaining);
    const parts = [`need ${(needUs / 1_000_000).toFixed(1)}s buffered ahead`];
    if (this.videoOn) {
      const videoEnd = this.coveredEndUs('video', this.renditionEndUs);
      parts.push(`video ${(Math.max(0, videoEnd - posUs) / 1_000_000).toFixed(1)}s`);
    }
    if (this.info?.attributes.audio) {
      const audioEnd = this.coveredEndUs('audio', this.mediaEndUs.audio);
      parts.push(`audio ${(Math.max(0, audioEnd - posUs) / 1_000_000).toFixed(1)}s`);
    }
    if (Math.abs(this.playbackRateValue - 1) > 0.001) parts.push(`at ${this.playbackRateValue}x`);
    return parts.join(', ');
  }

  /**
   * Freeze the playback clock (and so audio and the progress position) at
   * `posUs` and start a stall. The clock runs again only when enough media
   * is buffered ahead.
   */
  private beginHold(posUs: number, reason: StallReason, detail: string): void {
    const nowMs = performance.now();
    this.heldPositionUs = posUs;
    this.pausedPositionUs = posUs;
    this.holdStartedMs = nowMs;
    this.output.pause();
    if (this.activeStall) return;
    this.activeStall = {
      active: true,
      reason,
      detail,
      position: posUs / 1_000_000,
      playbackRate: this.playbackRateValue,
    };
    this.emit('stall', { ...this.activeStall });
  }

  /** Start audio again at the held position once the buffer is ready. */
  private async resumeHold(): Promise<void> {
    const posUs = this.heldPositionUs;
    if (posUs === null || this.resuming || this.playbackState !== 'playing' || this.destroyed) return;
    this.resuming = true;
    const generation = this.mediaGeneration;
    try {
      await this.output.start(posUs);
      if (
        this.destroyed ||
        this.mediaGeneration !== generation ||
        this.heldPositionUs !== posUs ||
        this.playbackState !== 'playing'
      ) {
        return;
      }
      this.heldPositionUs = null;
      const nowMs = performance.now();
      this.playbackStartedMs = nowMs;
      this.playbackStartUs = posUs;
      this.firstPositionMoveMs = null;
      const gapMs = this.lastRenderMs === null ? undefined : Math.round(nowMs - this.lastRenderMs);
      this.endStall(gapMs);
      this.sendProgress();
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.resuming = false;
    }
  }

  private seekInternal(time: number): void {
    if (!this.info) return;
    const maxTime = Math.max(0, this.durationUs / 1_000_000 - 0.05);
    const clamped = Math.min(Math.max(0, time), maxTime);
    const wasPlaying = this.playbackState === 'playing';
    this.seeking = true;
    this.resetMedia();
    this.pausedPositionUs = clamped * 1_000_000;
    this.sendProgress();
    this.startPumps(this.pausedPositionUs);
    this.seeking = false;
    if (wasPlaying) void this.startPlayback(this.pausedPositionUs);
  }

  /** Tell the server where playback is and how far it is buffered ahead. */
  private sendProgress(): void {
    if (!this.info || this.destroyed) return;
    this.lastProgressSentMs = performance.now();
    const time = Math.min(Math.max(0, this.position), Math.max(0, this.duration - 0.05));
    const buffered = Math.min(
      Math.max(this.position, this.mediaEndUs.video / 1_000_000, this.mediaEndUs.audio / 1_000_000),
      this.duration,
    );
    this.lastBufferedReportUs = Math.round(buffered * 1_000_000);
    this.transport?.send({
      type: 'progress',
      time,
      paused: this.playbackState !== 'playing',
      buffered,
    });
  }

  private setState(next: PlaybackState): void {
    if (this.playbackState === next) return;
    this.playbackState = next;
    if (next !== 'playing') {
      this.heldPositionUs = null;
      this.endStall();
    }
    this.emit('state', next);
  }

  /** End an active picture stall (a frame was rendered or playback stopped). */
  private endStall(gapMs?: number): void {
    const stall = this.activeStall;
    if (!stall) return;
    this.activeStall = null;
    this.emit('stall', {
      ...stall,
      active: false,
      position: this.positionUs / 1_000_000,
      ...(gapMs !== undefined ? { gapMs } : {}),
    });
  }

  /** Classify why no frame can be drawn at `posUs`. */
  private classifyVideoStall(posUs: number, nowMs: number): { reason: StallReason; detail: string } {
    const rate = this.playbackRateValue;
    const rateNote = Math.abs(rate - 1) > 0.001 ? ` at ${rate}x` : '';
    const sw = this.activeQualitySwitch;
    if (sw && sw.phase !== 'pending') {
      return {
        reason: 'quality-switch',
        detail: `waiting for rendition ${sw.rendition} from ${sw.from ?? '-'} (${sw.auto ? 'auto' : 'manual'})${rateNote}`,
      };
    }
    const wsState = this.transport?.readyState ?? null;
    if (wsState !== null && wsState !== 1) {
      return { reason: 'network', detail: `WebSocket readyState ${wsState}${rateNote}` };
    }
    const leadUs = this.mediaEndUs.video - posUs;
    const leadText = `${(leadUs / 1_000_000).toFixed(2)}s`;
    const lastPacketAgeMs =
      this.lastVideoPacketMs === null ? null : Math.round(nowMs - this.lastVideoPacketMs);
    if (this.mediaEndUs.video <= 0 || leadUs <= 50_000) {
      return {
        reason: 'network',
        detail:
          `no video packets at the playhead${rateNote} ` +
          `(lead ${leadText}, last packet ${lastPacketAgeMs === null ? 'none' : `${lastPacketAgeMs}ms ago`})`,
      };
    }
    const queue = this.videoDecoder?.decodeQueueSize ?? 0;
    if (queue > 0 || this.frames.length === 0) {
      return {
        reason: 'decode',
        detail: `decoder did not produce the next frame (decode queue ${queue}, buffered ${this.frames.length}${rateNote})`,
      };
    }
    const nextTsUs = this.frames[0]!.tsUs;
    return {
      reason: 'decode',
      detail:
        `next frame at ${(nextTsUs / 1_000_000).toFixed(2)}s is not ready ` +
        `(position ${(posUs / 1_000_000).toFixed(2)}s, buffered ${this.frames.length}${rateNote})`,
    };
  }

  private emit<E extends keyof YumeEventMap>(event: E, payload: YumeEventMap[E]): void {
    if (event === 'error') {
      this.lastErrorText = payload instanceof Error ? payload.message : String(payload);
    }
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
      case 'plan':
        this.onPlan(message.info);
        break;
      case 'interrupt':
        this.emit('interrupt', message.interrupt);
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
        break;
    }
  }

  private onInfo(info: StreamInfo): void {
    const wasPlaying = this.playbackState === 'playing';
    const startUs = Math.round(info.attributes.startTime * 1_000_000);
    this.info = info;
    this.currentEpoch = info.attributes.epoch;
    this.durationUs = info.attributes.duration * 1_000_000;
    this.subtitles?.onStreamInfo(info);
    this.subtitleVisualDirty = true;

    this.resetMedia();
    this.seeking = false;
    this.pausedPositionUs = Math.min(Math.max(0, startUs), this.durationUs);
    // Report the start position at once, so late instructions use it.
    this.sendProgress();
    this.startPumps(this.pausedPositionUs);

    if (wasPlaying) {
      void this.startPlayback(this.pausedPositionUs);
    } else if (this.playbackState === 'ended') {
      this.setState('paused');
    }

    this.emit('info', info);
  }

  /**
   * Mid-stream plan change: replace the stream info and epoch but keep the
   * buffered media before the frontier and the playback position. The server
   * applied the new plan from the buffer frontier it got from us
   * (`info.attributes.startTime`); media after it is dropped and the pumps
   * restart from the frontier with fresh decoder configs.
   */
  private onPlan(info: StreamInfo): void {
    const frontierUs = Math.round(Math.min(info.attributes.startTime, info.attributes.duration) * 1_000_000);
    // A plan change can drop a mute that was already buffered on this client.
    // Keep those buffered gaps in the mute list, clamped to the frontier, so
    // the player still treats them as a planned mute and does not stall there.
    const previous = this.info;
    if (previous && previous.attributes.epoch !== info.attributes.epoch && previous.mutes.length > 0 && frontierUs > 0) {
      const posUs = this.positionUs;
      const kept: MuteInterval[] = [...info.mutes];
      for (const mute of previous.mutes) {
        const startUs = Math.round(mute.start * 1_000_000);
        const endUs = Math.min(Math.round(mute.end * 1_000_000), frontierUs);
        if (endUs <= startUs || endUs <= posUs) continue;
        kept.push({ track: mute.track, start: startUs / 1_000_000, end: endUs / 1_000_000 });
      }
      if (kept.length > info.mutes.length) {
        info = { ...info, mutes: mergeMutes(kept) };
      }
    }
    this.info = info;
    this.currentEpoch = info.attributes.epoch;
    this.durationUs = info.attributes.duration * 1_000_000;
    this.subtitles?.onStreamInfo(info);
    this.subtitleVisualDirty = true;

    const restartUs = Math.max(0, Math.min(frontierUs, this.durationUs));
    this.dropFramesFrom(restartUs);
    this.videoPackets = this.videoPackets.filter((item) => item.timestampUs < restartUs);
    this.audioQueue = this.audioQueue.filter((item) => item.kind !== 'end' && item.timestampUs < restartUs);
    this.output.trimAfter(restartUs);
    if (this.mediaEndUs.video > restartUs) this.mediaEndUs.video = restartUs;
    if (this.renditionEndUs > restartUs) this.renditionEndUs = restartUs;
    if (this.mediaEndUs.audio > restartUs) this.mediaEndUs.audio = restartUs;
    this.endedReceived = false;
    this.endedEmitted = false;
    if (this.playbackState === 'ended') this.setState('paused');
    this.startPumps(restartUs);
    this.sendProgress();
    this.emit('info', info);
  }

  // ---- Media input (from the HLS pumps) ----

  /** Queue a fresh decoder config; source and rendition switches use it too. */
  private emitVideoConfig(avcC: Uint8Array, timestampUs: number, rendition: number): void {
    if (!this.videoOn) return;
    this.enqueueVideoConfig(avcC, timestampUs, rendition);
  }

  /** Queue one video sample. Negative timestamps are decode-only pre-roll frames. */
  private emitVideoSample(data: Uint8Array, timestampUs: number, durationUs: number, keyframe: boolean): void {
    if (!this.videoOn || this.pendingRendition) return;
    if (timestampUs >= 0) {
      const mediaEndUs = timestampUs + durationUs;
      if (mediaEndUs > this.mediaEndUs.video) this.mediaEndUs.video = mediaEndUs;
      if (mediaEndUs > this.renditionEndUs) this.renditionEndUs = mediaEndUs;
      this.abr.noteMedia(this.renditionEndUs);
      this.lastVideoPacketMs = performance.now();
      if (keyframe) this.lastVideoKeyframeMs = performance.now();
    }
    this.videoPackets.push({ kind: 'packet', data, timestampUs, durationUs, keyframe });
  }

  /** Queue an audio decoder config (AAC AudioSpecificConfig from the init segment). */
  private emitAudioConfig(
    description: Uint8Array,
    timestampUs: number,
    attrs: { codec: string; sampleRate: number; channels: number },
  ): void {
    this.lastAudioConfigMs = performance.now();
    if (timestampUs > this.mediaEndUs.audio) this.mediaEndUs.audio = timestampUs;
    this.enqueueAudio({
      kind: 'config',
      description: new Uint8Array(description),
      timestampUs,
      codec: attrs.codec,
      sampleRate: attrs.sampleRate,
      channels: attrs.channels,
    });
  }

  /** Queue one raw AAC access unit. */
  private emitAudioSample(data: Uint8Array, timestampUs: number, durationUs: number): void {
    const endUs = timestampUs + durationUs;
    if (endUs > this.mediaEndUs.audio) this.mediaEndUs.audio = endUs;
    this.lastAudioPacketMs = performance.now();
    this.enqueueAudio({ kind: 'packet', data, timestampUs, durationUs });
  }

  /**
   * A video config arrived. Configs are applied in stream order when the
   * decoder reaches them: a source switch (insert/cut) or rendition switch
   * changes the in-band stream at the config timestamp while earlier packets
   * from the old source are still queued. Keep queued packets before the
   * config time, drop the ones at/after it, and put the config in the queue.
   */
  private enqueueVideoConfig(avcC: Uint8Array, timestampUs: number, renditionIndex: number): void {
    const info = this.info;
    if (!info) return;
    const renditions = info.attributes.renditions;
    const rendition =
      renditions.find((r) => r.index === renditionIndex) ?? renditions[renditions.length - 1] ?? null;
    if (!rendition) return;
    const previousRendition = this.videoRendition;
    const switching = previousRendition !== null && previousRendition !== rendition.index;

    // Keep earlier items (packets and pending configs before this point) and
    // queue this config after them. Items at/after the config time belong to
    // the old source/rendition and are dropped.
    const remainingPackets: VideoQueueItem[] = this.videoPackets.filter(
      (item) => item.timestampUs < timestampUs,
    );
    remainingPackets.push({
      kind: 'config',
      avcC: new Uint8Array(avcC),
      timestampUs,
      rendition: rendition.index,
    });
    this.videoPackets = remainingPackets;
    this.pendingRendition = false;
    // Media after the config time is new (old ahead packets were dropped).
    this.mediaEndUs.video = timestampUs;
    this.renditionEndUs = timestampUs;
    this.abr.resetMedia();
    this.dropFramesFrom(timestampUs);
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

    // The decoder switches to the new rendition at this point. The old
    // frames are gone at/after timestampUs, so a visible gap starts here
    // and ends when the first new frame is rendered.
    if (switching) {
      const active = this.activeQualitySwitch;
      if (active && active.rendition === rendition.index) {
        active.phase = 'applying';
        active.timeUs = timestampUs;
        this.emit('qualitySwitch', {
          rendition: active.rendition,
          from: active.from,
          auto: active.auto,
          active: false,
          phase: 'applying',
        });
      } else {
        const auto = active?.auto ?? this.qualityMode === 'auto';
        this.activeQualitySwitch = {
          rendition: rendition.index,
          from: previousRendition,
          auto,
          phase: 'applying',
          timeUs: timestampUs,
        };
        this.emit('qualitySwitch', {
          rendition: rendition.index,
          from: previousRendition,
          auto,
          active: false,
          phase: 'applying',
        });
      }
    }
  }

  /** Flush pending decoded frames, then reset and configure for a queued config. */
  private async flushAndApplyVideoConfig(item: Extract<VideoQueueItem, { kind: 'config' }>): Promise<void> {
    const generation = this.mediaGeneration;
    const decoder = this.videoDecoder;
    if (decoder && decoder.state === 'configured') {
      try {
        await decoder.flush();
      } catch {
        // reset()/close() cancelled the flush (seek, full reset, destroy).
      }
    }
    if (this.destroyed || this.mediaGeneration !== generation) return;
    // The flush delivers frames from chunks that were already in the decoder
    // queue when the config arrived. They belong to the old rendition/source
    // and are at or after the config time, so drop them again after the flush.
    // Otherwise they sit ahead of the new frames in the buffer (out of time
    // order) and the playhead never finds a frame at its position.
    this.dropFramesFrom(item.timestampUs);
    this.videoConfigBusy = false;
    this.applyVideoConfig(item);
    this.pumpVideoDecode(this.positionUs);
  }

  /** Close and drop buffered and rendered frames at or after `timestampUs`. */
  private dropFramesFrom(timestampUs: number): void {
    const remaining: BufferedFrame[] = [];
    for (const buffered of this.frames) {
      if (buffered.tsUs >= timestampUs) buffered.frame.close();
      else remaining.push(buffered);
    }
    this.frames = remaining;
    if (this.renderedFrame && this.renderedFrame.tsUs >= timestampUs) {
      this.renderedFrame.frame.close();
      this.renderedFrame = null;
    }
  }

  /** Reset and configure the video decoder for a queued config item. */
  private applyVideoConfig(item: Extract<VideoQueueItem, { kind: 'config' }>): void {
    const info = this.info;
    if (!info) return;
    const renditions = info.attributes.renditions;
    const rendition =
      renditions.find((r) => r.index === item.rendition) ?? renditions[renditions.length - 1] ?? null;
    if (!rendition) return;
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
    void item.avcC;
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
          await this.configureAudio(item, token);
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

  private async configureAudio(
    item: Extract<AudioItem, { kind: 'config' }>,
    token: number,
  ): Promise<void> {
    if (!this.info) return;
    if (!this.audioDecoder) {
      this.audioDecoder = new AudioDecoder({
        output: (data) => {
          this.lastAudioDataMs = performance.now();
          this.output.enqueue(data);
        },
        error: (err) => this.emit('error', err),
      });
    }
    const decoder = this.audioDecoder;
    const timestampUs = item.timestampUs;
    // A source switch or epoch change starts a new AAC stream. Flush the
    // previous stream's packets, then reset and configure so the new stream
    // starts clean and no state leaks across the boundary.
    if (decoder.state === 'configured') {
      try {
        await decoder.flush();
      } catch {
        // reset() or close() cancelled the flush (seek, epoch change, destroy).
        return;
      }
      if (this.destroyed || this.audioWorkerToken !== token) return;
      // Cut the previous stream at the new stream's start so no padding or
      // leftover samples play across the boundary.
      this.output.trimAfter(timestampUs);
    }
    try {
      if (decoder.state === 'configured') decoder.reset();
      decoder.configure({
        codec: item.codec,
        sampleRate: item.sampleRate,
        numberOfChannels: item.channels,
        description: new Uint8Array(item.description),
      });
      this.audioConfigured = true;
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Submit queued video packets to the decoder, but only up to
   * DECODE_AHEAD_US ahead of the playhead. The rest stay in the packet queue,
   * so a large network buffer does not turn into a large buffer of decoded
   * frames in memory.
   */
  private pumpVideoDecode(posUs: number): void {
    if (this.videoConfigBusy) return;
    const horizonUs = posUs + DECODE_AHEAD_US;
    while (this.videoPackets.length > 0) {
      const next = this.videoPackets[0]!;
      if (next.kind === 'config') {
        // Apply a queued config in order, after earlier packets are decoded
        // and their frames delivered. Resetting the decoder while Android
        // hardware decoding still has frames in flight drops those frames
        // (a gap at every plan/source boundary).
        this.videoPackets.shift();
        this.videoConfigBusy = true;
        void this.flushAndApplyVideoConfig(next);
        break;
      }
      const decoder = this.videoDecoder;
      if (!decoder || !this.videoConfigured) break;
      if (next.timestampUs > horizonUs) break;
      if (decoder.decodeQueueSize >= MAX_DECODE_QUEUE) break;
      this.videoPackets.shift();
      this.decodeSubmittedMs.set(next.timestampUs, performance.now());
      if (this.decodeSubmittedMs.size > 240) {
        const oldest = this.decodeSubmittedMs.keys().next().value;
        if (oldest !== undefined) this.decodeSubmittedMs.delete(oldest);
      }
      try {
        decoder.decode(
          new EncodedVideoChunk({
            type: next.keyframe ? 'key' : 'delta',
            timestamp: next.timestampUs,
            duration: next.durationUs,
            data: new Uint8Array(next.data),
          }),
        );
      } catch (err) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
        break;
      }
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
    const submittedAt = this.decodeSubmittedMs.get(frame.timestamp);
    if (submittedAt !== undefined) {
      this.decodeSubmittedMs.delete(frame.timestamp);
      const elapsed = performance.now() - submittedAt;
      this.decodeMsAvg = this.decodeMsAvg === null ? elapsed : this.decodeMsAvg * 0.8 + elapsed * 0.2;
    }
    // Negative timestamps are decode-only pre-roll frames (keyframe to the
    // seek/cut point): they keep the decoder reference chain, never the image.
    if (!this.videoOn || frame.timestamp < 0) {
      frame.close();
      return;
    }
    this.lastVideoFrameMs = performance.now();
    const frameRate = this.info?.attributes.video.frameRate ?? 30;
    const durUs = frame.duration ?? Math.round(1_000_000 / frameRate);
    this.frames.push({ frame, tsUs: frame.timestamp, durUs });
  }

  /** Switch the video pump to `index` from the current playback position on. */
  private sendRendition(index: number): void {
    this.targetRendition = index;
    const posUs = this.positionUs;
    const hasVideo = this.videoRendition !== null;
    const switching = hasVideo && index !== this.videoRendition;
    if (switching) this.startQualitySwitch(index);
    else this.cancelQualitySwitch();
    if (hasVideo || this.videoOn) {
      // Restart the video pump locally from this position: old packets and
      // old-rendition data do not count for the new buffer.
      this.pendingRendition = true;
      this.videoPackets = [];
      this.mediaEndUs.video = posUs;
      this.renditionEndUs = posUs;
      this.abr.resetMedia();
      if (this.videoOn) this.startVideoPump(posUs);
      if (this.playbackState === 'playing' && this.heldPositionUs === null) {
        // Hold audio/clock until the new rendition buffer fills, so the
        // picture does not jump to a late frame.
        this.beginHold(posUs, switching ? 'quality-switch' : 'buffering', this.bufferDetail(posUs));
      }
    }
    if (this.playbackState === 'playing') this.sendProgress();
  }

  private startQualitySwitch(rendition: number): void {
    const active = this.activeQualitySwitch;
    if (active && active.rendition === rendition) return; // already switching there
    if (active) {
      this.emit('qualitySwitch', {
        rendition: active.rendition,
        from: active.from,
        auto: active.auto,
        active: false,
        phase: 'cancelled',
      });
    }
    const from = this.videoRendition;
    const auto = this.qualityMode === 'auto';
    this.activeQualitySwitch = { rendition, from, auto, phase: 'pending', timeUs: null };
    this.emit('qualitySwitch', { rendition, from, auto, active: false, phase: 'pending' });
  }

  private cancelQualitySwitch(): void {
    const active = this.activeQualitySwitch;
    if (!active) return;
    this.activeQualitySwitch = null;
    this.emit('qualitySwitch', {
      rendition: active.rendition,
      from: active.from,
      auto: active.auto,
      active: false,
      phase: 'cancelled',
    });
  }

  /** ABR: check the media lead and step the rendition up or down when needed. */
  private updateAbr(nowMs: number): void {
    if (this.qualityMode !== 'auto' || !this.info || !this.videoOn) return;
    if (this.playbackState !== 'playing') return;
    // A muted picture has no packets by design; do not step down for it.
    if (this.isMutedAt('video', this.positionUs)) return;
    // Near the end of the stream the lead is small because little media is left,
    // not because the connection is slow.
    if (this.endedReceived || this.durationUs - this.positionUs < 2_000_000) return;
    // While a stall holds the clock, give the buffer a moment to fill before
    // treating a low lead as a slow connection.
    if (this.heldPositionUs !== null && nowMs - this.holdStartedMs < ABR_HOLD_GRACE_MS) return;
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
    this.videoPumpToken++;
    this.audioPumpToken++;
    this.videoPumpFinished = false;
    this.audioPumpFinished = false;
    this.audioEndQueued = false;
    this.pumpErrorText = null;
    this.heldPositionUs = null;
    this.holdStartedMs = 0;
    this.cancelQualitySwitch();
    this.endStall();
    this.playbackStartedMs = null;
    this.playbackStartUs = 0;
    this.firstPositionMoveMs = null;
    this.lastVideoPacketMs = null;
    this.lastVideoKeyframeMs = null;
    this.lastAudioPacketMs = null;
    this.lastAudioConfigMs = null;
    this.lastVideoFrameMs = null;
    this.lastAudioDataMs = null;
    this.lastRenderMs = null;
    this.decodeSubmittedMs.clear();
    this.decodeMsAvg = null;
    this.mediaEndUs = { video: 0, audio: 0 };
    this.pendingRendition = false;
    this.videoConfigBusy = false;
    this.videoPackets = [];
    this.renditionEndUs = 0;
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

  // ---- HLS media pumps (video and audio) ----

  private pumpLeadUs(): number {
    return this.playbackState === 'playing' ? PLAYING_LEAD_US : PAUSED_LEAD_US;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private nextRun(runs: TrackRun[], cursorUs: number): TrackRun | null {
    for (const run of runs) {
      if (Math.round(run.outputEnd * 1_000_000) <= cursorUs + 1) continue;
      return run;
    }
    return null;
  }

  private hasAudioRuns(): boolean {
    const info = this.info;
    if (!info || info.audioRuns.length === 0) return false;
    const ids = new Set(info.audioRuns.map((run) => run.sourceId));
    return info.attributes.sources.some(
      (source) => ids.has(source.id) && typeof source.audioUri === 'string' && source.audioUri.length > 0 && source.audio !== null,
    );
  }

  private reportPumpError(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    if (message === this.pumpErrorText) return;
    this.pumpErrorText = message;
    this.emit('error', new Error(`Media fetch failed: ${message}`));
  }

  /** Mark the stream ended once the pumps reached the plan end and report audio end. */
  private updateEnded(): void {
    const audioDone = this.audioPumpFinished || !this.hasAudioRuns();
    const videoDone = this.videoPumpFinished || !this.videoOn;
    if (!audioDone || !videoDone) return;
    this.endedReceived = true;
    if (this.audioPumpFinished && !this.audioEndQueued) {
      this.audioEndQueued = true;
      this.enqueueAudio({ kind: 'end' });
    }
  }

  /** Start both pumps from `startUs` (on connect, seek, full info reset). */
  private startPumps(startUs: number): void {
    this.videoPumpToken++;
    this.audioPumpToken++;
    this.pumpErrorText = null;
    this.audioEndQueued = false;
    if (this.videoOn) {
      this.videoPumpFinished = false;
      this.startVideoPump(startUs);
    } else {
      this.videoPumpFinished = true;
    }
    if (this.hasAudioRuns()) {
      this.audioPumpFinished = false;
      this.startAudioPump(startUs);
    } else {
      this.audioPumpFinished = true;
    }
    this.updateEnded();
  }

  private startVideoPump(startUs: number): void {
    const token = ++this.videoPumpToken;
    void this.runVideoPump(token, startUs);
  }

  private startAudioPump(startUs: number): void {
    const token = ++this.audioPumpToken;
    void this.runAudioPump(token, startUs);
  }

  private async runVideoPump(token: number, startUs: number): Promise<void> {
    const info = this.info;
    if (!info) return;
    const epoch = this.currentEpoch;
    const alive = (): boolean =>
      !this.destroyed && token === this.videoPumpToken && epoch === this.currentEpoch && this.videoOn;
    const sources = new Map(info.attributes.sources.map((source) => [source.id, source]));
    const renditions = info.attributes.renditions;
    const fixedRendition =
      this.targetRendition ?? this.videoRendition ?? renditions[renditions.length - 1]?.index ?? 0;
    const planEndUs = Math.round(info.attributes.duration * 1_000_000);
    let cursorUs = Math.max(0, startUs);
    let key = '';
    let prerollSeq = 0;
    try {
      while (alive()) {
        if (cursorUs >= planEndUs - 1000) break;
        const run = this.nextRun(info.videoRuns, cursorUs);
        if (!run) break;
        const runStartUs = Math.round(run.outputStart * 1_000_000);
        const runEndUs = Math.round(run.outputEnd * 1_000_000);
        if (cursorUs < runStartUs) {
          cursorUs = runStartUs;
          key = '';
        }
        if (cursorUs >= runEndUs) {
          cursorUs = runEndUs;
          continue;
        }
        const leadUs = this.pumpLeadUs();
        if (cursorUs >= this.positionUs + leadUs) {
          await this.sleep(PUMP_IDLE_MS);
          continue;
        }
        const source = sources.get(run.sourceId);
        const variant =
          source?.renditions.find((r) => r.index === fixedRendition) ??
          [...(source?.renditions ?? [])].sort((a, b) => b.index - a.index)[0];
        if (!source || !variant) {
          cursorUs = runEndUs;
          key = '';
          continue;
        }
        const playlist = await this.loader.playlist(variant.uri);
        if (!alive()) return;
        const srcAtCursor = run.sourceIn + (cursorUs - runStartUs) / 1_000_000;
        const segment = playlist.segments[segmentAt(playlist, srcAtCursor)]!;
        const segOutStartUs = runStartUs + Math.round((segment.start - run.sourceIn) * 1_000_000);
        const segOutEndUs = runStartUs + Math.round((segment.end - run.sourceIn) * 1_000_000);
        if (segOutEndUs <= cursorUs + 1) {
          // Source playlist ends slightly before the plan run end (duration
          // rounding): this run has no more media.
          cursorUs = runEndUs;
          key = '';
          continue;
        }
        if (segOutStartUs >= this.positionUs + leadUs) {
          await this.sleep(PUMP_IDLE_MS);
          continue;
        }
        const init = await this.loader.init(playlist);
        if (!alive()) return;
        if (!init.video) {
          cursorUs = Math.max(cursorUs + 1, runEndUs);
          key = '';
          continue;
        }
        const bytes = await this.loader.segment(segment.uri);
        if (!alive()) return;
        const { video } = demuxSegment(bytes, init);
        const runKey = `${run.sourceId}:${variant.index}`;
        if (key !== runKey) {
          key = runKey;
          const configTs = Math.max(runStartUs, cursorUs);
          this.emitVideoConfig(init.video.avcC, configTs, variant.index);
          if (!alive()) return;
        }
        const runSourceInUs = Math.round(run.sourceIn * 1_000_000);
        let advanceUs = segOutEndUs;
        for (const sample of video) {
          const mappedStartUs = runStartUs + (sample.timestampUs - runSourceInUs);
          const mappedEndUs = mappedStartUs + sample.durationUs;
          if (mappedStartUs >= runEndUs - 1) break;
          if (mappedEndUs > advanceUs) advanceUs = mappedEndUs;
          if (mappedStartUs < runStartUs - 1 || mappedEndUs <= cursorUs + 1) {
            // Decode-only pre-roll: keep the decoder reference chain, drop the frame.
            // This also covers a run that starts inside a GOP (for example after
            // a video mute or a cut): the keyframe at the segment start must be
            // decoded before the first frame of the run.
            prerollSeq++;
            this.emitVideoSample(sample.data, -prerollSeq, 0, sample.keyframe);
          } else {
            this.emitVideoSample(sample.data, mappedStartUs, sample.durationUs, sample.keyframe);
          }
        }
        const nextCursor = Math.min(runEndUs, Math.max(cursorUs + 1, advanceUs));
        if (nextCursor <= cursorUs || nextCursor >= runEndUs - 1) {
          cursorUs = runEndUs;
          key = '';
        } else {
          cursorUs = nextCursor;
        }
        await this.sleep(0);
      }
      if (alive()) {
        this.videoPumpFinished = true;
        this.updateEnded();
      }
    } catch (err) {
      if (!alive()) return;
      this.reportPumpError(err);
      await this.sleep(400);
      if (alive()) this.startVideoPump(cursorUs);
    }
  }

  private async runAudioPump(token: number, startUs: number): Promise<void> {
    const info = this.info;
    if (!info) return;
    const epoch = this.currentEpoch;
    const alive = (): boolean => !this.destroyed && token === this.audioPumpToken && epoch === this.currentEpoch;
    const sources = new Map(info.attributes.sources.map((source) => [source.id, source]));
    const planEndUs = Math.round(info.attributes.duration * 1_000_000);
    let cursorUs = Math.max(0, startUs);
    let key = '';
    try {
      while (alive()) {
        if (cursorUs >= planEndUs - 1000) break;
        const run = this.nextRun(info.audioRuns, cursorUs);
        if (!run) break;
        const runStartUs = Math.round(run.outputStart * 1_000_000);
        const runEndUs = Math.round(run.outputEnd * 1_000_000);
        if (cursorUs < runStartUs) {
          cursorUs = runStartUs;
          key = '';
        }
        if (cursorUs >= runEndUs) {
          cursorUs = runEndUs;
          continue;
        }
        const leadUs = this.pumpLeadUs();
        if (cursorUs >= this.positionUs + leadUs) {
          await this.sleep(PUMP_IDLE_MS);
          continue;
        }
        const source = sources.get(run.sourceId);
        const audioAttrs = source?.audio ?? null;
        const audioUri = source?.audioUri ?? null;
        if (!source || !audioUri || !audioAttrs) {
          cursorUs = runEndUs;
          key = '';
          continue;
        }
        const playlist = await this.loader.playlist(audioUri);
        if (!alive()) return;
        const srcAtCursor = run.sourceIn + (cursorUs - runStartUs) / 1_000_000;
        const segment = playlist.segments[segmentAt(playlist, srcAtCursor)]!;
        const segOutStartUs = runStartUs + Math.round((segment.start - run.sourceIn) * 1_000_000);
        const segOutEndUs = runStartUs + Math.round((segment.end - run.sourceIn) * 1_000_000);
        if (segOutEndUs <= cursorUs + 1) {
          // Source playlist ends slightly before the plan run end (duration
          // rounding): this run has no more media.
          cursorUs = runEndUs;
          key = '';
          continue;
        }
        if (segOutStartUs >= this.positionUs + leadUs) {
          await this.sleep(PUMP_IDLE_MS);
          continue;
        }
        const init = await this.loader.init(playlist);
        if (!alive()) return;
        if (!init.audio) {
          cursorUs = Math.max(cursorUs + 1, runEndUs);
          key = '';
          continue;
        }
        const bytes = await this.loader.segment(segment.uri);
        if (!alive()) return;
        const { audio } = demuxSegment(bytes, init);
        const runKey = `${run.sourceId}:${init.audio.codec}`;
        if (key !== runKey) {
          key = runKey;
          const configTs = Math.max(runStartUs, cursorUs);
          this.emitAudioConfig(init.audio.audioSpecificConfig, configTs, {
            codec: init.audio.codec,
            sampleRate: init.audio.sampleRate,
            channels: init.audio.channels,
          });
          if (!alive()) return;
        }
        const runSourceInUs = Math.round(run.sourceIn * 1_000_000);
        let advanceUs = segOutEndUs;
        for (const sample of audio) {
          const mappedStartUs = runStartUs + (sample.timestampUs - runSourceInUs);
          const mappedEndUs = mappedStartUs + sample.durationUs;
          if (mappedStartUs >= runEndUs - 1) break;
          if (mappedStartUs < runStartUs - 1) continue;
          if (mappedEndUs <= cursorUs + 1) continue;
          this.emitAudioSample(sample.data, mappedStartUs, sample.durationUs);
          if (mappedEndUs > advanceUs) advanceUs = mappedEndUs;
        }
        const nextCursor = Math.min(runEndUs, Math.max(cursorUs + 1, advanceUs));
        if (nextCursor <= cursorUs || nextCursor >= runEndUs - 1) {
          cursorUs = runEndUs;
          key = '';
        } else {
          cursorUs = nextCursor;
        }
        await this.sleep(0);
      }
      if (alive()) {
        this.audioPumpFinished = true;
        this.updateEnded();
      }
    } catch (err) {
      if (!alive()) return;
      this.reportPumpError(err);
      await this.sleep(400);
      if (alive()) this.startAudioPump(cursorUs);
    }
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
    this.servicePlayback();
  };

  private readonly frameLoop = (): void => {
    if (this.destroyed) return;
    this.rafId = requestAnimationFrame(this.frameLoop);
    this.servicePlayback();
    if (!document.hidden) {
      const posUs = this.positionUs;
      this.renderAt(posUs);
      this.presentFrame(posUs);
    }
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
    this.pumpVideoDecode(posUs);
    if (document.hidden) this.trimExpiredFrames(posUs);
    this.updateAbr(nowMs);
    // A held stall ends only when enough media is buffered (and decoded) ahead.
    if (
      this.playbackState === 'playing' &&
      this.heldPositionUs !== null &&
      !this.resuming &&
      this.bufferReady(this.heldPositionUs)
    ) {
      void this.resumeHold();
    }
    // Send the playhead in every state, so the server also respects the send
    // lead while the player is idle or paused (it must not send the whole
    // stream ahead and fill the decoders).
    if (this.info && nowMs - this.lastProgressSentMs >= PROGRESS_INTERVAL_MS) {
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
    if (!this.destroyed && this.audioWorkerToken === token) {
      // Remove the padding after the last packet of the final segment.
      if (this.durationUs > 0) this.output.trimAfter(this.durationUs);
      this.output.markEndOfStream();
    }
  }

  private trimExpiredFrames(posUs: number): void {
    while (this.frames.length > 0 && this.frames[0]!.tsUs + this.frames[0]!.durUs <= posUs) {
      this.frames.shift()!.frame.close();
    }
  }

  private renderAt(posUs: number): void {
    // Frames that ended before the current position were skipped (or are late).
    this.trimExpiredFrames(posUs);
    const held = this.heldPositionUs !== null;

    let chosenIndex = -1;
    for (let i = 0; i < this.frames.length; i++) {
      if (this.frames[i]!.tsUs <= posUs + 1_000) chosenIndex = i;
      else break;
    }
    if (chosenIndex < 0) {
      // A filter change redraws the last rendered frame even when no buffered
      // frame matches the position (for example while paused after a seek).
      if (this.filterDirty) this.redrawRenderedFrame();
      // In a planned video mute the picture holds the last frame and the
      // audio clock keeps running: no stall and no buffer hold here.
      if (this.videoOn && this.isMutedAt('video', posUs)) return;
      // The next decoded frame is just ahead: let the clock advance to it
      // instead of starting a stall that would hold the position forever.
      const upcoming = this.frames[0];
      if (upcoming && upcoming.tsUs > posUs && upcoming.tsUs - posUs <= FRAME_GAP_TOLERANCE_US) return;
      // The gap ends in a planned video mute: hold the picture once the mute
      // starts instead of stalling before it.
      if (this.videoOn && this.isMutedAt('video', posUs + FRAME_GAP_TOLERANCE_US)) return;
      const nowMs = performance.now();
      if (
        this.playbackState === 'playing' &&
        !held &&
        posUs > this.playbackStartUs &&
        this.firstPositionMoveMs === null
      ) {
        this.firstPositionMoveMs = nowMs;
      }
      const referenceMs = Math.max(
        this.lastRenderMs ?? 0,
        this.playbackStartedMs ?? 0,
        this.firstPositionMoveMs ?? 0,
      );
      const stuckMs = nowMs - referenceMs;
      // No frame can be drawn right now. If a new rendition is being applied,
      // the old frames are used up and the screen is waiting for the first new
      // frame: this is the visible gap of a quality switch.
      const active = this.activeQualitySwitch;
      if (active && active.phase === 'applying' && stuckMs >= STALL_THRESHOLD_MS) {
        active.phase = 'waiting';
        this.emit('qualitySwitch', {
          rendition: active.rendition,
          from: active.from,
          auto: active.auto,
          active: true,
          phase: 'waiting',
        });
      }
      // The picture can not move: start a stall and hold the clock (audio and
      // the position wait for the video). The clock runs again when the
      // buffer fills or a frame for the position is ready.
      if (
        !this.activeStall &&
        !held &&
        this.playbackState === 'playing' &&
        this.videoOn &&
        !this.seeking &&
        !document.hidden &&
        posUs > this.playbackStartUs &&
        stuckMs >= STALL_THRESHOLD_MS
      ) {
        const { reason, detail } = this.classifyVideoStall(posUs, nowMs);
        this.beginHold(posUs, reason, detail);
      }
      return;
    }

    const chosen = this.frames[chosenIndex]!;
    const frameChanged = chosen.frame !== this.renderedFrame?.frame;
    // A filter change redraws the current frame, so a paused picture follows
    // the new filter too.
    if ((frameChanged || this.filterDirty) && this.renderer) {
      let renderNowMs: number | null = null;
      try {
        const drawn = this.renderer.render(chosen.frame);
        if (drawn) {
          this.filterDirty = false;
          this.videoDirty = true;
        } else {
          // The GPU is still busy: keep the redraw flag so the same frame is
          // tried again on the next animation frame.
          this.filterDirty = true;
        }
        renderNowMs = performance.now();
        if (frameChanged) {
          const previousRenderMs = this.lastRenderMs;
          this.lastRenderMs = renderNowMs;
          const activeSwitch = this.activeQualitySwitch;
          if (
            drawn &&
            activeSwitch &&
            activeSwitch.phase !== 'pending' &&
            (activeSwitch.timeUs === null || chosen.tsUs >= activeSwitch.timeUs)
          ) {
            this.activeQualitySwitch = null;
            this.emit('qualitySwitch', {
              rendition: activeSwitch.rendition,
              from: activeSwitch.from,
              auto: activeSwitch.auto,
              active: false,
              phase: 'done',
              ...(previousRenderMs !== null
                ? { gapMs: Math.round(renderNowMs - previousRenderMs) }
                : {}),
            });
          }
        }
      } catch (err) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      }
      if (frameChanged) {
        if (this.renderedFrame) this.renderedFrame.frame.close();
        this.renderedFrame = chosen;
      }
    }

    const removed = this.frames.splice(0, chosenIndex + 1);
    for (const buffered of removed) {
      if (buffered.frame !== this.renderedFrame?.frame) buffered.frame.close();
    }
  }

  /** Draw the last rendered frame again after a filter change. */
  private redrawRenderedFrame(): void {
    const rendered = this.renderedFrame;
    if (!rendered || !this.renderer || !this.filterDirty) return;
    try {
      if (this.renderer.render(rendered.frame)) {
        this.filterDirty = false;
        this.videoDirty = true;
      }
    } catch (err) {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    }
  }

  /**
   * Update subtitles for the current position and copy the video and
   * subtitle layers to the visible canvas when either changed.
   */
  private presentFrame(posUs: number): void {
    const compositor = this.compositor;
    if (!compositor) return;
    const sizeChanged = compositor.syncSize();
    if (compositor.videoWidth === 0 || compositor.videoHeight === 0) {
      this.videoDirty = false;
      return;
    }
    let overlayChanged = false;
    if (this.subtitles) {
      overlayChanged = this.subtitles.updateOverlay(
        posUs,
        compositor.videoWidth,
        compositor.videoHeight,
      );
      if (this.subtitles.consumeOctopusDrawn()) this.subtitleVisualDirty = true;
    }
    if (this.videoDirty || overlayChanged || sizeChanged || this.subtitleVisualDirty) {
      compositor.compose(this.subtitles?.overlayKind ?? 'none');
      this.videoDirty = false;
      this.subtitleVisualDirty = false;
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
