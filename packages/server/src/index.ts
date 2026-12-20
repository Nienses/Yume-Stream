/**
 * @yume-stream/server
 *
 * Node.js server package. This is the skeleton from Step 0; the working
 * pipeline is added in the next steps.
 *
 * Planned modules:
 *   server.ts      HTTP + WebSocket server, stream registry (createYumeServer)
 *   session.ts     one WebSocket session = one viewer
 *   sources.ts     registered media sources, ffprobe metadata
 *   encoder.ts     ffmpeg worker: H.264 (libx264) + Opus (libopus), packet extraction
 *   ladder.ts      shared rendition ladder, encode cache, keyframe alignment
 *   timeline.ts    plan building: apply mute/insert/cut, epoch, attributes
 *   interrupts.ts  video-level rules and session-level instructions
 *   subtitles.ts   subtitle track serving (ASS for SubtitlesOctopus, SRT/VTT for built-in renderer)
 */

import type { StreamId } from '@yume-stream/protocol';

export const SERVER_VERSION = '0.0.0';

/** Placeholder type; the real server API arrives in Step 1. */
export interface YumeServerOptions {
  /** HTTP listen port. 0 picks a free port. */
  port?: number;
  /** Public stream this server is created for; streams are added with createStream(). */
  readonly streamIds?: StreamId[];
}
