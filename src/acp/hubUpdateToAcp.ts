import type { CascadeStateUpdate } from "../protocol/messages.js";
import type { AgentContext } from "@agentclientprotocol/sdk";
import { methods } from "@agentclientprotocol/sdk";
import type { SharedHubSessionRecord } from "./SharedHubSessionRegistry.js";
import { frameToEvent } from "../session/frameToEvent.js";

const deltaState = new WeakMap<SharedHubSessionRecord, Map<string, string>>();

export async function dispatchHubUpdate(
  ctx: AgentContext,
  session: SharedHubSessionRecord,
  update: CascadeStateUpdate
): Promise<void> {
  if (update.conversationId !== session.conversationId) {
    return;
  }

  let deltas = deltaState.get(session);
  if (!deltas) {
    deltas = new Map();
    deltaState.set(session, deltas);
  }

  for (const ev of frameToEvent(update, deltas)) {
    if (ev.type === "message.delta" && ev.role === "assistant" && ev.text) {
      await ctx.notify(methods.client.session.update, {
        sessionId: session.acpSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: ev.text },
        },
      });
    }
  }

  if (update.fullyIdle && session.activePrompt && !session.activePrompt.settled) {
    session.activePrompt.settled = true;
    session.activePrompt.abort.abort();
    session.turnInProgress = false;
    session.activePrompt.resolve({ stopReason: "end_turn" });
  }
}