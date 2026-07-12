import type { CascadeStateUpdate } from "../protocol/messages.js";

/** זהה במבנה ל-claude-code/transports/TransportEvents.ts. */
export interface ProtocolTransportEvents {
  /** update כבר unwrapped (ר' RawStreamFrame ב-protocol/messages.ts) — לא ה-wrapper הגולמי. */
  frame: (update: CascadeStateUpdate, raw: string) => void;
  raw: (record: { direction: "inbound" | "outbound"; raw: string; timestamp: Date }) => void;
  error: (error: Error) => void;
  close: (code?: number, reason?: string) => void;
}
