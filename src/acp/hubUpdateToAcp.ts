import type { CascadeStateUpdate } from "../protocol/messages.js";
import type { AgentContext } from "@agentclientprotocol/sdk";
import { methods, RequestError } from "@agentclientprotocol/sdk";
import type { SharedHubSessionRecord } from "./SharedHubSessionRegistry.js";
import { extractAssistantTextDeltas } from "../hub/hubTextMapping.js";

const deltaState = new WeakMap<SharedHubSessionRecord, Map<string, string>>();

export async function dispatchHubUpdate(
  ctx: AgentContext,
  session: SharedHubSessionRecord,
  update: CascadeStateUpdate,
  mode: "live" | "synthetic"
): Promise<void> {
  if (update.conversationId !== session.conversationId) {
    return;
  }

  let deltas = deltaState.get(session);
  if (!deltas) {
    deltas = new Map();
    deltaState.set(session, deltas);
  }

  const turn = session.activePrompt;
  const chunks = extractAssistantTextDeltas(update, deltas);
  if (mode === "live") {
    if (!turn || turn.cancellation || turn.settled) return;
    const steps = update.mainTrajectoryUpdate?.stepsUpdate?.steps ?? [];
    if (steps.some((step) => step.type === "CORTEX_STEP_TYPE_ERROR_MESSAGE")) {
      turn.settled = true;
      turn.abort.abort();
      session.turnInProgress = false;
      turn.reject(RequestError.internalError({ reason: "hub_provider_error" }));
      return;
    }
    if (update.fullyIdle === false || update.status === "CASCADE_RUN_STATUS_RUNNING" || chunks.length) {
      turn.liveActivitySeen = true;
    }
  }

  for (const text of chunks) {
    if (mode === "live" && (session.activePrompt !== turn || turn?.settled)) break;
    await ctx.notify(methods.client.session.update, {
      sessionId: session.acpSessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      },
    });
  }

  if (
    update.fullyIdle && turn && session.activePrompt === turn && !turn.settled &&
    !turn.cancellation && (mode === "synthetic" || turn.liveActivitySeen)
  ) {
    turn.settled = true;
    turn.abort.abort();
    session.turnInProgress = false;
    turn.resolve({ stopReason: "end_turn" });
  }
}