import assert from "node:assert/strict";
import { it } from "node:test";
import type { AgentContext } from "@agentclientprotocol/sdk";
import { dispatchHubUpdate } from "../acp/hubUpdateToAcp.js";
import { expireLiveCancelIdle, SharedHubSessionRegistry } from "../acp/SharedHubSessionRegistry.js";
import type { CascadeStateUpdate, CortexStep } from "../protocol/messages.js";

function planner(text: string): CortexStep {
  return {
    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
    status: "CORTEX_STEP_STATUS_DONE",
    metadata: { createdAt: "" },
    plannerResponse: { modifiedResponse: text, messageId: "" },
  };
}

function scenario() {
  const chunks: string[] = [];
  const outcomes: string[] = [];
  const context = {
    notify: async (_: string, params: { update: { content: { text: string } } }) => {
      chunks.push(params.update.content.text);
    },
  } as unknown as AgentContext;
  const session = new SharedHubSessionRegistry().registerNew({
    acpSessionId: "A", conversationId: "conversation", cwd: "/tmp/synthetic", mcpTag: "",
  });
  function start() {
    session.activePrompt = {
      id: "turn",
      liveStartStep: session.liveStepCount ?? 0,
      permissionRequestIds: new Set(),
      abort: new AbortController(),
      settled: false,
      resolve: (response) => outcomes.push(response.stopReason),
      reject: () => outcomes.push("error"),
    };
    session.turnInProgress = true;
  }
  async function update(
    fullyIdle: boolean,
    steps: CortexStep[] = [],
    indices: number[] = []
  ) {
    const frame: CascadeStateUpdate = {
      conversationId: "conversation",
      trajectoryId: "trajectory",
      fullyIdle,
      status: fullyIdle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      ...(steps.length ? {
        mainTrajectoryUpdate: { stepsUpdate: {
          steps, indices, totalLength: Math.max(...indices) + 1, pageBounds: {},
        } },
      } : {}),
    };
    await dispatchHubUpdate(context, session, frame, "live");
  }
  return { chunks, outcomes, session, start, update };
}

it("live idle snapshots with growing text do not terminate after the first chunk", async () => {
  const { chunks, outcomes, start, update } = scenario();
  start();
  await update(true);
  await update(true, [planner("Hel")], [1]);
  await update(true, [planner("Hello")], [1]);
  assert.deepEqual(outcomes, []);
  await update(true, [planner("Hello world")], [1]);
  await update(true);
  assert.deepEqual(outcomes, ["end_turn"]);
  assert.equal(chunks.join(""), "Hello world");
});

it("live snapshots omit historical errors and text without message ids", async () => {
  const { chunks, outcomes, session, start, update } = scenario();
  const historicalError = { ...planner(""), type: "CORTEX_STEP_TYPE_ERROR_MESSAGE" };
  await update(true, [historicalError, planner("old")], [0, 1]);
  start();
  await update(false, [historicalError, planner("old"), planner("new")], [0, 1, 3]);
  await update(true);
  assert.deepEqual(outcomes, ["end_turn"]);
  assert.deepEqual(chunks, ["new"]);
  assert.equal(session.liveStepCount, 4);
});

it("live recovery waits for an idle snapshot without replaying its text", async () => {
  const { chunks, session, update } = scenario();
  session.waitingForLiveIdle = true;
  await update(false, [planner("old")], [1]);
  assert.equal(session.waitingForLiveIdle, true);
  await update(true, [planner("old")], [1]);
  assert.equal(session.waitingForLiveIdle, false);
  assert.deepEqual(chunks, []);
});

it("live cancellation keeps the session gated until an idle update arrives", async () => {
  const { session, start, update, chunks } = scenario();
  start();
  session.activePrompt!.settled = true;
  session.waitingForLiveIdle = true;
  session.liveCancelIdleDeadline = performance.now() + 5_000;
  await update(false, [planner("cancelled turn")], [1]);
  assert.equal(session.waitingForLiveIdle, true);
  await update(true, [planner("cancelled turn")], [1]);
  assert.equal(session.waitingForLiveIdle, false);
  assert.deepEqual(chunks, []);
});

it("live cancellation accepts explicit idle before the cancel RPC finishes", async () => {
  const { session, start, update, chunks, outcomes } = scenario();
  start();
  const turn = session.activePrompt!;
  turn.cancellation = new Promise(() => {});
  session.waitingForLiveIdle = true;
  session.liveCancelIdleDeadline = performance.now() + 5_000;
  await update(false, [planner("cancelled turn")], [1]);
  assert.equal(session.waitingForLiveIdle, true);
  await update(true);
  assert.equal(session.waitingForLiveIdle, false);
  assert.deepEqual(chunks, []);
  assert.deepEqual(outcomes, []);
});

it("a cancellation without timely idle leaves the turn state unknown", async () => {
  const { session, update } = scenario();
  session.waitingForLiveIdle = true;
  session.liveCancelIdleDeadline = performance.now() - 1;
  await update(true);
  assert.equal(session.turnStateUnknown, true);
  assert.equal(session.liveCancelIdleDeadline, undefined);
});

it("a new request can expire cancellation even without another hub update", () => {
  const { session } = scenario();
  session.waitingForLiveIdle = true;
  session.liveCancelIdleDeadline = performance.now() - 1;
  expireLiveCancelIdle(session);
  assert.equal(session.turnStateUnknown, true);
  assert.equal(session.waitingForLiveIdle, false);
});
