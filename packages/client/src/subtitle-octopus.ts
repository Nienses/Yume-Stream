/**
 * ASS/SSA rendering through SubtitlesOctopus (libass in a Web Worker).
 *
 * The SubtitlesOctopus files are not bundled with the client. The developer
 * hosts them and passes their URLs in `subtitles.octopus`; the script is
 * loaded on demand when an ASS track is selected.
 */

export interface OctopusOptions {
  /** URL of subtitles-octopus.js. Not needed when the script is already on the page. */
  scriptUrl?: string;
  /** URL of subtitles-octopus-worker.js (WebAssembly worker). */
  workerUrl: string;
  /** URL of subtitles-octopus-worker-legacy.js (asm.js fallback). */
  legacyWorkerUrl?: string;
  /** URL of the fallback font file, used when an ASS style names an unknown font. */
  fallbackFont?: string;
  /** URLs of extra font files used by the ASS styles. */
  fonts?: string[];
  /** Available font files by lower-case family name, e.g. { "noto sans": "/fonts/NotoSans.ttf" }. */
  availableFonts?: Record<string, string>;
  /** Worker render target frames per second. Default 30. */
  targetFps?: number;
}

interface OctopusInstance {
  setCurrentTime(time: number): void;
  setTrack(content: string): void;
  resize(width: number, height: number): void;
  dispose(): void;
}

type OctopusConstructor = new (options: Record<string, unknown>) => OctopusInstance;

interface OctopusWindow extends Window {
  SubtitlesOctopus?: OctopusConstructor;
}

const scriptLoads = new Map<string, Promise<OctopusConstructor>>();

function getGlobalOctopus(): OctopusConstructor | undefined {
  return (window as OctopusWindow).SubtitlesOctopus;
}

/** Load the SubtitlesOctopus browser script once and return its constructor. */
export function loadOctopusScript(scriptUrl?: string): Promise<OctopusConstructor> {
  const existing = getGlobalOctopus();
  if (existing) return Promise.resolve(existing);
  if (!scriptUrl) {
    return Promise.reject(
      new Error(
        'ASS subtitles need SubtitlesOctopus. Load subtitles-octopus.js or pass subtitles.octopus.scriptUrl.',
      ),
    );
  }
  const cached = scriptLoads.get(scriptUrl);
  if (cached) return cached;
  const promise = new Promise<OctopusConstructor>((resolve, reject) => {
    const done = (): void => {
      const ctor = getGlobalOctopus();
      if (ctor) resolve(ctor);
      else reject(new Error(`SubtitlesOctopus did not load from ${scriptUrl}`));
    };
    const script = document.createElement('script');
    script.src = scriptUrl;
    script.async = true;
    script.addEventListener('load', done, { once: true });
    script.addEventListener(
      'error',
      () => {
        scriptLoads.delete(scriptUrl);
        reject(new Error(`SubtitlesOctopus script failed to load: ${scriptUrl}`));
      },
      { once: true },
    );
    document.head.appendChild(script);
  });
  scriptLoads.set(scriptUrl, promise);
  return promise;
}

export interface OctopusHooks {
  /** Called after SubtitlesOctopus draws a subtitle frame on the canvas. */
  onDraw: () => void;
  onError: (error: Error) => void;
}

/** One running SubtitlesOctopus instance attached to the subtitle canvas. */
export class OctopusRenderer {
  private instance: OctopusInstance | null = null;
  private disposed = false;
  private contextPatched = false;
  private width = 0;
  private height = 0;
  private lastTime: number | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly options: OctopusOptions,
    private readonly data: string,
    private readonly hooks: OctopusHooks,
  ) {}

  /** Create the worker and set the subtitle content. Rejects on asset errors. */
  async init(): Promise<void> {
    const ctor = await loadOctopusScript(this.options.scriptUrl);
    if (this.disposed) return;
    this.patchContext();
    const options: Record<string, unknown> = {
      canvas: this.canvas,
      subContent: this.data,
      workerUrl: this.options.workerUrl,
      renderMode: 'wasm-blend',
      targetFps: this.options.targetFps ?? 30,
      fonts: this.options.fonts ?? [],
      availableFonts: this.options.availableFonts ?? {},
      onError: (err: unknown) => {
        if (this.disposed) return;
        const message = err instanceof Error ? err.message : String(err);
        this.hooks.onError(new Error(`SubtitlesOctopus error: ${message}`));
      },
    };
    if (this.options.legacyWorkerUrl) {
      options.legacyWorkerUrl = this.options.legacyWorkerUrl;
    }
    if (this.options.fallbackFont) {
      options.fallbackFont = this.options.fallbackFont;
    }
    try {
      this.instance = new ctor(options);
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (this.width > 0 && this.height > 0) this.resize(this.width, this.height);
    if (this.lastTime !== null) this.instance.setCurrentTime(this.lastTime);
  }

  resize(width: number, height: number): void {
    this.width = width;
    this.height = height;
    if (this.disposed || !this.instance) return;
    this.instance.resize(width, height);
    // The worker repaints after a resize; request the current time again.
    if (this.lastTime !== null) this.instance.setCurrentTime(this.lastTime);
  }

  setTime(seconds: number): void {
    this.lastTime = seconds;
    if (this.disposed || !this.instance) return;
    this.instance.setCurrentTime(seconds);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.instance) {
      try {
        this.instance.dispose();
      } catch {
        // The worker may already be gone.
      }
      this.instance = null;
    }
    try {
      const ctx = this.canvas.getContext('2d');
      ctx?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    } catch {
      // The canvas may no longer have a 2D context.
    }
  }

  /**
   * Wrap ctx.drawImage so the compositor knows when SubtitlesOctopus has
   * painted a new subtitle frame (it draws asynchronously after a time set).
   */
  private patchContext(): void {
    if (this.contextPatched) return;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    const original = ctx.drawImage.bind(ctx);
    try {
      (ctx as { drawImage: CanvasRenderingContext2D['drawImage'] }).drawImage = ((
        ...args: Parameters<CanvasRenderingContext2D['drawImage']>
      ) => {
        original(...args);
        if (!this.disposed) this.hooks.onDraw();
      }) as CanvasRenderingContext2D['drawImage'];
      this.contextPatched = true;
    } catch {
      // If the method can not be replaced, the controller's redraw window still composes.
    }
  }
}
