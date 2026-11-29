import type { CascadeStateUpdate, CortexStep } from "../protocol/messages.js";
import type { AgentContext } from "@agentclientprotocol/sdk";
import { methods, RequestError } from "@agentclientprotocol/sdk";
import { expireLiveCancelIdle, type SharedHubSessionRecord } from "./SharedHubSessionRegistry.js";
import { extractAssistantTextDeltas } from "../hub/hubTextMapping.js";

const deltaState = new WeakMap<SharedHubSessionRecord, Map<string, string>>();

function liveTurnFrame(
  update: CascadeStateUpdate,
  session: SharedHubSessionRecord
): CascadeStateUpdate {
  const page = update.mainTrajectoryUpdate?.stepsUpdate;
  if (!page || !Array.isArray(page.steps)) return update;
  const pageSteps = page.steps;

  const indexFor = (offset: number) =>
    page.indices?.[offset] ?? Math.max(0, (page.totalLength ?? pageSteps.length) - pageSteps.length) + offset;
  const indexed = pageSteps.map((step, offset) => ({ step, index: indexFor(offset) }));
  const count = indexed.reduce((max, { index }) => Math.max(max, index + 1), page.totalLength || 0);
  session.liveStepCount = Math.max(session.liveStepCount ?? 0, count);

  const first = session.activePrompt?.liveStartStep;
  const steps = indexed.flatMap(({ step, index }): CortexStep[] => {
    if (first === undefined || index < first) return [];
    if (!step.plannerResponse || step.plannerResponse.messageId) return [step];
    return [{ ...step, plannerResponse: { ...step.plannerResponse, messageId: `hub-step:${index}` } }];
  });
  return {
    ...update,
    mainTrajectoryUpdate: {
      ...update.mainTrajectoryUpdate,
      stepsUpdate: { ...page, steps },
    },
  };
}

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
  const scopedUpdate = mode === "live" ? liveTurnFrame(update, session) : update;
  if (mode === "live" && (!turn || turn.settled || turn.cancellation)) {
    expireLiveCancelIdle(session);
    if (update.fullyIdle === true && update.status === "CASCADE_RUN_STATUS_IDLE") {
      session.waitingForLiveIdle = false;
      session.liveCancelIdleDeadline = undefined;
      turn?.liveCancelIdle?.abort();
    }
    return;
  }
  const chunks = extractAssistantTextDeltas(scopedUpdate, deltas);
  if (mode === "live") {
    if (!turn) return;
    const steps = scopedUpdate.mainTrajectoryUpdate?.stepsUpdate?.steps ?? [];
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
    !turn.cancellation && !turn.activeMcpPermissions &&
    (mode === "synthetic" || (turn.liveActivitySeen && chunks.length === 0))
  ) {
    turn.settled = true;
    turn.abort.abort();
    session.turnInProgress = false;
    turn.resolve({ stopReason: "end_turn" });
  }
}
