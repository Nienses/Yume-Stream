/**
 * Video frame renderers.
 * WebGPU is used when available; otherwise WebGL2 is the fallback.
 * Post-processing filters run in the fragment shader of both backends,
 * before the compositor copies the subtitle layer on top.
 */

import { filterMode, type VideoFilterId } from './filters.js';

export type RenderBackend = 'webgpu' | 'webgl2';

export interface FrameRenderer {
  readonly backend: RenderBackend;
  render(frame: VideoFrame): void;
  /** Set the post-processing filter used for the following renders. */
  setFilter(filter: VideoFilterId): void;
  destroy(): void;
}

const WGSL_SHADER = /* wgsl */ `
struct VertexOut {
  @builtin(position) position: vec4f,
  @location(0) uv: vec2f,
}

struct FilterParams {
  mode: u32,
  pad0: u32,
  pad1: u32,
  pad2: u32,
}

@group(0) @binding(0) var frameTexture: texture_external;
@group(0) @binding(1) var frameSampler: sampler;
@group(0) @binding(2) var<uniform> filterParams: FilterParams;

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
      // same at every rendition.
      let dims = vec2f(textureDimensions(frameTexture));
      let step = vec2f(max(1.0, dims.y / 180.0)) / dims;
      var sum = vec4f(0.0);
      for (var y = -1; y <= 1; y++) {
        for (var x = -1; x <= 1; x++) {
          let uv = input.uv + vec2f(f32(x), f32(y)) * step;
          sum += textureSampleBaseClampToEdge(frameTexture, frameSampler, uv);
        }
      }
      return sum / 9.0;
    }
    default: {
      return color;
    }
  }
}
`;

class WebGpuRenderer implements FrameRenderer {
  readonly backend = 'webgpu' as const;
  private readonly context: GPUCanvasContext;
  private readonly device: GPUDevice;
  private readonly pipeline: GPURenderPipeline;
  private readonly sampler: GPUSampler;
  private readonly filterBuffer: GPUBuffer;

  constructor(
    canvas: HTMLCanvasElement,
    context: GPUCanvasContext,
    device: GPUDevice,
    format: GPUTextureFormat,
  ) {
    this.context = context;
    this.device = device;
    this.device.lost.then((info) => console.warn('[YumeStream] WebGPU device lost:', info.message));

    const module = device.createShaderModule({ code: WGSL_SHADER });
    this.pipeline = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.filterBuffer = device.createBuffer({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.setFilter('none');
    this.context.configure({ device, format, alphaMode: 'opaque' });
    void canvas;
  }

  setFilter(filter: VideoFilterId): void {
    const data = new Uint32Array([filterMode(filter), 0, 0, 0]);
    this.device.queue.writeBuffer(this.filterBuffer, 0, data);
  }

  render(frame: VideoFrame): void {
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    const canvas = this.context.canvas as HTMLCanvasElement;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    const external = this.device.importExternalTexture({ source: frame });
    const bindGroup = this.device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: external },
        { binding: 1, resource: this.sampler },
        { binding: 2, resource: { buffer: this.filterBuffer } },
      ],
    });

    const encoder = this.device.createCommandEncoder();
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
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, bindGroup);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  destroy(): void {
    this.filterBuffer.destroy();
    this.device.destroy();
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
    float radius = max(1.0, (1.0 / uTexel.y) / 180.0);
    vec2 step = radius * uTexel;
    vec4 sum = vec4(0.0);
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        sum += texture(uTexture, vUv + vec2(float(x), float(y)) * step);
      }
    }
    color = sum / 9.0;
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
  private readonly texelUniform: WebGLUniformLocation | null;
  private mode = 0;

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
    this.texelUniform = gl.getUniformLocation(program, 'uTexel');
    gl.clearColor(0, 0, 0, 1);
  }

  setFilter(filter: VideoFilterId): void {
    this.mode = filterMode(filter);
  }

  render(frame: VideoFrame): void {
    const gl = this.gl;
    const width = frame.displayWidth;
    const height = frame.displayHeight;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.uniform1i(this.modeUniform, this.mode);
    gl.uniform2f(this.texelUniform, 1 / width, 1 / height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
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
