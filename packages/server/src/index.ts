/**
 * @yume-stream/server
 *
 * Node.js control server package: HTTP + WebSocket control endpoint,
 * stream plan and interrupt engine. Media (HLS on a CDN) is fetched and
 * decoded by clients; the server never handles media bytes.
 */

export {
  YumeServer,
  createYumeServer,
  type YumeServerOptions,
  type AddSourceOptions,
  type CreateStreamOptions,
  type SourceRenditionInput,
  type SubtitleTrackOption,
  type StreamHandle,
} from './server.js';
export { StreamSession, type SessionHooks } from './session.js';
export { WsConnection, acceptWebSocket, type WsHandlers } from './ws.js';
export type {
  RegisteredSource,
  SourceRenditionMedia,
  StreamDefinition,
  StreamRuntime,
  SubtitleTrack,
} from './stream.js';
export {
  buildInterruptInfos,
  buildPlan,
  interruptStatusAt,
  validateInstruction,
  type EffectivePlan,
  type PlanInterrupt,
  type PlanInterruptSpan,
  type PlanSourceInfo,
  type SourceLookup,
  type TrackRun,
} from './plan.js';
