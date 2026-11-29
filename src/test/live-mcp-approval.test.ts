import type { AgentContext } from "@agentclientprotocol/sdk";
import assert from "node:assert/strict";
import { it } from "node:test";
import {
  readLiveMcpApprovals,
  requestLiveMcpApproval,
  snapshotMatchesLiveMcpApproval,
} from "../acp/liveMcpApproval.js";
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
  argumentsJson?: string;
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
      toolCall: { argumentsJson: options.argumentsJson ?? JSON.stringify(args) },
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

it("normalizes the measured dynamic approval envelope without exposing the provider alias", () => {
  const names = { ServerName: "provider_a_current", ToolName: "shared_tool" };
  const argumentsJson = JSON.stringify({ ...names, Arguments: args });
  const echoed = { ...names, Arguments: JSON.stringify(args) };
  assert.deepEqual(readLiveMcpApprovals(snapshot({ argumentsJson, otherArgs: echoed }), context)[0]?.args, args);
  for (const otherArgs of [
    { ...echoed, ServerName: "provider_b_current" },
    { ...echoed, ToolName: "other_tool" },
    { ...echoed, Arguments: '{"tag":"wrong"}' },
  ]) {
    assert.deepEqual(readLiveMcpApprovals(snapshot({ argumentsJson, otherArgs }), context), []);
  }
});

it("rejects ambiguous duplicate keys, including escaped and nested keys", () => {
  assert.deepEqual(readLiveMcpApprovals(snapshot({
    argumentsJson: String.raw`{"data":[{"n":7,"\u006e":8}]}`,
    otherArgs: { data: [{ n: 8 }] },
  }), context), []);
  const names = { ServerName: "provider_a_current", ToolName: "shared_tool" };
  assert.deepEqual(readLiveMcpApprovals(snapshot({
    argumentsJson: JSON.stringify({ ...names, Arguments: { n: 8 } }),
    otherArgs: { ...names, Arguments: '{"n":7,"n":8}' },
  }), context), []);
});

it("verifies the approval target at its precise index in the provider snapshot", () => {
  const frame = snapshot();
  const approval = readLiveMcpApprovals(frame, context)[0]!;
  const steps = [ ...Array(10).fill(null), frame.mainTrajectoryUpdate!.stepsUpdate!.steps![0] ];
  const trajectory = { cascadeId: context.conversationId, trajectoryId: context.trajectoryId, steps };
  assert.equal(snapshotMatchesLiveMcpApproval({ trajectory }, approval), true);
  assert.equal(snapshotMatchesLiveMcpApproval({ trajectory: { ...trajectory, steps: steps.slice(1) } }, approval), false);
  assert.equal(snapshotMatchesLiveMcpApproval({ trajectory }, { ...approval, toolName: "other_tool" }), false);
  assert.equal(snapshotMatchesLiveMcpApproval({ trajectory }, { ...approval, trajectoryId: "old" }), false);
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
