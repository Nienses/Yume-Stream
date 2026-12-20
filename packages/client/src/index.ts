/**
 * @yume-stream/client
 *
 * Browser client package. This is the skeleton from Step 0; the working
 * pipeline is added in the next steps.
 *
 * Planned modules:
 *   client.ts        YumeStream: connect, play/pause, seek, events, controls
 *   transport.ts     WebSocket transport: JSON control frames + binary media frames
 *   decoder.ts       WebCodecs VideoDecoder/AudioDecoder per track
 *   clock.ts         playback clock, audio output, buffering
 *   renderer.ts      frame scheduling, virtual canvas, physical canvas, screenshot
 *   webgpu.ts        WebGPU path: video frame + WGSL post-processing
 *   webgl.ts         WebGL fallback: video frame only, post-processing off
 *   filters.ts       built-in filters (saturation, brightness, contrast, ...)
 *   subtitles/       ASS via SubtitlesOctopus; SRT/VTT built-in renderer; cue API
 *   interrupts.ts    sends session schedules, applies epoch changes
 *   abr.ts           live bitrate/quality selection from bandwidth estimates
 */

import type { StreamId } from '@yume-stream/protocol';

export const CLIENT_VERSION = '0.0.0';

/** Placeholder type; the real client API arrives in Step 2. */
export interface YumeClientOptions {
  /** Server base URL, e.g. "ws://localhost:8080". */
  url: string;
  /** Stream to play. */
  streamId: StreamId;
  /** Canvas that receives the final image. */
  canvas: HTMLCanvasElement;
}
