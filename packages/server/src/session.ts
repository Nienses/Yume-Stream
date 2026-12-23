/**
 * One viewer session = one WebSocket connection.
 *
 * Flow: hello -> welcome -> info (full stream state) -> media packets.
 *
 * Media is produced from the stream's shared segment cache: the pump walks
 * the timeline with two cursors (video frames and audio time) and sends
 * cached segments in order. A seek stops the pump, bumps the epoch, sends a
 * new info and starts a new pump at the requested time.
 *
 * A rendition switch does not bump the epoch and does not touch audio: the
 * pump restarts only the video cursor at the requested time with the new
 * rendition and sends a fresh video config packet (avcC). Because the
 * WebSocket delivers frames in order, the client switches its decoder at
 * that config packet and keeps playing.
 *
 * Audio segments are encoded independently (one ffmpeg run per segment), so
 * every audio segment starts with its own OpusHead config packet.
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
  type ProgressMessage,
  type SelectRenditionMessage,
  type ServerMessage,
} from '@yume-stream/protocol';
import type { EncodedPacket } from './encoder.js';
import type { RegisteredSource, StreamRuntime } from './stream.js';
import { buildStreamInfo } from './stream.js';
import type { WsConnection } from './ws.js';

export interface SessionHooks {
  getStream(id: string): StreamRuntime | undefined;
  getSource(id: string): RegisteredSource | undefined;
  removeSession(session: StreamSession): void;
}

const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/**
 * How far ahead of the playhead media is sent while playing, in seconds.
 * Must be larger than the client's start/resume buffer goal (10 s), so the
 * client can fill its buffer while it holds the clock.
 */
const PLAYING_LEAD_S = 12;
/** How far ahead of the playhead media is sent while paused or idle, in seconds. */
const PAUSED_LEAD_S = 1.5;
/** Opus packet duration on the timeline grid, in milliseconds. */
const AUDIO_STEP_MS = 20;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface PendingSwitch {
  rendition: number;
  /** Effective timeline time in seconds where the new rendition starts. */
  time: number;
}

export class StreamSession {
  readonly id = randomUUID();
  private readonly conn: WsConnection;
  private readonly hooks: SessionHooks;
  private runtime: StreamRuntime | null = null;
  private source: RegisteredSource | null = null;
  private epoch = 0;
  private closed = false;
  /** Bumped on every new pipeline; an old pump stops when its token is stale. */
  private pumpToken = 0;
  private pendingSwitch: PendingSwitch | null = null;
  /** Rendition picked by the client; new epochs start with it. Null = server default (highest). */
  private selectedRendition: number | null = null;
  /** Next video frame time that the pump has not sent yet, in seconds. */
  private videoCursorTime = 0;
  /** Client playback position from `progress`, in microseconds. */
  private playheadUs = 0;
  private playheadPaused = true;
  /** False until the client sends its first `progress`; then the send lead is not limited. */
  private progressKnown = false;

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
    this.pumpToken++;
    this.conn.close();
  }

  private handleMessage(message: ClientMessage): void {
    switch (message.type) {
      case 'hello':
        this.handleHello(message);
        break;
      case 'seek':
        if (this.runtime && this.source) {
          this.startPipeline(clampTime(message.time, this.source.probe.duration));
        }
        break;
      case 'selectRendition':
        this.handleSelectRendition(message);
        break;
      case 'progress':
        this.handleProgress(message);
        break;
      default:
        this.sendError('not_implemented', `${message.type} is not available yet`);
        break;
    }
  }

  private handleHello(message: Extract<ClientMessage, { type: 'hello' }>): void {
    if (this.runtime) {
      this.sendError('already_started', 'Session is already open');
      return;
    }
    if (message.protocol !== PROTOCOL_VERSION) {
      this.sendError('protocol_mismatch', `Server protocol is ${PROTOCOL_VERSION}`);
      this.conn.close(1002, 'protocol mismatch');
      return;
    }
    const runtime = this.hooks.getStream(message.streamId);
    if (!runtime) {
      this.sendError('unknown_stream', `No stream with id "${message.streamId}"`);
      this.conn.close(1008, 'unknown stream');
      return;
    }
    const source = this.hooks.getSource(runtime.definition.mainSourceId);
    if (!source) {
      this.sendError('unknown_source', `Main source "${runtime.definition.mainSourceId}" is missing`);
      this.conn.close(1011, 'source missing');
      return;
    }
    this.runtime = runtime;
    this.source = source;
    this.send({
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      sessionId: this.id,
    });
    const startTime = clampTime(message.startTime ?? 0, source.probe.duration);
    this.startPipeline(startTime);
  }

  /** Stop the running pump (if any), bump the epoch and start at `startTime`. */
  private startPipeline(startTime: number): void {
    const runtime = this.runtime;
    const source = this.source;
    if (!runtime || !source || this.closed) return;

    this.pumpToken++;
    this.pendingSwitch = null;
    this.playheadUs = Math.round(startTime * 1_000_000);
    this.playheadPaused = true;
    this.epoch++;
    const epoch = this.epoch;
    const token = this.pumpToken;

    const info = buildStreamInfo(runtime.definition, source, epoch, startTime);
    this.send({ type: 'info', info });

    this.videoCursorTime = startTime;
    const initialRendition = this.selectedRendition ?? runtime.definition.renditions.length - 1;
    void this.pump(runtime, source, epoch, token, startTime, initialRendition);
  }

  private handleSelectRendition(message: SelectRenditionMessage): void {
    const runtime = this.runtime;
    const source = this.source;
    if (!runtime || !source) return;
    const count = runtime.definition.renditions.length;
    // null = automatic: the server restarts at its default (highest) quality
    // and the client's ABR sends concrete indexes again.
    let index = message.index;
    if (index === null || index === undefined) index = count - 1;
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      this.sendError('unknown_rendition', `Rendition ${String(message.index)} does not exist`);
      return;
    }
    const maxTime = Math.max(0, source.probe.duration - 0.05);
    const fallback = Math.min(Math.max(0, this.videoCursorTime), maxTime);
    const time =
      typeof message.time === 'number' && Number.isFinite(message.time)
        ? clampTime(message.time, source.probe.duration)
        : fallback;
    this.selectedRendition = index;
    this.pendingSwitch = { rendition: index, time };
  }

  private handleProgress(message: ProgressMessage): void {
    if (!this.runtime || !this.source) return;
    const duration = this.source.probe.duration;
    this.playheadUs = Math.round(clampTime(message.time, duration) * 1_000_000);
    this.playheadPaused = message.paused === true;
    this.progressKnown = true;
  }

  private async pump(
    runtime: StreamRuntime,
    source: RegisteredSource,
    epoch: number,
    token: number,
    startTime: number,
    initialRendition: number,
  ): Promise<void> {
    const definition = runtime.definition;
    const cache = runtime.cache;
    const fps = source.probe.video.frameRate;
    const duration = source.probe.duration;
    const totalFrames = Math.max(1, Math.floor(duration * fps));
    const gopFrames = Math.max(1, Math.round(fps * definition.gopSeconds));
    const gopMs = Math.max(AUDIO_STEP_MS, Math.round((definition.gopSeconds * 1000) / AUDIO_STEP_MS) * AUDIO_STEP_MS);
    const hasAudio = source.probe.audio !== null;
    const durationMs = Math.round(duration * 1000);
    const maxTime = Math.max(0, duration - 0.05);
    const alive = () => !this.closed && token === this.pumpToken;

    const clampFrame = (time: number): number =>
      Math.min(totalFrames, Math.max(0, Math.floor(Math.min(Math.max(0, time), maxTime) * fps + 1e-6)));

    let rendition = initialRendition;
    /** Rendition for which a video config packet was sent in this run. */
    let sentRendition = -1;
    let videoFrame = clampFrame(startTime);
    let failed = false;
    const isAlive = () => alive() && !failed;

    // Audio and video are sent by two loops at the same time. When one track
    // waits for its send window, the other track still makes progress. So a
    // full audio window never holds video back.
    const sendAudio = async (): Promise<void> => {
      if (!hasAudio) return;
      let audioMs = Math.min(
        durationMs,
        Math.max(0, Math.floor((startTime * 1000) / AUDIO_STEP_MS) * AUDIO_STEP_MS),
      );
      while (isAlive() && audioMs < durationMs) {
        const endMs = Math.min((Math.floor(audioMs / gopMs) + 1) * gopMs, durationMs);
        const segment = await cache.getAudio(audioMs, endMs);
        if (!isAlive()) return;
        // Each segment is an independent Opus stream with its own OpusHead
        // and pre-skip. Send the config before every segment so the client
        // can flush and reconfigure its decoder at the segment start.
        await this.waitForSendWindow(audioMs * 1000, isAlive);
        if (!isAlive()) return;
        this.sendPacket(
          {
            track: 'audio',
            config: true,
            keyframe: false,
            timestampUs: audioMs * 1000,
            durationUs: 0,
            payload: segment.config,
          },
          epoch,
          initialRendition,
        );
        for (const packet of segment.packets) {
          await this.waitForSendWindow(packet.timestampUs + packet.durationUs, isAlive);
          if (!isAlive()) return;
          this.sendPacket(packet, epoch, initialRendition);
        }
        audioMs = endMs;
        // Let queued control messages (progress, seek, switch) run between
        // segments: cached segments resolve as microtasks and would otherwise
        // starve socket events.
        await sleep(0);
      }
    };

    const sendVideo = async (): Promise<void> => {
      while (isAlive() && videoFrame < totalFrames) {
        // Apply a pending rendition switch. Start the new rendition at the
        // playhead (or at the next unsent frame while playing), not at the
        // time the client asked: by now playback has moved on, and starting
        // behind the playhead makes the client drop the new frames as late.
        if (this.pendingSwitch) {
          const requestedFrame = clampFrame(this.pendingSwitch.time);
          // Without progress messages wait until the cursor reaches the
          // requested time, like the plain timeline walk did.
          if (this.progressKnown || requestedFrame <= videoFrame) {
            rendition = this.pendingSwitch.rendition;
            sentRendition = -1; // send a fresh avcC at the switch point
            this.pendingSwitch = null;
            if (this.progressKnown) {
              // Restart the video cursor at the playhead of the switch: the
              // client holds its clock there until the new rendition is
              // buffered, and it drops the old-rendition packets sent ahead
              // when the new video config arrives.
              const playheadFrame = clampFrame(this.playheadUs / 1_000_000);
              videoFrame = Math.min(totalFrames, Math.max(0, playheadFrame));
            } else {
              videoFrame = Math.min(videoFrame, requestedFrame);
            }
            this.videoCursorTime = videoFrame / fps;
          }
        }

        // If the video cursor fell behind the playhead (slow encode, network
        // or a late switch), skip the late frames. The next segment starts
        // with an IDR frame, so decoding resumes at the playhead at once.
        if (this.progressKnown) {
          const playheadFrame = clampFrame(this.playheadUs / 1_000_000);
          if (videoFrame < playheadFrame) {
            videoFrame = playheadFrame;
            this.videoCursorTime = videoFrame / fps;
          }
        }
        if (videoFrame >= totalFrames) return;

        const endFrame = Math.min((Math.floor(videoFrame / gopFrames) + 1) * gopFrames, totalFrames);
        const segment = await cache.getVideo(rendition, videoFrame, endFrame);
        if (!isAlive()) return;
        const startUs = Math.round((videoFrame * 1_000_000) / fps);
        if (sentRendition !== rendition) {
          sentRendition = rendition;
          await this.waitForSendWindow(startUs, isAlive);
          if (!isAlive()) return;
          this.sendPacket(
            {
              track: 'video',
              config: true,
              keyframe: false,
              timestampUs: startUs,
              durationUs: 0,
              payload: segment.config,
            },
            epoch,
            rendition,
          );
        }
        // Stop early when a rendition switch arrives while packets are still
        // waiting for the send window, so the switch starts at once.
        let segmentSent = true;
        for (const packet of segment.packets) {
          await this.waitForSendWindow(
            packet.timestampUs + packet.durationUs,
            () => isAlive() && this.pendingSwitch === null,
          );
          if (!isAlive()) return;
          if (this.pendingSwitch) {
            segmentSent = false;
            break;
          }
          this.sendPacket(packet, epoch, rendition);
        }
        if (!segmentSent) continue;
        videoFrame = endFrame;
        this.videoCursorTime = endFrame / fps;
        // Give queued control messages a turn between segments.
        await sleep(0);
      }
    };

    try {
      await Promise.all([sendAudio(), sendVideo()]);
      if (!isAlive()) return;
      this.send({ type: 'end', epoch });
    } catch (err) {
      failed = true;
      if (alive()) this.sendError('encode_failed', (err as Error).message);
    }
  }

  /**
   * Wait until a packet that ends at `endUs` may be sent: the socket buffer
   * must have room and, when the client reports progress, the media may not
   * go further ahead of the playhead than the current lead.
   */
  private async waitForSendWindow(endUs: number, alive: () => boolean): Promise<void> {
    while (alive()) {
      if (this.conn.bufferedAmount() <= MAX_BUFFERED_BYTES) {
        if (!this.progressKnown) return;
        const leadUs = (this.playheadPaused ? PAUSED_LEAD_S : PLAYING_LEAD_S) * 1_000_000;
        if (endUs <= this.playheadUs + leadUs) return;
      }
      await sleep(15);
    }
  }

  private sendPacket(packet: EncodedPacket, epoch: number, rendition: number): void {
    const flags =
      (packet.keyframe ? PacketFlags.Keyframe : 0) | (packet.config ? PacketFlags.Config : 0);
    const frame = writePacket(
      {
        version: PACKET_VERSION,
        flags,
        track: packet.track === 'video' ? PacketTrack.Video : PacketTrack.Audio,
        epoch,
        rendition,
        timestampUs: packet.timestampUs,
        durationUs: packet.durationUs,
      },
      packet.payload,
    );
    this.conn.sendBinary(frame);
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
