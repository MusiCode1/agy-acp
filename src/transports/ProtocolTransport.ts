import type { AgyFrame } from "../protocol/messages.js";
import type { ProtocolTransportEvents } from "./TransportEvents.js";

/**
 * כמעט זהה ל-claude-code/transports/ProtocolTransport.ts (AgyFrame במקום
 * ClaudeCodeFrame), בשינוי אחד מכוון: `start(cascadeId: string)` (לא
 * `start()`) — ל-agy אין "session/new" נפרד; StartCascade (עם cascadeId
 * מה-caller) הוא חלק אינטגרלי מהקמת ה-transport (ר' brief §4 Commit 1).
 */
export interface ProtocolTransport {
  readonly kind: string;
  /** cascadeId מגיע מבחוץ (session מייצר אותו) — הטרנספורט לא ממציא state עצמאי. */
  start(cascadeId: string): Promise<void>;
  send(frame: AgyFrame): Promise<void>;
  close(): Promise<void>;
  on<EventName extends keyof ProtocolTransportEvents>(
    eventName: EventName,
    handler: ProtocolTransportEvents[EventName]
  ): () => void;
}
