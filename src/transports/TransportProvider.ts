import type { ProtocolTransport } from "./ProtocolTransport.js";

/** זהה במבנה ל-claude-code/transports/TransportProvider.ts. */
export interface TransportProvider {
  readonly kind: string;
  createTransport(): ProtocolTransport;
}
