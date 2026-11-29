import type { CascadeStateUpdate, CortexStep } from "../protocol/messages.js";
import { frameToEvent } from "../session/frameToEvent.js";

/**
 * Maps observed hub trajectory updates to assistant text chunks (live / measured wire).
 * Synthetic fixture text is produced inside the fixture server, not here.
 */
export function extractAssistantTextDeltas(
  update: CascadeStateUpdate,
  deltaState: Map<string, string>
): string[] {
  const stepsUpdate = update.mainTrajectoryUpdate?.stepsUpdate;
  const normalizeStep = (step: CortexStep): CortexStep => {
    if (step.type !== "CORTEX_STEP_TYPE_PLANNER_RESPONSE") return step;
    const response = step.plannerResponse as
      (NonNullable<CortexStep["plannerResponse"]> & { response?: string }) | undefined;
    const safeStep = step.metadata ? step : { ...step, metadata: { createdAt: "" } };
    if (!response || response.modifiedResponse !== undefined || typeof response.response !== "string") return safeStep;
    return { ...safeStep, plannerResponse: { ...response, modifiedResponse: response.response } };
  };
  const frame = Array.isArray(stepsUpdate?.steps)
    ? { ...update, mainTrajectoryUpdate: { ...update.mainTrajectoryUpdate,
        stepsUpdate: { ...stepsUpdate, steps: stepsUpdate.steps.map(normalizeStep) } } }
    : update;
  const out: string[] = [];
  for (const ev of frameToEvent(frame, deltaState)) {
    if (ev.type === "message.delta" && ev.role === "assistant" && ev.text) {
      out.push(ev.text);
    }
  }
  return out;
}
