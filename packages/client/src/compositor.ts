/**
 * Frame compositor: the video renderer draws to an offscreen video canvas,
 * subtitles are drawn on transparent overlay canvases (text and ASS have
 * separate canvases so a late ASS worker draw can not overwrite text), and
 * one copy goes to the visible canvas. Later steps add filters and
 * screenshots on the same virtual canvases.
 */

/** Which subtitle layer is copied onto the visible canvas. */
export type OverlayLayer = 'none' | 'text' | 'ass';

export class FrameCompositor {
  /** Render target of the WebGPU/WebGL video renderer. */
  readonly videoCanvas: HTMLCanvasElement;
  /** Transparent canvas with the SRT/VTT text renderer output. */
  readonly textCanvas: HTMLCanvasElement;
  readonly textContext: CanvasRenderingContext2D;
  /** Transparent canvas with the SubtitlesOctopus (ASS/SSA) output. */
  readonly assCanvas: HTMLCanvasElement;
  private readonly outputCanvas: HTMLCanvasElement;
  private readonly outputContext: CanvasRenderingContext2D;
  private width = 0;
  private height = 0;

  constructor(outputCanvas: HTMLCanvasElement) {
    this.outputCanvas = outputCanvas;
    const outputContext = outputCanvas.getContext('2d');
    if (!outputContext) throw new Error('2D canvas context is not available');
    this.outputContext = outputContext;
    this.videoCanvas = document.createElement('canvas');
    this.textCanvas = document.createElement('canvas');
    this.assCanvas = document.createElement('canvas');
    const textContext = this.textCanvas.getContext('2d');
    if (!textContext) throw new Error('2D canvas context for subtitles is not available');
    this.textContext = textContext;
  }

  get videoWidth(): number {
    return this.width;
  }

  get videoHeight(): number {
    return this.height;
  }

  /** Match the overlay and output canvases to the video canvas size. */
  syncSize(): boolean {
    const width = this.videoCanvas.width;
    const height = this.videoCanvas.height;
    if (width === 0 || height === 0) return false;
    if (width === this.width && height === this.height) return false;
    this.width = width;
    this.height = height;
    this.textCanvas.width = width;
    this.textCanvas.height = height;
    // The ASS canvas is resized by SubtitlesOctopus (it must tell its worker
    // the new size), so it is left alone here.
    this.outputCanvas.width = width;
    this.outputCanvas.height = height;
    return true;
  }

  /** Draw the video frame and the selected subtitle layer on the visible canvas. */
  compose(overlay: OverlayLayer): void {
    if (this.width === 0 || this.height === 0) return;
    this.outputContext.drawImage(this.videoCanvas, 0, 0, this.width, this.height);
    if (overlay === 'text') {
      this.outputContext.drawImage(this.textCanvas, 0, 0, this.width, this.height);
    } else if (overlay === 'ass') {
      this.outputContext.drawImage(this.assCanvas, 0, 0, this.width, this.height);
    }
  }
}
