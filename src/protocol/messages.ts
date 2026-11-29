// ─── agy (Antigravity CLI) protocol types ──────────────────────────────────
// hand-written מבוססי-דוגמאות אמיתיות (27 frames מ-agy-http-e2e-test.mjs live run
// + docs/research/provider-protocols/antigravity/notes.md חלק ג׳+ד׳).
// אין schema-reflection זמין ל-`exa.language_server_pb.LanguageServerService`
// (בניגוד ל-localharness) — כל שדה שמסומן string יכול בפועל להיות union סגור יותר.
// אל תוסיף שדות שלא נצפו — [k: string]: unknown הוא ה-escape hatch.

export interface StartCascadeRequest {
  source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT";
  cascadeId: string;
  requestedModel?: string;
  workspaceUris?: string[];
}

export interface StartCascadeResponse {
  cascadeId: string;
}

export interface SendUserCascadeMessageRequest {
  cascadeId: string;
  items: Array<{ text: string }>;
  cascadeConfig?: CascadeConfig;
}

// {} תמיד, נצפה אמפירית
export type SendUserCascadeMessageResponse = Record<string, never>;

export interface CancelCascadeInvocationRequest {
  cascadeId: string;
}
// response: {} על 200; {code:"unknown", message:string} על 500
// (למשל "executor is not currently running")

export interface StreamAgentStateUpdatesRequest {
  conversationId: string;
  subscriberId: string;
  initialStepsPageBounds: { startIndex: number };
  initialGeneratorMetadatasPageBounds: { startIndex: number };
  initialExecutorMetadatasPageBounds: { endIndexExclusive: number };
}

export interface CascadeConfig {
  plannerConfig?: {
    requestedModel?: { model: string };
    conversational?: { plannerMode: string; agenticMode: boolean };
    toolConfig?: Record<string, unknown>; // לא ממופה במלואו — ר' §9 שאלה 1
  };
  conversationHistoryConfig?: { enabled: boolean };
}

// ── StreamAgentStateUpdates payload (מה שמגיע דרך ה-envelope) ──
// ⚠️ כל frame גולמי מהשרת הוא {"update": <CascadeStateUpdate>} — יש WRAPPER!
// (אומת: 27/27 frames בקובץ ה-fixture). ה-unwrap הוא באחריות ה-transport
// (Commit 1) — מה שמגיע ל-"frame" event/frameToEvent הוא כבר האובייקט הפנימי
// (CascadeStateUpdate עצמו), לא ה-wrapper. אל תשכפל unwrap-logic בכמה מקומות.
export interface RawStreamFrame {
  update: CascadeStateUpdate;
}

export interface CascadeStateUpdate {
  conversationId: string;
  trajectoryId: string;
  status: "CASCADE_RUN_STATUS_IDLE" | "CASCADE_RUN_STATUS_RUNNING" | string;
  executableStatus?: string;
  executorLoopStatus?: string;
  mainTrajectoryUpdate?: {
    stepsUpdate?: {
      indices: number[];
      steps?: CortexStep[];
      totalLength: number;
      pageBounds: Record<string, number>;
    };
    generatorMetadatasUpdate?: unknown;
    executorMetadata?: unknown;
  };
  fullyIdle?: boolean;
}

export interface CortexStep {
  type:
    | "CORTEX_STEP_TYPE_USER_INPUT"
    | "CORTEX_STEP_TYPE_PLANNER_RESPONSE"
    | "CORTEX_STEP_TYPE_CHECKPOINT"
    | string;
  status:
    | "CORTEX_STEP_STATUS_PENDING"
    | "CORTEX_STEP_STATUS_GENERATING"
    | "CORTEX_STEP_STATUS_RUNNING"
    | "CORTEX_STEP_STATUS_DONE"
    | string;
  metadata: {
    createdAt: string;
    source?: string;
    executionId?: string;
    sourceTrajectoryStepInfo?: { trajectoryId: string; stepIndex?: number; cascadeId: string };
    modelUsage?: {
      model: string;
      inputTokens: string;
      outputTokens: string;
      thinkingOutputTokens?: string;
      apiProvider?: string;
    };
    [k: string]: unknown;
  };
  userInput?: { items: Array<{ text: string }>; userResponse: string };
  plannerResponse?: { modifiedResponse: string; messageId: string };
  checkpoint?: { intentOnly?: boolean };
}

export type AgyFrame =
  | { method: "StartCascade"; body: StartCascadeRequest }
  | { method: "SendUserCascadeMessage"; body: SendUserCascadeMessageRequest }
  | { method: "CancelCascadeInvocation"; body: CancelCascadeInvocationRequest };
