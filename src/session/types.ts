import type { TransportProvider } from "../transports/TransportProvider.js";
import type { ProtocolTransport } from "../transports/ProtocolTransport.js";
import type { ProviderEvent } from "../contract.js";
export type { PromptContent, PromptContentPart, PromptAck, ConsumerCapabilities } from "../contract.js";

export type EventHandler = (e: ProviderEvent) => void;

/** עקבי עם ClaudeCodeSessionOptions (transport?/transportProvider? כחלופות). */
export interface AgySessionOptions {
  /** factory ליצירת transport — לשימוש production (AgyTransportProvider). */
  transportProvider?: TransportProvider;
  /** transport ישיר — חלופה לבדיקות (AgyReplayTransport) או שימוש מתקדם. */
  transport?: ProtocolTransport;
  /** לא נצרך ישירות ע"י AgySession — נשמר לעקביות; cwd בפועל מוגדר ב-transport (AgyHttpTransportOptions.cwd). */
  cwd?: string;
  /**
   * מוזרם ל-SendUserCascadeMessage.cascadeConfig.plannerConfig.requestedModel.model
   * בכל sendPrompt(). default: "MODEL_PLACEHOLDER_M132" (עקבי עם ברירת-המחדל
   * של AgyHttpTransport, ר' Commit 1).
   */
  model?: string;
}
