import assert from "node:assert/strict";
import { it } from "node:test";
import { client, methods, RequestError, type AgentContext } from "@agentclientprotocol/sdk";
import { createSharedHubAgentApp } from "../acp/createSharedHubAgentApp.js";
import type { HubBackend, HubUpdateHandler } from "../hub/types.js";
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
    indices: number[] = [],
    stepsUpdate?: NonNullable<CascadeStateUpdate["mainTrajectoryUpdate"]>["stepsUpdate"]
  ) {
    const frame: CascadeStateUpdate = {
      conversationId: "conversation",
      trajectoryId: "trajectory",
      fullyIdle,
      status: fullyIdle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
      ...(stepsUpdate ? { mainTrajectoryUpdate: { stepsUpdate } } : steps.length ? {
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

it("live metadata-only step updates do not reject or truncate a prompt", async () => {
  const { chunks, outcomes, start, update } = scenario();
  start();
  await update(true, [], [], { indices: [], totalLength: 0, pageBounds: {} });
  assert.deepEqual(outcomes, []);
  await update(false, [planner("result")], [1]);
  await update(true, [], [], { indices: [], totalLength: 2, pageBounds: {} });
  assert.deepEqual(chunks, ["result"]);
  assert.deepEqual(outcomes, ["end_turn"]);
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

function signal() {
  let resolve!: () => void;
  const received = new Promise<void>((done) => { resolve = done; });
  return { received, resolve };
}

it("uses an idle trajectory snapshot to recover when reconnect has no idle stream delta", async () => {
  const sent = signal();
  const calls: string[] = [];
  let emit: HubUpdateHandler;
  let disconnect: () => void;
  let subscriptions = 0;
  let status = "CASCADE_RUN_STATUS_RUNNING";
  let cascadeId = "conversation-a";
  const hub: HubBackend = {
    mode: "live",
    connect: async () => {},
    reconnect: async () => {},
    close: async () => {},
    forceDisconnect: async () => disconnect(),
    onUpdate: (handler) => { emit = handler; return () => {}; },
    onDisconnect: (handler) => { disconnect = handler; return () => {}; },
    startCascade: async () => ({ conversationId: "conversation-a", proposedCascadeId: "proposed" }),
    createProject: async () => ({}),
    readProject: async () => ({}),
    updateProject: async () => ({}),
    deleteProject: async () => ({}),
    subscribeUpdates: async (input) => ({ ...input, streamId: String(++subscriptions) }),
    cancelStream: async () => {},
    resolveSyntheticPermission: async () => {},
    cancelCascadeTurn: async () => {},
    getCascadeTrajectory: async () => ({ status, trajectory: { cascadeId, steps: [planner("old")] } }),
    sendUserMessage: async ({ conversationId, text }) => {
      calls.push(text);
      sent.resolve();
      if (text === "interrupted") return;
      for (const fullyIdle of [false, true]) {
        emit(conversationId, {
          conversationId,
          trajectoryId: "trajectory",
          status: fullyIdle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING",
          fullyIdle,
        }, { streamId: String(subscriptions) });
      }
    },
  };
  const { app, teardown } = createSharedHubAgentApp(hub, { liveWorkspaceGuard: async (cwd) => cwd });
  try {
    await client({ name: "live-reconnect-snapshot" }).connectWith(app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 });
      const { sessionId } = await ctx.request(methods.agent.session.new, { cwd: "/synthetic", mcpServers: [] });
      const prompt = (text: string) => ctx.request(methods.agent.session.prompt, {
        sessionId, prompt: [{ type: "text", text }],
      });
      const interrupted = assert.rejects(prompt("interrupted"), { data: { reason: "hub_disconnected",
        detail: "hub websocket closed while turn state unknown" } });
      await sent.received;
      await hub.forceDisconnect();
      await interrupted;
      const blocked = { data: { reason: "hub_turn_state_unknown" } };
      await assert.rejects(prompt("still busy"), blocked);
      status = "CASCADE_RUN_STATUS_IDLE";
      cascadeId = "conversation-b";
      await assert.rejects(prompt("wrong snapshot"), blocked);
      cascadeId = "conversation-a";
      assert.equal((await prompt("fresh turn")).stopReason, "end_turn");
      assert.deepEqual(calls, ["interrupted", "fresh turn"]);
      assert.equal(subscriptions, 2);
    });
  } finally {
    await teardown();
  }
});

for (const order of ["ack-first", "idle-first", "timeout"] as const) {
  it(`live ACP cancellation completion: ${order}`, { timeout: 8000 }, async () => {
    const promptSent = signal();
    const cancelSent = signal();
    const ack = signal();
    let emit: HubUpdateHandler;
    let sessionsCreated = 0;
    let followupSent = false;
    const idle = (id: string) => emit(id, {
      conversationId: id, trajectoryId: id,
      status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: true,
    }, { streamId: id });

    const hub: HubBackend = {
      mode: "live",
      connect: async () => {},
      reconnect: async () => {},
      close: async () => {},
      forceDisconnect: async () => {},
      onUpdate: (handler) => { emit = handler; return () => {}; },
      onDisconnect: () => () => {},
      startCascade: async () => ({
        conversationId: "conversation-" + ++sessionsCreated,
        proposedCascadeId: "proposed-" + sessionsCreated,
      }),
      createProject: async () => ({}),
      readProject: async () => ({}),
      updateProject: async () => ({}),
      deleteProject: async () => ({}),
      subscribeUpdates: async (input) => ({ ...input, streamId: input.conversationId }),
      cancelStream: async () => {},
      resolveSyntheticPermission: async () => {},
      cancelCascadeTurn: async () => { cancelSent.resolve(); await ack.received; },
      sendUserMessage: async ({ conversationId, text }) => {
        if (text === "to be cancelled") {
          promptSent.resolve();
          return;
        }
        if (conversationId === "conversation-1") followupSent = true;
        emit(conversationId, {
          conversationId, trajectoryId: conversationId,
          status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false,
        }, { streamId: conversationId });
        idle(conversationId);
      },
    };
    const { app, teardown } = createSharedHubAgentApp(hub, {
      liveWorkspaceGuard: async (cwd) => cwd,
    });
    try {
      await client({ name: "live-cancel-test" }).connectWith(app, async (ctx) => {
        await ctx.request(methods.agent.initialize, { protocolVersion: 1 });
        const a = await ctx.request(methods.agent.session.new, { cwd: "/synthetic/a", mcpServers: [] });
        const b = await ctx.request(methods.agent.session.new, { cwd: "/synthetic/b", mcpServers: [] });
        const prompt = (sessionId: string, text: string) => ctx.request(methods.agent.session.prompt, {
          sessionId, prompt: [{ type: "text", text }],
        });

        const cancelled = prompt(a.sessionId, "to be cancelled").then(
          (response) => ({ response }),
          (error: unknown) => ({ error })
        );
        await promptSent.received;
        await ctx.notify(methods.agent.session.cancel, { sessionId: a.sessionId });
        await cancelSent.received;
        if (order === "idle-first") idle("conversation-1");
        else ack.resolve();

        assert.equal((await prompt(b.sessionId, "B continues")).stopReason, "end_turn");
        await assert.rejects(prompt(a.sessionId, "too soon"), (error: unknown) => {
          assert.ok(error instanceof RequestError);
          assert.deepEqual(error.data, { reason: "prompt_in_progress", sessionId: a.sessionId });
          return true;
        });
        assert.equal(followupSent, false);

        if (order === "timeout") {
          const result = await cancelled;
          assert.ok("error" in result && result.error instanceof RequestError);
          assert.deepEqual(result.error.data, { reason: "hub_cancel_idle_timeout", turnState: "unknown" });
          idle("conversation-1");
          await assert.rejects(prompt(a.sessionId, "idle too late"), (error: unknown) => {
            assert.ok(error instanceof RequestError);
            assert.deepEqual(error.data, { reason: "hub_turn_state_unknown" });
            return true;
          });
          assert.equal(followupSent, false);
        } else {
          if (order === "idle-first") ack.resolve();
          else idle("conversation-1");
          const result = await cancelled;
          assert.ok("response" in result);
          assert.equal(result.response.stopReason, "cancelled");
          assert.equal((await prompt(a.sessionId, "safe next turn")).stopReason, "end_turn");
          assert.equal(followupSent, true);
        }
      });
    } finally {
      ack.resolve();
      await teardown();
    }
  });
}
