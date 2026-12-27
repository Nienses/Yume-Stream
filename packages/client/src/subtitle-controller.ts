/**
 * Subtitle state for one client: track selection, loaded track data, the
 * output-timeline cue map, text rendering (SRT/VTT) and SubtitlesOctopus
 * (ASS/SSA). Rendering is driven from the player's frame loop.
 */

import type {
  StreamInfo,
  SubtitleFormat,
  SubtitleTrackAttributes,
  SubtitleTrackId,
  TimelinePiece,
} from '@yume-stream/protocol';
import { OctopusRenderer, type OctopusOptions } from './subtitle-octopus.js';
import {
  activeCuesAt,
  mainTimeAtOutput,
  mapCuesToTimeline,
  parseSubtitleData,
  type SubtitleCue,
} from './subtitle-parse.js';
import { drawTextCues, type SubtitleStyle } from './subtitle-render.js';

export interface SubtitleTrackEvent {
  /** Selected track, or null when subtitles are off. */
  trackId: SubtitleTrackId | null;
  format: SubtitleFormat | null;
  /** True when the track data is loaded and the renderer can draw it. */
  loaded: boolean;
}

export interface SubtitleCueEvent {
  trackId: SubtitleTrackId | null;
  /** Cues active at the current position, on the effective timeline. */
  cues: SubtitleCue[];
}

export type SubtitleOverlayKind = 'none' | 'text' | 'ass';

export interface SubtitleControllerHooks {
  /** Transparent canvas for the built-in SRT/VTT text renderer. */
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  /** Transparent canvas for SubtitlesOctopus (ASS/SSA). */
  assCanvas: HTMLCanvasElement;
  style: SubtitleStyle;
  octopus?: OctopusOptions;
  /** Fetch the full subtitle file text of a track from its CDN URL. */
  requestTrack: (trackId: SubtitleTrackId) => Promise<string>;
  emitTrack: (event: SubtitleTrackEvent) => void;
  emitCue: (event: SubtitleCueEvent) => void;
  emitError: (error: Error) => void;
  /** SubtitlesOctopus painted a new frame asynchronously; compose again. */
  onOverlayDrawn: () => void;
  getCanvasSize: () => { width: number; height: number };
}

interface LoadedTrack {
  format: SubtitleFormat;
  data: string;
  /** Cues on the main source timeline. */
  cues: SubtitleCue[];
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

export class SubtitleController {
  private tracks: SubtitleTrackAttributes[] = [];
  private timeline: TimelinePiece[] = [];
  private selected: SubtitleTrackId | null = null;
  private readonly loaded = new Map<string, LoadedTrack>();
  private readonly waiting = new Map<string, Waiter[]>();
  /** Cues of the selected track on the effective (output) timeline. */
  private outputCues: SubtitleCue[] = [];
  private activeKey = '';
  private textDirty = true;
  private overlayState: SubtitleOverlayKind = 'none';
  private ass: OctopusRenderer | null = null;
  private assTrackId: SubtitleTrackId | null = null;
  private lastAssTime: number | null = null;
  /** True after SubtitlesOctopus painted for the current timeline/position. */
  private assPainted = false;
  private lastWidth = 0;
  private lastHeight = 0;
  private octopusDrawn = false;
  private destroyed = false;

  constructor(private readonly hooks: SubtitleControllerHooks) {}

  get trackId(): SubtitleTrackId | null {
    return this.selected;
  }

  get isLoaded(): boolean {
    return this.selected !== null && this.loaded.has(this.selected);
  }

  /** Which subtitle layer the current frame should include. */
  get overlayKind(): SubtitleOverlayKind {
    return this.overlayState;
  }

  /** Track list and timeline changed (connect, seek or mid-stream plan change). */
  onStreamInfo(info: StreamInfo): void {
    this.tracks = info.attributes.subtitles;
    this.timeline = info.timeline;
    if (this.selected !== null && !this.tracks.some((track) => track.id === this.selected)) {
      this.deselect();
    }
    this.recomputeOutputCues();
    this.textDirty = true;
    this.activeKey = '';
    // A seek or plan change moves the ASS timeline: clear the old frame and
    // wait for the worker to paint at the new time before showing it again.
    this.resetAssOverlay();
  }

  /** Pick a track, or null to turn subtitles off. Resolves when track data is ready. */
  async selectTrack(trackId: SubtitleTrackId | null): Promise<void> {
    if (this.destroyed) throw new Error('Client is destroyed');
    if (trackId === null) {
      this.deselect();
      return;
    }
    const track = this.tracks.find((entry) => entry.id === trackId);
    if (!track) throw new Error(`No subtitle track "${trackId}" in this stream`);
    if (this.selected !== trackId) {
      this.selected = trackId;
      this.teardownRenderer();
      this.recomputeOutputCues();
      this.activeKey = '';
      const cached = this.loaded.get(trackId);
      this.hooks.emitTrack({ trackId, format: track.format, loaded: cached !== undefined });
      this.textDirty = true;
      if (cached) this.activateTrack(trackId, cached);
    }
    const cached = this.loaded.get(trackId);
    if (cached) {
      if (this.assTrackId !== trackId && cached.format !== 'ass') this.textDirty = true;
      return;
    }
    await this.ensureLoaded(trackId);
  }

  /** Subtitle track text arrived (from its CDN URL). */
  acceptTrack(trackId: SubtitleTrackId, format: SubtitleFormat, data: string): void {
    if (this.destroyed) return;
    const loaded: LoadedTrack = {
      format,
      data,
      cues: parseSubtitleData(format, data),
    };
    this.loaded.set(trackId, loaded);
    if (this.selected === trackId) {
      this.recomputeOutputCues();
      this.activeKey = '';
      this.hooks.emitTrack({ trackId, format, loaded: true });
      this.activateTrack(trackId, loaded);
    }
    this.resolveWaiting(trackId);
  }

  /** Cues of a track on the current effective timeline. Loads the track when needed. */
  async getCues(trackId?: SubtitleTrackId): Promise<SubtitleCue[]> {
    if (this.destroyed) throw new Error('Client is destroyed');
    const id = trackId ?? this.selected;
    if (id === null) return [];
    if (!this.tracks.some((track) => track.id === id)) {
      throw new Error(`No subtitle track "${id}" in this stream`);
    }
    if (!this.loaded.has(id)) await this.ensureLoaded(id);
    const data = this.loaded.get(id);
    if (!data) return [];
    return mapCuesToTimeline(data.cues, this.timeline);
  }

  /** Cues active at the given output position for the selected track. */
  getActiveCues(posUs: number): SubtitleCue[] {
    if (this.selected === null || !this.loaded.has(this.selected)) return [];
    return activeCuesAt(this.outputCues, posUs / 1_000_000).map((cue) => ({ ...cue }));
  }

  /**
   * Update the subtitle overlay for an output position. Returns true when
   * the composed image must be redrawn (subtitle content or visibility
   * changed). Also emits `cue` events when the active cue set changes.
   */
  updateOverlay(posUs: number, width: number, height: number): boolean {
    if (this.destroyed) return false;
    let changed = false;
    if (width !== this.lastWidth || height !== this.lastHeight) {
      this.lastWidth = width;
      this.lastHeight = height;
      this.textDirty = true;
      if (this.ass) {
        this.ass.resize(width, height);
        this.lastAssTime = null;
        this.assPainted = false;
        this.clearAssCanvas();
        if (this.overlayState === 'ass') this.overlayState = 'none';
      }
      changed = true;
    }
    const data = this.selected !== null ? this.loaded.get(this.selected) : undefined;
    const active = data ? activeCuesAt(this.outputCues, posUs / 1_000_000) : [];
    const key = `${this.selected ?? ''}|${active
      .map((cue) => `${cue.index}@${cue.start.toFixed(3)}:${cue.text}`)
      .join('\u0001')}`;
    const activeChanged = key !== this.activeKey;
    if (activeChanged) {
      this.activeKey = key;
      this.hooks.emitCue({
        trackId: this.selected,
        cues: active.map((cue) => ({ ...cue })),
      });
    }

    if (!data) {
      if (this.overlayState !== 'none') {
        this.clearCanvases();
        this.overlayState = 'none';
        changed = true;
      }
      return changed;
    }

    if (data.format === 'ass') {
      const mainTime = mainTimeAtOutput(this.timeline, posUs / 1_000_000);
      if (mainTime === null) {
        // An inserted clip plays: no main-timeline subtitles there.
        if (this.overlayState !== 'none') {
          this.overlayState = 'none';
          changed = true;
        }
        if (this.ass && this.lastAssTime !== -1000) {
          this.lastAssTime = -1000;
          this.assPainted = false;
          this.clearAssCanvas();
          this.ass.setTime(-1000);
        }
        return changed;
      }
      if (!this.ass || this.assTrackId !== this.selected) {
        if (this.overlayState !== 'none') {
          this.overlayState = 'none';
          changed = true;
        }
        return changed;
      }
      // The ASS canvas was cleared while hidden: drop the old painted state
      // and do not show the layer until the worker paints the main time.
      if (this.lastAssTime === -1000 && this.overlayState !== 'none') {
        this.overlayState = 'none';
        changed = true;
      }
      if (this.lastAssTime === -1000) {
        this.assPainted = false;
        this.clearAssCanvas();
      }
      if (!this.assPainted) {
        if (this.lastAssTime === null || Math.abs(mainTime - this.lastAssTime) >= 0.004) {
          this.lastAssTime = mainTime;
          this.ass.setTime(mainTime);
        }
        return changed;
      }
      if (this.overlayState !== 'ass') {
        this.overlayState = 'ass';
        changed = true;
      }
      if (this.lastAssTime === null || Math.abs(mainTime - this.lastAssTime) >= 0.004) {
        this.lastAssTime = mainTime;
        this.ass.setTime(mainTime);
      }
      return changed;
    }

    // SRT / WebVTT text renderer.
    const nextState: SubtitleOverlayKind = active.length > 0 ? 'text' : 'none';
    if (this.textDirty || activeChanged || this.overlayState !== nextState) {
      this.clearTextCanvas();
      if (active.length > 0) {
        drawTextCues(this.hooks.context, width, height, active, this.hooks.style);
      }
      this.overlayState = nextState;
      this.textDirty = false;
      changed = true;
    }
    return changed;
  }

  /** True once after SubtitlesOctopus has painted a frame. */
  consumeOctopusDrawn(): boolean {
    const drawn = this.octopusDrawn;
    this.octopusDrawn = false;
    return drawn && this.overlayState === 'ass';
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.teardownRenderer();
    const error = new Error('Client is destroyed');
    for (const list of this.waiting.values()) {
      for (const waiter of list) waiter.reject(error);
    }
    this.waiting.clear();
  }

  private deselect(): void {
    if (this.selected === null && this.overlayState === 'none') return;
    this.selected = null;
    this.teardownRenderer();
    this.recomputeOutputCues();
    this.activeKey = '';
    this.overlayState = 'none';
    this.hooks.emitTrack({ trackId: null, format: null, loaded: false });
  }

  private recomputeOutputCues(): void {
    const data = this.selected !== null ? this.loaded.get(this.selected) : undefined;
    this.outputCues = data ? mapCuesToTimeline(data.cues, this.timeline) : [];
  }

  private ensureLoaded(trackId: SubtitleTrackId): Promise<void> {
    if (this.loaded.has(trackId)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const list = this.waiting.get(trackId) ?? [];
      list.push({ resolve, reject });
      this.waiting.set(trackId, list);
      if (list.length === 1) {
        const track = this.tracks.find((entry) => entry.id === trackId);
        if (!track) {
          this.waiting.delete(trackId);
          reject(new Error(`No subtitle track "${trackId}" in this stream`));
          return;
        }
        this.hooks.requestTrack(trackId).then(
          (text) => {
            if (this.destroyed) return;
            this.acceptTrack(track.id, track.format, text);
          },
          (err: unknown) => {
            const error = err instanceof Error ? err : new Error(String(err));
            const waiters = this.waiting.get(trackId);
            this.waiting.delete(trackId);
            for (const waiter of waiters ?? []) waiter.reject(error);
            this.hooks.emitError(error);
          },
        );
      }
    });
  }

  private resolveWaiting(trackId: SubtitleTrackId): void {
    const list = this.waiting.get(trackId);
    if (!list) return;
    this.waiting.delete(trackId);
    for (const waiter of list) waiter.resolve();
  }

  private activateTrack(trackId: SubtitleTrackId, data: LoadedTrack): void {
    this.teardownRenderer();
    this.textDirty = true;
    if (data.format !== 'ass') return;
    const options = this.hooks.octopus;
    if (!options) {
      this.hooks.emitError(
        new Error(
          'ASS subtitles need SubtitlesOctopus. Pass subtitles.octopus.workerUrl in the client options.',
        ),
      );
      return;
    }
    const renderer = new OctopusRenderer(this.hooks.assCanvas, options, data.data, {
      onDraw: () => {
        if (this.ass !== renderer) return;
        this.assPainted = true;
        this.octopusDrawn = true;
        this.hooks.onOverlayDrawn();
      },
      onError: (error) => {
        if (this.ass === renderer) this.hooks.emitError(error);
      },
    });
    this.ass = renderer;
    this.assTrackId = trackId;
    this.lastAssTime = null;
    void renderer
      .init()
      .then(() => {
        if (this.ass !== renderer) return;
        const { width, height } = this.hooks.getCanvasSize();
        if (width > 0 && height > 0) renderer.resize(width, height);
      })
      .catch((err: unknown) => {
        if (this.ass !== renderer) return;
        this.ass = null;
        this.assTrackId = null;
        renderer.dispose();
        this.hooks.emitError(err instanceof Error ? err : new Error(String(err)));
      });
  }

  private teardownRenderer(): void {
    if (this.ass) {
      const renderer = this.ass;
      this.ass = null;
      this.assTrackId = null;
      renderer.dispose();
    }
    this.assTrackId = null;
    this.assPainted = false;
    this.lastAssTime = null;
    this.overlayState = 'none';
    this.octopusDrawn = false;
    this.clearCanvases();
  }

  private resetAssOverlay(): void {
    this.assPainted = false;
    this.lastAssTime = null;
    if (this.overlayState === 'ass') this.overlayState = 'none';
    this.clearAssCanvas();
  }

  private clearCanvases(): void {
    this.clearTextCanvas();
    this.clearAssCanvas();
  }

  private clearAssCanvas(): void {
    try {
      this.hooks.assCanvas.getContext('2d')?.clearRect(
        0,
        0,
        this.hooks.assCanvas.width,
        this.hooks.assCanvas.height,
      );
    } catch {
      // The canvas can be gone during teardown.
    }
  }

  private clearTextCanvas(): void {
    try {
      this.hooks.context.clearRect(0, 0, this.hooks.canvas.width, this.hooks.canvas.height);
    } catch {
      // The canvas can be gone during teardown.
    }
  }
}
