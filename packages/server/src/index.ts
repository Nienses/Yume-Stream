/**
 * @yume-stream/server
 *
 * Node.js server package: HTTP + WebSocket stream server, ffmpeg pipeline
 * (H.264 + Opus) and per-viewer sessions.
 */

export {
  YumeServer,
  createYumeServer,
  type YumeServerOptions,
  type AddSourceOptions,
  type CreateStreamOptions,
  type RenditionOption,
  type StreamHandle,
} from './server.js';
export { StreamSession, type SessionHooks } from './session.js';
export { encodeStream, probeVideoCodec, type EncodeOptions, type EncodedPacket } from './encoder.js';
export { probeFile, type ProbedSource } from './probe.js';
export { StreamMediaCache, type VideoSegment, type AudioSegment } from './cache.js';
export { AnnexBSplitter, buildAvcC, extractParameterSets, avcCodecString, type AccessUnit } from './avc.js';
export { OggOpusReader, opusPacketSamples, type OggOpusPacket } from './ogg.js';
export { WsConnection, acceptWebSocket, type WsHandlers } from './ws.js';
export { parseBitrate, type RegisteredSource, type RenditionSpec, type StreamDefinition, type StreamRuntime } from './stream.js';
