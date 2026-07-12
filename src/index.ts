// ─── agy (Antigravity CLI) adapter barrel ───────────────────────────────────
export { AgySession } from "./session/AgySession.js";
export { AGY_CAPABILITIES } from "./session/agy-capabilities.js";
export type { AgySessionOptions, EventHandler } from "./session/types.js";
export { frameToEvent } from "./session/frameToEvent.js";
export type { ProtocolTransport } from "./transports/ProtocolTransport.js";
export type { TransportProvider } from "./transports/TransportProvider.js";
export type { ProtocolTransportEvents } from "./transports/TransportEvents.js";
export type {
  AgyFrame,
  CascadeStateUpdate,
  CortexStep,
  StartCascadeRequest,
  SendUserCascadeMessageRequest,
  CancelCascadeInvocationRequest,
  RawStreamFrame,
} from "./protocol/messages.js";

// ── transports ───────────────────────────────────────────────────────────────
// production: spawn(agy) + Connect-RPC over HTTPS
export { AgyHttpTransport, AgyTransportProvider } from "./transports/http/index.js";
export type { AgyHttpTransportOptions } from "./transports/http/index.js";
// testing: deterministic replay of captured frames
export {
  AgyReplayTransport,
  AgyReplayTransportProvider,
} from "./transports/replay/index.js";
export type {
  AgyReplayCaptureEntry,
  AgyReplayTransportOptions,
} from "./transports/replay/index.js";
export { encodeConnectEnvelope, decodeConnectEnvelopeChunks } from "./transports/connectEnvelope.js";
export { parseHttpsPortFromLog } from "./transports/parseLogForPort.js";

// ── canonical Provider contract types (vendored, type-only) ──────────────────
export type * from "./contract.js";
