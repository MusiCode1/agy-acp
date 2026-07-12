import crypto from "node:crypto";
import type { ProtocolTransport } from "../transports/ProtocolTransport.js";
import type { CascadeStateUpdate } from "../protocol/messages.js";
import type { ProviderCapabilities, ProviderEvent } from "../contract.js";
import type { AgySessionOptions, ConsumerCapabilities, EventHandler, PromptAck, PromptContent } from "./types.js";
import { frameToEvent } from "./frameToEvent.js";
import { AGY_CAPABILITIES } from "./agy-capabilities.js";

const DEFAULT_MODEL = "MODEL_PLACEHOLDER_M132";

/** ידוע/לא-פאטלי — CancelCascadeInvocation אחרי שהביצוע כבר נעצר (ר' notes.md). */
function isBenignCancelError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("executor is not currently running");
}

/**
 * AgySession — implements ProviderSession מול Antigravity CLI (agy).
 * מבנה זהה ל-ClaudeCodeSession, עם 4 state fields פרטיים נוספים
 * (cascadeId/activeTurnId/turnInProgress/deltaState — ר' brief §4 Commit 4).
 *
 * בעלות `turn.end`/`cascadeId` היא **כאן**, לא ב-frameToEvent/transport
 * (ר' brief — תוקן אחרי 3 סבבי אביגיל, אל תחזיר לגרסה הישנה).
 */
export class AgySession {
  private readonly options: AgySessionOptions;
  private readonly transport: ProtocolTransport;

  #cascadeId = "";
  #activeTurnId: string | undefined = undefined;
  #turnInProgress = false;
  #deltaState = new Map<string, string>();

  private _eventHandlers: EventHandler[] = [];
  private _frameUnsubscribe?: () => void;

  constructor(options: AgySessionOptions) {
    if (!options.transport && !options.transportProvider) {
      throw new Error("[AgySession] either transport or transportProvider is required");
    }
    this.options = options;
    this.transport = options.transport ?? options.transportProvider!.createTransport();
  }

  // ── Canonical getters (ProviderSession) ──────────────────────────────────
  get providerId(): string { return "agy"; }
  get sessionId(): string { return this.#cascadeId; }
  get capabilities(): ProviderCapabilities { return AGY_CAPABILITIES; }

  onEvent(handler: EventHandler): () => void {
    this._eventHandlers.push(handler);
    return () => {
      const idx = this._eventHandlers.indexOf(handler);
      if (idx !== -1) this._eventHandlers.splice(idx, 1);
    };
  }

  async start(
    _consumer: ConsumerCapabilities = { fs: false, terminal: false, permissions: false }
  ): Promise<void> {
    // 1. ה-session מייצר את ה-cascadeId, לא ה-transport (מיישב ממצא #5).
    this.#cascadeId = crypto.randomUUID();

    // 2. subscribe ל-frame updates *לפני* transport.start() — קריטי.
    //    AgyReplayTransport (Commit 2) מפיץ את כל ה-frames באופן eager בתוך
    //    start() עצמו, לפני שהוא resolves. אם ה-subscribe קורה אחרי (כפי
    //    שה-brief מנסח בסדר-פעולות 2→3), נפספס את כל ה-replay — אותו עיקרון
    //    בדיוק כמו "StreamAgentStateUpdates לפני SendUserCascadeMessage"
    //    ב-Commit 1: subscribe-before-start, לא אחרי. תוקן תוך כדי Commit 4
    //    (נמצא ע"י הטסט אינטגרציה עם AgyReplayTransport — ר' "סטיות מהתכנון").
    this._frameUnsubscribe = this.transport.on("frame", (update: CascadeStateUpdate) => {
      this.#handleUpdate(update);
    });

    // 3. transport.start(cascadeId) — כולל StartCascade הפנימי (ר' Commit 1).
    await this.transport.start(this.#cascadeId);

    // 4. session.ready אחרי הצלחה.
    this._emit({ type: "session.ready", sessionId: this.#cascadeId, capabilities: this.capabilities });
  }

  /**
   * frame-loop — כאן turn.end נולד (לא ב-frameToEvent). guard על #turnInProgress
   * פותר את ממצא #3: frame[0] מגיע עם fullyIdle:true *לפני* כל prompt.
   */
  #handleUpdate(update: CascadeStateUpdate): void {
    for (const event of frameToEvent(update, this.#deltaState)) {
      this._emit(event);
    }

    if (update.fullyIdle && this.#turnInProgress) {
      const turnId = this.#activeTurnId!;
      this.#turnInProgress = false;
      this.#activeTurnId = undefined;
      this._emit({ type: "turn.end", turnId, stopReason: "end_turn", isError: false });
    }
  }

  /**
   * שולח prompt. content: string או PromptContentPart[] — רק text parts
   * ממופים (images לא בסקופ, ר' brief §2 — capabilities.images=false).
   * מחזיר PromptAck **בלי לחכות** ל-turn.end (non-blocking, עקבי עם claude-code).
   */
  async sendPrompt(content: PromptContent): Promise<PromptAck> {
    const items: Array<{ text: string }> =
      typeof content === "string"
        ? [{ text: content }]
        : content.filter((p) => p.type === "text").map((p) => ({ text: p.text }));

    const turnId = crypto.randomUUID();
    this.#activeTurnId = turnId;
    this.#turnInProgress = true;

    await this.transport.send({
      method: "SendUserCascadeMessage",
      body: {
        cascadeId: this.#cascadeId,
        items,
        cascadeConfig: {
          plannerConfig: { requestedModel: { model: this.options.model ?? DEFAULT_MODEL } },
        },
      },
    });

    return { turnId, status: "running" };
  }

  /**
   * cancel — מתעלם משגיאת "executor is not currently running" (500, ידוע לא-פאטלי).
   * turnId מתקבל לעמידה בחוזה ProviderSession אך לא נצרך (agy מבטל לפי cascadeId בלבד).
   */
  async cancel(_turnId?: string): Promise<void> {
    try {
      await this.transport.send({
        method: "CancelCascadeInvocation",
        body: { cascadeId: this.#cascadeId },
      });
    } catch (err) {
      if (!isBenignCancelError(err)) throw err;
    }
  }

  async stop(): Promise<void> {
    this._frameUnsubscribe?.();
    this._frameUnsubscribe = undefined;
    await this.transport.close();
  }

  private _emit(event: ProviderEvent): void {
    for (const handler of this._eventHandlers) {
      handler(event);
    }
  }
}
