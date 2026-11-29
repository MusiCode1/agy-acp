import type { AgentContext } from "@agentclientprotocol/sdk";
import assert from "node:assert/strict";
import { it } from "node:test";
import { readLiveMcpApprovals, requestLiveMcpApproval } from "../acp/liveMcpApproval.js";
import type { CascadeStateUpdate, CortexStep } from "../protocol/messages.js";

const context = {
  conversationId: "conversation-a",
  trajectoryId: "trajectory-a",
  firstStepIndex: 10,
  servers: new Map([["provider_a_current", "client-a"]]),
};
const args = { tag: "A", filter: { enabled: true, labels: ["a", "b"] }, limit: 2 };

function snapshot(options: {
  target?: string;
  index?: number;
  otherArgs?: unknown;
  sourceCascade?: string;
  action?: string;
} = {}): CascadeStateUpdate {
  const index = options.index ?? 10;
  const step: CortexStep & { requestedInteraction: unknown; generic: unknown } = {
    type: "CORTEX_STEP_TYPE_GENERIC",
    status: "CORTEX_STEP_STATUS_PENDING",
    metadata: {
      createdAt: "",
      sourceTrajectoryStepInfo: {
        cascadeId: options.sourceCascade ?? "conversation-a",
        trajectoryId: "trajectory-a",
        stepIndex: index,
      },
      toolCall: { argumentsJson: JSON.stringify(args) },
    },
    requestedInteraction: { permission: { resource: {
      action: options.action ?? "mcp",
      target: options.target ?? "provider_a_current/shared_tool",
    } } },
    generic: { args: options.otherArgs ?? { limit: 2, filter: args.filter, tag: "A" } },
  };
  return {
    conversationId: context.conversationId,
    trajectoryId: context.trajectoryId,
    status: "CASCADE_RUN_STATUS_RUNNING",
    mainTrajectoryUpdate: {
      stepsUpdate: { indices: [index], totalLength: 11, pageBounds: {}, steps: [step] },
    },
  };
}

it("maps an approval to the explicit step, server and complete semantic argument object", () => {
  assert.deepEqual(readLiveMcpApprovals(snapshot(), context), [{
    conversationId: "conversation-a", trajectoryId: "trajectory-a", stepIndex: 10,
    providerServerName: "provider_a_current", clientServerName: "client-a",
    toolName: "shared_tool", args,
  }]);
});

it("drops previous or foreign steps, previous server names and inconsistent arguments", () => {
  for (const update of [
    snapshot({ index: 9 }),
    snapshot({ sourceCascade: "conversation-b" }),
    snapshot({ target: "provider_a_previous/shared_tool" }),
    snapshot({ target: "provider_b_current/shared_tool" }),
    snapshot({ otherArgs: { ...args, filter: { ...args.filter, labels: ["b", "a"] } } }),
    snapshot({ action: "command" }),
  ]) {
    assert.deepEqual(readLiveMcpApprovals(update, context), []);
  }

  const noIndex = snapshot();
  noIndex.mainTrajectoryUpdate!.stepsUpdate!.indices = [];
  assert.deepEqual(readLiveMcpApprovals(noIndex, context), []);
});

it("issues one approval before acknowledging it to the hub and revokes it on RPC failure", async () => {
  const approval = readLiveMcpApprovals(snapshot(), context)[0]!;
  const events: string[] = [];
  const clientContext = {
    request: async () => {
      events.push("requested");
      return { outcome: { outcome: "selected", optionId: "allow-once" } };
    },
  } as unknown as AgentContext;
  await assert.rejects(requestLiveMcpApproval(clientContext, approval, {
    sessionId: "A",
    requestId: "request-10",
    signal: new AbortController().signal,
    isActive: () => true,
    issueApproval: () => {
      events.push("issued");
      return () => { events.push("revoked"); };
    },
    respondToHub: async (allow) => {
      assert.equal(allow, true);
      events.push("rpc");
      throw new Error("synthetic raw provider detail");
    },
  }), { message: "hub rejected MCP permission response" });
  assert.deepEqual(events, ["requested", "issued", "rpc", "revoked"]);
});

it("a client reply after the turn ends cannot grant or forward approval", async () => {
  const approval = readLiveMcpApprovals(snapshot(), context)[0]!;
  const abort = new AbortController();
  const clientContext = {
    request: async () => {
      abort.abort();
      return { outcome: { outcome: "selected", optionId: "allow-once" } };
    },
  } as unknown as AgentContext;
  await requestLiveMcpApproval(clientContext, approval, {
    sessionId: "A",
    requestId: "request-10",
    signal: abort.signal,
    isActive: () => true,
    issueApproval: () => { throw new Error("approval after abort"); },
    respondToHub: async () => { throw new Error("hub RPC after abort"); },
  });
});
