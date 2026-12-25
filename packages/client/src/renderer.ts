/**
 * Video frame renderers.
 * WebGPU is used when available; otherwise the WebGL2 fallback.
 * Post-processing filters run in the fragment shader of both backends,
 * before the compositor copies the subtitle layer on top.
 * A WebGPU renderer can also run an external GPU effect chain: several
 * compute or render passes (for example an Anime4K upscaler) with their own
 * output size. WebGL2 runs the built-in filters only and warns when an
 * external effect is set.
 */

import {
  DEFAULT_FILTER_STRENGTH,
  filterMode,
  type FilterOptions,
  type VideoFilterId,
} from './filters.js';

export type RenderBackend = 'webgpu' | 'webgl2';

/** Image size in pixels. */
export interface Size {
  width: number;
  height: number;
}

/** Renderer state for diagnostics. */
export interface RendererStats {
  /** Current render output (video canvas) size in pixels. */
  outputWidth: number;
  outputHeight: number;
  /** Name of the external GPU effect, or null when none is set. */
  effect: string | null;
  /** True while the external GPU effect runs (WebGPU only). */
  effectActive: boolean;
  /** Smoothed GPU time per drawn frame in milliseconds, or null. */
  gpuMs: number | null;
  /** Frames dropped because the GPU was still busy with the last frame. */
  skippedFrames: number;
  /** Frames finished on the GPU (WebGPU only). */
  completedFrames: number;
}

/** Context given to an external GPU effect factory. */
export interface GpuEffectContext {
  /** GPU device of the WebGPU renderer. */
  device: GPUDevice;
  /** Texture with the current video frame (rgba16float, inputSize pixels). */
  inputTexture: GPUTexture;
  /** Size of the input frame in pixels. */
  inputSize: Size;
  /** Requested output size in pixels (defaults to the input size). */
  outputSize: Size;
}

/** One running frame of an external GPU effect chain. */
export interface GpuEffectPipeline {
  /** Record this frame's GPU work. The input texture holds the frame. */
  pass(encoder: GPUCommandEncoder): void;
  /** Texture with the result; its size is the renderer output size. */
  getOutputTexture(): GPUTexture;
  /** Optional: free textures and pipelines when the effect is replaced. */
  destroy?(): void;
}

/**
 * Description of an external GPU effect chain (WebGPU only). The renderer
 * calls `create` for a new input size and gives it an rgba16float input
 * texture that holds each video frame. The output texture size sets the
 * render output size (for example 3840x2160).
 */
export interface GpuEffectDescriptor {
  /** Name used in logs, warnings and diagnostics. */
  name: string;
  /** Output size in pixels, for example `{ width: 3840, height: 2160 }`. Default: input size. */
  outputSize?: Size;
  /** Create the effect pipelines for one input size. */
  create(context: GpuEffectContext): GpuEffectPipeline;
}

export interface FrameRenderer {
  readonly backend: RenderBackend;
  /**
   * Draw a frame. Returns false when the frame was dropped because the GPU
   * is still busy with the previous frame.
   */
  render(frame: VideoFrame): boolean;
  /** Set the built-in post-processing filter used for the next renders. */
  setFilter(filter: VideoFilterId, options?: FilterOptions): void;
  /** Set or clear the external GPU effect. WebGL2 logs a warning and skips it. */
  setGpuEffect(effect: GpuEffectDescriptor | null): void;
  /** Renderer state for diagnostics. */
  getStats(): RendererStats;
  destroy(): void;
}

const WGSL_FILTER_PARAMS = /* wgsl */ `
struct FilterParams {
  mode: u32,
  strength: f32,
  pad0: u32,
  pad1: u32,
}
`;

const WGSL_VERTEX = /* wgsl */ `
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}

@vertex
fn vs(@builtin(vertex_index) index: u32) -> VertexOut {
  var corners = array<vec2f, 3>(
    vec2f(-1.0, -1.0),
    vec2f(3.0, -1.0),
    vec2f(-1.0, 3.0),
  );
  let p = corners[index];
  var out: VertexOut;
  out.position = vec4f(p, 0.0, 1.0);
  out.uv = vec2f((p.x + 1.0) * 0.5, (1.0 - p.y) * 0.5);
  return out;
}
`;

// Present pass for the plain path: samples the decoded frame directly.
const WGSL_EXTERNAL_SHADER = /* wgsl */ `
${WGSL_VERTEX}
${WGSL_FILTER_PARAMS}

@group(0) @binding(0) var frameTexture: texture_external;
@group(0) @binding(1) var frameSampler: sampler;
@group(0) @binding(2) var<uniform> filterParams: FilterParams;

@fragment
fn fs(input: VertexOut) -> @location(0) vec4f {
  let color = textureSampleBaseClampToEdge(frameTexture, frameSampler, input.uv);
  switch (filterParams.mode) {
    case 1u: {
      // Grayscale (Rec. 709 luma).
      let luma = dot(color.rgb, vec3f(0.2126, 0.7152, 0.0722));
      return vec4f(vec3f(luma), color.a);
    }
    case 2u: {
      // Sepia tone matrix.
      let r = clamp(dot(color.rgb, vec3f(0.393, 0.769, 0.189)), 0.0, 1.0);
      let g = clamp(dot(color.rgb, vec3f(0.349, 0.686, 0.168)), 0.0, 1.0);
      let b = clamp(dot(color.rgb, vec3f(0.272, 0.534, 0.131)), 0.0, 1.0);
      return vec4f(r, g, b, color.a);
    }
    case 3u: {
      // Invert.
      return vec4f(1.0 - color.rgb, color.a);
    }
    case 4u: {
      // 3x3 box blur; the radius follows the frame height, so it looks the
      // same at every rendition. The strength scales the radius.
      let dims = vec2f(textureDimensions(frameTexture));
      let radius = max(1.0, dims.y / 180.0) * max(0.0, filterParams.strength);
      let step = vec2f(radius) / dims;
      var sum = vec4f(0.0);
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let uv = input.uv + vec2f(f32(x), f32(y)) * step;
          sum += textureSampleBaseClampToEdge(frameTexture, frameSampler, uv);
        }
      }
      return sum / 9.0;
    }
    case 5u: {
      // Saturation: mix between the luma (0) and the original color (1).
      let luma = dot(color.rgb, vec3f(0.2126, 0.7152, 0.0722));
      let rgb = clamp(mix(vec3f(luma), color.rgb, max(0.0, filterParams.strength)), vec3f(0.0), vec3f(1.0));
      return vec4f(rgb, color.a);
    }
    default: {
      return color;
    }
  }
}
`;

// Present pass after an external GPU effect: samples its output texture and
// applies the built-in filter on top of the effect result.
const WGSL_TEXTURE_SHADER = /* wgsl */ `
${WGSL_VERTEX}
${WGSL_FILTER_PARAMS}

@group(0) @binding(0) var srcTexture: texture_2d<f32>;
@group(0) @binding(1) var srcSampler: sampler;
@group(0) @binding(2) var<uniform> filterParams: FilterParams;

@fragment
fn fs(input: VertexOut) -> @location(0) vec4f {
  let color = textureSampleLevel(srcTexture, srcSampler, input.uv, 0.0);
  switch (filterParams.mode) {
    case 1u: {
      let luma = dot(color.rgb, vec3f(0.2126, 0.7152, 0.0722));
      return vec4f(vec3f(luma), color.a);
    }
    case 2u: {
      let r = clamp(dot(color.rgb, vec3f(0.393, 0.769, 0.189)), 0.0, 1.0);
      let g = clamp(dot(color.rgb, vec3f(0.349, 0.686, 0.168)), 0.0, 1.0);
      let b = clamp(dot(color.rgb, vec3f(0.272, 0.534, 0.131)), 0.0, 1.0);
      return vec4f(r, g, b, color.a);
    }
    case 3u: {
      return vec4f(1.0 - color.rgb, color.a);
    }
    case 4u: {
      let dims = vec2f(textureDimensions(srcTexture));
      let radius = max(1.0, dims.y / 180.0) * max(0.0, filterParams.strength);
      let step = vec2f(radius) / dims;
      var sum = vec4f(0.0);
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let uv = input.uv + vec2f(f32(x), f32(y)) * step;
          sum += textureSampleLevel(srcTexture, srcSampler, uv, 0.0);
        }
      }
      return sum / 9.0;
    }
    case 5u: {
      let luma = dot(color.rgb, vec3f(0.2126, 0.7152, 0.0722));
      let rgb = clamp(mix(vec3f(luma), color.rgb, max(0.0, filterParams.strength)), vec3f(0.0), vec3f(1.0));
      return vec4f(rgb, color.a);
    }
    default: {
      return color;
    }
  }
}
`;

// With an external GPU effect, up to two frames may be in flight: one runs on
// the GPU while the next one gets ready, which keeps the GPU busy between
// animation frames. Frames beyond that are dropped (the picture stays close
// to the audio clock).
const EFFECT_MAX_IN_FLIGHT = 2;

interface ActiveEffect {
  descriptor: GpuEffectDescriptor;
  inputWidth: number;
  inputHeight: number;
  outputWidth: number;
  outputHeight: number;
  inputTexture: GPUTexture;
  pipeline: GpuEffectPipeline;
}

class WebGpuRenderer implements FrameRenderer {
  readonly backend = 'webgpu' as const;
  private readonly canvas: HTMLCanvasElement;
  private readonly context: GPUCanvasContext;
  private readonly device: GPUDevice;
  private readonly sampler: GPUSampler;
  private readonly filterBuffer: GPUBuffer;
  private readonly blitBuffer: GPUBuffer;
  private readonly transparentPipeline: GPURenderPipeline;
  private readonly blitPipeline: GPURenderPipeline;
  private readonly texturePipeline: GPURenderPipeline;
  private filter: VideoFilterId = 'none';
  private strength = 1;
  private effectDescriptor: GpuEffectDescriptor | null = null;
  private activeEffect: ActiveEffect | null = null;
  /** Submitted frames that are not done on the GPU yet (plain or effect path). */
  private inFlight = 0;
  private submitToken = 0;
  private gpuMs: number | null = null;
  private skippedFrames = 0;
  private completedFrames = 0;

  constructor(
    canvas: HTMLCanvasElement,
    context: GPUCanvasContext,
    device: GPUDevice,
    format: GPUTextureFormat,
  ) {
    this.canvas = canvas;
    this.context = context;
    this.device = device;
    this.device.lost.then((info) => console.warn('[YumeStream] WebGPU device lost:', info.message));

    const externalModule = device.createShaderModule({ code: WGSL_EXTERNAL_SHADER });
    const textureModule = device.createShaderModule({ code: WGSL_TEXTURE_SHADER });
    const presentTargets = [{ format }];
    // Plain path: decoded frame texture straight to the canvas.
    this.transparentPipeline = device.createRenderPipeline({
      label: 'yume present external',
      layout: 'auto',
      vertex: { module: externalModule, entryPoint: 'vs' },
      fragment: { module: externalModule, entryPoint: 'fs', targets: presentTargets },
      primitive: { topology: 'triangle-list' },
    });
    // Effect path: decoded frame into the effect input texture (rgba16float).
    this.blitPipeline = device.createRenderPipeline({
      label: 'yume effect input',
      layout: 'auto',
      vertex: { module: externalModule, entryPoint: 'vs' },
      fragment: { module: externalModule, entryPoint: 'fs', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list' },
    });
    // Effect path: effect output texture + built-in filter to the canvas.
    this.texturePipeline = device.createRenderPipeline({
      label: 'yume present texture',
      layout: 'auto',
      vertex: { module: textureModule, entryPoint: 'vs' },
      fragment: { module: textureModule, entryPoint: 'fs', targets: presentTargets },
      primitive: { topology: 'triangle-list' },
    });
    this.sampler = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    this.filterBuffer = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.blitBuffer = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this.blitBuffer, 0, new Uint8Array(16));
    this.setFilter('none');
    this.context.configure({ device, format, alphaMode: 'opaque' });
  }

  setFilter(filter: VideoFilterId, options: FilterOptions = {}): void {
    this.filter = filter;
    this.strength = options.strength ?? DEFAULT_FILTER_STRENGTH[filter];
    const data = new ArrayBuffer(16);
    new Uint32Array(data, 0, 1)[0] = filterMode(filter);
    new Float32Array(data, 4, 1)[0] = this.strength;
    this.device.queue.writeBuffer(this.filterBuffer, 0, data);
  }

  setGpuEffect(effect: GpuEffectDescriptor | null): void {
    this.effectDescriptor = effect;
    if (!effect && this.activeEffect) {
      this.releaseEffect(this.activeEffect);
      this.activeEffect = null;
    }
  }

  render(frame: VideoFrame): boolean {
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    if (this.effectDescriptor) {
      if (this.inFlight >= EFFECT_MAX_IN_FLIGHT) {
        // The GPU is still busy: drop this frame so playback stays close to
        // the audio and no long queue builds up. Two frames in flight keep
        // the GPU fed between animation frames.
        this.skippedFrames++;
        return false;
      }
      const active = this.ensureEffect(width, height);
      if (active) {
        this.renderWithEffect(frame, active);
        return true;
      }
    }
    this.renderPlain(frame, width, height);
    return true;
  }

  getStats(): RendererStats {
    return {
      outputWidth: this.canvas.width,
      outputHeight: this.canvas.height,
      effect: this.effectDescriptor?.name ?? null,
      effectActive: this.activeEffect !== null,
      gpuMs: this.gpuMs,
      skippedFrames: this.skippedFrames,
      completedFrames: this.completedFrames,
    };
  }

  destroy(): void {
    if (this.activeEffect) {
      this.releaseEffect(this.activeEffect);
      this.activeEffect = null;
    }
    this.filterBuffer.destroy();
    this.blitBuffer.destroy();
    this.device.destroy();
  }

  private ensureEffect(width: number, height: number): ActiveEffect | null {
    const descriptor = this.effectDescriptor;
    if (!descriptor) return null;
    const current = this.activeEffect;
    if (
      current &&
      current.descriptor === descriptor &&
      current.inputWidth === width &&
      current.inputHeight === height
    ) {
      return current;
    }
    if (current) {
      this.releaseEffect(current);
      this.activeEffect = null;
    }
    const device = this.device;
    const inputTexture = device.createTexture({
      label: 'yume effect input',
      size: [width, height, 1],
      format: 'rgba16float',
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const outputSize = descriptor.outputSize ?? { width, height };
    let pipeline: GpuEffectPipeline;
    try {
      pipeline = descriptor.create({
        device,
        inputTexture,
        inputSize: { width, height },
        outputSize: { width: Math.max(1, Math.round(outputSize.width)), height: Math.max(1, Math.round(outputSize.height)) },
      });
    } catch (err) {
      inputTexture.destroy();
      // Keep running without the effect instead of stopping playback.
      console.warn(`[YumeStream] GPU effect "${descriptor.name}" could not be created; it is skipped.`, err);
      this.effectDescriptor = null;
      return null;
    }
    const outputTexture = pipeline.getOutputTexture();
    const active: ActiveEffect = {
      descriptor,
      inputWidth: width,
      inputHeight: height,
      outputWidth: outputTexture.width,
      outputHeight: outputTexture.height,
      inputTexture,
      pipeline,
    };
    this.activeEffect = active;
    this.resizeCanvas(active.outputWidth, active.outputHeight);
    return active;
  }

  private releaseEffect(active: ActiveEffect): void {
    try {
      active.pipeline.destroy?.();
    } catch (err) {
      console.warn('[YumeStream] GPU effect destroy failed:', err);
    }
    active.inputTexture.destroy();
  }

  private resizeCanvas(width: number, height: number): void {
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  }

  private renderPlain(frame: VideoFrame, width: number, height: number): void {
    this.resizeCanvas(width, height);
    const device = this.device;
    const external = device.importExternalTexture({ source: frame });
    const bindGroup = device.createBindGroup({
      layout: this.transparentPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: external },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: { buffer: this.filterBuffer } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    pass.setPipeline(this.transparentPipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    this.submit(encoder);
  }

  private renderWithEffect(frame: VideoFrame, active: ActiveEffect): void {
    const device = this.device;
    const external = device.importExternalTexture({ source: frame });
    const blitGroup = device.createBindGroup({
      layout: this.blitPipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: external },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: { buffer: this.blitBuffer } },
      ],
    });
    const encoder = device.createCommandEncoder();
    const blitPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: active.inputTexture.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    blitPass.setPipeline(this.blitPipeline);
    blitPass.setBindGroup(0, blitGroup);
    blitPass.draw(3);
    blitPass.end();

    active.pipeline.pass(encoder);

    const output = active.pipeline.getOutputTexture();
    if (output.width !== this.canvas.width || output.height !== this.canvas.height) {
      this.resizeCanvas(output.width, output.height);
      active.outputWidth = output.width;
      active.outputHeight = output.height;
    }
    const presentGroup = device.createBindGroup({
      layout: this.texturePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: output.createView() },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: { buffer: this.filterBuffer } },
      ],
    });
    const presentPass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    presentPass.setPipeline(this.texturePipeline);
    presentPass.setBindGroup(0, presentGroup);
    presentPass.draw(3);
    presentPass.end();
    this.submit(encoder);
  }

  private submit(encoder: GPUCommandEncoder): void {
    const startedMs = performance.now();
    this.device.queue.submit([encoder.finish()]);
    const token = ++this.submitToken;
    this.inFlight++;
    this.device.queue
      .onSubmittedWorkDone()
      .then(() => {
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.completedFrames++;
        if (token !== this.submitToken) return;
        const elapsed = performance.now() - startedMs;
        this.gpuMs = this.gpuMs === null ? elapsed : this.gpuMs * 0.8 + elapsed * 0.2;
      })
      .catch(() => {
        this.inFlight = Math.max(0, this.inFlight - 1);
      });
  }
}

const GL_VERTEX = `#version 300 es
in vec2 aPosition;
out vec2 vUv;
void main() {
  vUv = vec2((aPosition.x + 1.0) * 0.5, (1.0 - aPosition.y) * 0.5);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}`;

const GL_FRAGMENT = `#version 300 es
precision mediump float;
uniform sampler2D uTexture;
uniform int uMode;
uniform float uStrength;
uniform vec2 uTexel;
in vec2 vUv;
out vec4 outColor;
void main() {
  vec4 color = texture(uTexture, vUv);
  if (uMode == 1) {
    float luma = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
    color = vec4(vec3(luma), color.a);
  } else if (uMode == 2) {
    vec3 rgb = clamp(vec3(
      dot(color.rgb, vec3(0.393, 0.769, 0.189)),
      dot(color.rgb, vec3(0.349, 0.686, 0.168)),
      dot(color.rgb, vec3(0.272, 0.534, 0.131))), 0.0, 1.0);
    color = vec4(rgb, color.a);
  } else if (uMode == 3) {
    color = vec4(1.0 - color.rgb, color.a);
  } else if (uMode == 4) {
    float radius = max(1.0, (1.0 / uTexel.y) / 180.0) * max(0.0, uStrength);
    vec2 step = radius * uTexel;
    vec4 sum = vec4(0.0);
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        sum += texture(uTexture, vUv + vec2(float(x), float(y)) * step);
      }
    }
    color = sum / 9.0;
  } else if (uMode == 5) {
    float luma = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
    vec3 rgb = clamp(mix(vec3(luma), color.rgb, max(0.0, uStrength)), vec3(0.0), vec3(1.0));
    color = vec4(rgb, color.a);
  }
  outColor = color;
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Can not create WebGL shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`WebGL shader error: ${gl.getShaderInfoLog(shader) ?? ''}`);
  }
  return shader;
}

class WebGlRenderer implements FrameRenderer {
  readonly backend = 'webgl2' as const;
  private readonly gl: WebGL2RenderingContext;
  private readonly texture: WebGLTexture;
  private readonly canvas: HTMLCanvasElement;
  private readonly modeUniform: WebGLUniformLocation | null;
  private readonly strengthUniform: WebGLUniformLocation | null;
  private readonly texelUniform: WebGLUniformLocation | null;
  private mode = 0;
  private strength = 1;
  private effectName: string | null = null;
  private warnedEffect: string | null = null;

  constructor(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext) {
    this.canvas = canvas;
    this.gl = gl;

    const program = gl.createProgram();
    if (!program) throw new Error('Can not create WebGL program');
    gl.attachShader(program, compileShader(gl, gl.VERTEX_SHADER, GL_VERTEX));
    gl.attachShader(program, compileShader(gl, gl.FRAGMENT_SHADER, GL_FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`WebGL link error: ${gl.getProgramInfoLog(program) ?? ''}`);
    }
    gl.useProgram(program);

    // Full-screen triangle.
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const positionLoc = gl.getAttribLocation(program, 'aPosition');
    gl.enableVertexAttribArray(positionLoc);
    gl.vertexAttribPointer(positionLoc, 2, gl.FLOAT, false, 0, 0);

    const texture = gl.createTexture();
    if (!texture) throw new Error('Can not create WebGL texture');
    this.texture = texture;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.uniform1i(gl.getUniformLocation(program, 'uTexture'), 0);
    this.modeUniform = gl.getUniformLocation(program, 'uMode');
    this.strengthUniform = gl.getUniformLocation(program, 'uStrength');
    this.texelUniform = gl.getUniformLocation(program, 'uTexel');
    gl.clearColor(0, 0, 0, 1);
  }

  setFilter(filter: VideoFilterId, options: FilterOptions = {}): void {
    this.mode = filterMode(filter);
    this.strength = options.strength ?? DEFAULT_FILTER_STRENGTH[filter];
  }

  setGpuEffect(effect: GpuEffectDescriptor | null): void {
    this.effectName = effect?.name ?? null;
    if (effect && this.warnedEffect !== effect.name) {
      this.warnedEffect = effect.name;
      console.warn(
        `[YumeStream] GPU effect "${effect.name}" needs WebGPU; the WebGL2 fallback skips it ` +
          'and keeps the video size. Built-in filters still work on WebGL2.',
      );
    }
  }

  render(frame: VideoFrame): boolean {
    const gl = this.gl;
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.uniform1i(this.modeUniform, this.mode);
    gl.uniform1f(this.strengthUniform, this.strength);
    gl.uniform2f(this.texelUniform, 1 / width, 1 / height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    return true;
  }

  getStats(): RendererStats {
    return {
      outputWidth: this.canvas.width,
      outputHeight: this.canvas.height,
      effect: this.effectName,
      effectActive: false,
      gpuMs: null,
      skippedFrames: 0,
      completedFrames: 0,
    };
  }

  destroy(): void {
    // Context resources are released with the canvas.
  }
}

export async function createRenderer(canvas: HTMLCanvasElement): Promise<FrameRenderer> {
  if ('gpu' in navigator && navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        const device = await adapter.requestDevice();
        const context = canvas.getContext('webgpu');
        if (context) {
          const format = navigator.gpu.getPreferredCanvasFormat();
          return new WebGpuRenderer(canvas, context, device, format);
        }
      }
    } catch (err) {
      console.warn('[YumeStream] WebGPU init failed, falling back to WebGL2:', err);
    }
  }
  const gl = canvas.getContext('webgl2');
  if (gl) return new WebGlRenderer(canvas, gl);
  throw new Error('Neither WebGPU nor WebGL2 is available in this browser');
}
