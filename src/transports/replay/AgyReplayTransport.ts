import { readFile } from "node:fs/promises";
import type { AgyFrame, CascadeStateUpdate, RawStreamFrame } from "../../protocol/messages.js";
import type { ProtocolTransport } from "../ProtocolTransport.js";
import type { ProtocolTransportEvents } from "../TransportEvents.js";

export interface AgyReplayCaptureEntry {
  flag: number;
  /** מחרוזת JSON — עטופה ב-.update (כמו כל frame גולמי, ר' RawStreamFrame). */
  txt: string;
}

export interface AgyReplayTransportOptions {
  filePath: string;
  delayMs?: number;
}

type EventHandlers = {
  [K in keyof ProtocolTransportEvents]: Array<ProtocolTransportEvents[K]>;
};

/**
 * AgyReplayTransport — קורא קובץ fixture (Array<{flag,txt}>, ר' brief §4 Commit 2)
 * ומפיץ frames דרך events, בלי agy אמיתי. זהה במבנה ל-claude-code ReplayTransport,
 * מותאם לפורמט agy: כל entry.txt הוא JSON string עטוף ב-.update — יש unwrap כאן
 * (בדיוק כמו AgyHttpTransport, כדי ש-consumers יקבלו את אותו shape משני ה-transports).
 * send() רק אוסף ל-sentFrames — לא שולח ליעד אמיתי.
 */
export class AgyReplayTransport implements ProtocolTransport {
  readonly kind = "replay" as const;
  readonly sentFrames: AgyFrame[] = [];

  private readonly options: AgyReplayTransportOptions;
  private readonly handlers: EventHandlers = { frame: [], raw: [], error: [], close: [] };

  constructor(options: AgyReplayTransportOptions) {
    this.options = options;
  }

  /** cascadeId לא נדרש בפועל ל-replay — רק לעמידה בחוזה ProtocolTransport. */
  async start(_cascadeId: string): Promise<void> {
    const content = await readFile(this.options.filePath, "utf-8");
    const entries = JSON.parse(content) as AgyReplayCaptureEntry[];

    for (const entry of entries) {
      let parsed: RawStreamFrame;
      try {
        parsed = JSON.parse(entry.txt) as RawStreamFrame;
      } catch (err) {
        this._emitError(
          new Error(
            `[AgyReplayTransport] failed to parse fixture entry: ${err instanceof Error ? err.message : String(err)}`
          )
        );
        continue;
      }

      if (!parsed.update) {
        this._emitError(new Error("[AgyReplayTransport] fixture entry missing .update wrapper"));
        continue;
      }

      this._emitFrame(parsed.update, entry.txt);

      if (this.options.delayMs && this.options.delayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, this.options.delayMs));
      }
    }
  }

  async send(frame: AgyFrame): Promise<void> {
    this.sentFrames.push(frame);
  }

  async close(): Promise<void> {
    for (const h of this.handlers.close) h();
  }

  on<EventName extends keyof ProtocolTransportEvents>(
    eventName: EventName,
    handler: ProtocolTransportEvents[EventName]
  ): () => void {
    const arr = this.handlers[eventName] as Array<ProtocolTransportEvents[EventName]>;
    arr.push(handler);
    return () => {
      const idx = arr.indexOf(handler);
      if (idx !== -1) arr.splice(idx, 1);
    };
  }

  private _emitFrame(update: CascadeStateUpdate, raw: string): void {
    for (const h of this.handlers.frame) h(update, raw);
    for (const h of this.handlers.raw) h({ direction: "inbound", raw, timestamp: new Date() });
  }

  private _emitError(err: Error): void {
    for (const h of this.handlers.error) h(err);
  }
}
