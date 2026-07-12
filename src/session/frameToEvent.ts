import type { CascadeStateUpdate, CortexStep } from "../protocol/messages.js";
import type { ProviderEvent, Usage } from "../contract.js";

/**
 * §2.5-style alignment: modelUsage (snake→camel כבר, אבל string) → Usage קנוני
 * (inputTokens/outputTokens כ-number). שאר השדות (model, thinkingOutputTokens,
 * apiProvider, responseHeader, responseId...) עוברים as-is ב-[k:string]:unknown.
 */
function toCanonicalUsage(modelUsage: NonNullable<CortexStep["metadata"]["modelUsage"]>): Usage {
  const { inputTokens, outputTokens, ...rest } = modelUsage;
  return {
    ...(inputTokens !== undefined ? { inputTokens: Number(inputTokens) } : {}),
    ...(outputTokens !== undefined ? { outputTokens: Number(outputTokens) } : {}),
    ...rest,
  };
}

/**
 * PURE. ממפה step בודד מסוג PLANNER_RESPONSE ל-message.delta, עם diff-logic
 * בטוח מול deltaState (Map מ-messageId→last-seen-text, מוזרק מ-AgySession,
 * חי לאורך כל ה-session — לא רק קריאה בודדת).
 * modifiedResponse נצפה כ-accumulated-or-delta לא-ודאי (§9 שאלה 2) — הפתרון:
 * אם newText.startsWith(lastText) → emit רק את הסיומת החדשה (accumulated-case).
 * אחרת (טקסט לא-מתרחב, reset) → emit את כל newText + log warn.
 * אם newText === lastText (אין שינוי) → לא פולט message.delta ריק.
 */
function mapPlannerResponseText(
  step: CortexStep,
  deltaState: Map<string, string>
): ProviderEvent[] {
  const modifiedResponse = step.plannerResponse?.modifiedResponse;
  if (modifiedResponse === undefined) return [];

  const messageId = step.plannerResponse?.messageId ?? "";
  const lastText = deltaState.get(messageId) ?? "";
  deltaState.set(messageId, modifiedResponse);

  if (modifiedResponse === lastText) {
    return []; // אין שינוי — לא פולטים delta ריק
  }

  if (modifiedResponse.startsWith(lastText)) {
    // accumulated-case: הטקסט גדל — רק הסיומת החדשה
    return [{ type: "message.delta", role: "assistant", text: modifiedResponse.slice(lastText.length) }];
  }

  // reset / לא-מתרחב — טקסט לא ניתן ל-diff בבטחה, פולטים הכל + אזהרה
  return [
    { type: "message.delta", role: "assistant", text: modifiedResponse },
    {
      type: "log",
      level: "warn",
      message: `[agy frameToEvent] modifiedResponse reset for messageId="${messageId}" (not startsWith previous text)`,
    },
  ];
}

/**
 * PURE. ממפה update.mainTrajectoryUpdate.stepsUpdate.steps[] לאירועים קנוניים.
 * מחזיר מערך (אולי ריק) — update בודד יכול לשאת גם message.delta וגם usage
 * (frame DONE, ר' ממצא אביגיל #6, brief §4 Commit 3).
 * ⚠️ לא נוגע ב-fullyIdle/turn.end בכלל — זו אחריות AgySession (ר' Commit 4):
 * turn.end דורש turnId שה-mapper הטהור הזה לא מחזיק.
 */
export function frameToEvent(update: CascadeStateUpdate, deltaState: Map<string, string>): ProviderEvent[] {
  const steps = update.mainTrajectoryUpdate?.stepsUpdate?.steps;

  // fallback: אין mainTrajectoryUpdate בכלל, או אין steps (generatorMetadatasUpdate/
  // executorMetadata לבד) → raw יחיד של ה-update כולו.
  if (!update.mainTrajectoryUpdate || !steps || steps.length === 0) {
    return [{ type: "raw", provider: "agy", frame: update }];
  }

  const events: ProviderEvent[] = [];

  for (const step of steps) {
    if (step.type === "CORTEX_STEP_TYPE_USER_INPUT") {
      // echo של מה ששלחנו — לא פולטים כלום
      continue;
    }

    if (step.type === "CORTEX_STEP_TYPE_PLANNER_RESPONSE") {
      events.push(...mapPlannerResponseText(step, deltaState));

      // בנוסף (לא else-if) — DONE עם modelUsage → usage event
      if (step.status === "CORTEX_STEP_STATUS_DONE" && step.metadata.modelUsage) {
        events.push({ type: "usage", usage: toCanonicalUsage(step.metadata.modelUsage) });
      }
      continue;
    }

    // CORTEX_STEP_TYPE_CHECKPOINT + כל type אחר לא-ממופה → raw escape hatch (per-step)
    events.push({ type: "raw", provider: "agy", frame: step });
  }

  return events;
}
