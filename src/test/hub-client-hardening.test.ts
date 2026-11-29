import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import crypto from "node:crypto";
import { WebSocketServer } from "ws";
import { assertHubModeAllowed, parseSharedHubArgv } from "../acp/config.js";
import { SharedHubWebSocketClient } from "../hub/SharedHubWebSocketClient.js";
import { SyntheticHubFixtureServer } from "../hub/fixture/SyntheticHubFixtureServer.js";
import { WebSocketHubBackend } from "../hub/WebSocketHubBackend.js";
import { HUB_SERVICE } from "../hub/wire.js";
import type { CascadeStateUpdate } from "../protocol/messages.js";

describe("hub client hardening", () => {
  let fixture: SyntheticHubFixtureServer;
  let hubUrl: string;

  before(async () => {
    fixture = new SyntheticHubFixtureServer();
    const info = await fixture.listen(0);
    hubUrl = info.url;
  });

  after(async () => {
    await fixture.close();
  });

  it("rejects general live mode even with experimental flag", () => {
    const cfg = parseSharedHubArgv(["--experimental-shared-hub", "--hub-port=54321"]);
    assert.equal(cfg.hubMode, "live");
    assert.equal(cfg.liveTextProbe, false);
    assert.throws(
      () => assertHubModeAllowed(cfg),
      /blocked until independent runtime verification/
    );
  });

  it("rejects programmatic live mode without text-probe flag and non-loopback destinations", () => {
    assert.throws(
      () => new SharedHubWebSocketClient({ url: hubUrl, mode: "live" }),
      /live shared hub is blocked/
    );
    assert.throws(
      () => new SharedHubWebSocketClient({
        url: "ws://example.com:8080/connect-websocket",
        mode: "synthetic",
      }),
      /requires a loopback WebSocket fixture/
    );
  });

  it("rejects a peer that only echoes the WebSocket subprotocol", async () => {
    const ws = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => ws.once("listening", resolve));
    try {
      const address = ws.address();
      assert.ok(address && typeof address !== "string");
      const peer = new SharedHubWebSocketClient({
        url: `ws://127.0.0.1:${address.port}/connect-websocket`,
        mode: "synthetic",
      });
      await assert.rejects(() => peer.connect(), /did not identify as an agy-acp fixture/);
    } finally {
      await new Promise<void>((resolve) => ws.close(() => resolve()));
    }
  });

  it("drops a frame before registration and routes the first registered frame", async () => {
    const early = new SyntheticHubFixtureServer();
    early.enableEarlyUpdates();
    const info = await early.listen();
    const peer = new SharedHubWebSocketClient({ url: info.url, mode: "synthetic" });
    const seen: string[] = [];
    let firstData!: () => void;
    const received = new Promise<void>((resolve) => { firstData = resolve; });
    peer.onUpdate((_id, update) => {
      const text = update.mainTrajectoryUpdate?.stepsUpdate?.steps?.[0]?.plannerResponse?.modifiedResponse;
      if (text) seen.push(text);
      firstData();
    });
    try {
      await peer.connect();
      const conversation = await peer.startCascade({ workspaceUris: ["/tmp/early"] });
      await peer.subscribeUpdates({ ...conversation, subscriberId: crypto.randomUUID() });
      const timeout = AbortSignal.timeout(1000);
      await Promise.race([
        received,
        new Promise<never>((_, reject) => {
          timeout.addEventListener("abort", () => reject(new Error("missing registered update")), { once: true });
        }),
      ]);
      assert.deepEqual(seen, ["synthetic:default:registered stream"]);
    } finally {
      await peer.close();
      await early.close();
    }
  });

  it("requires non-empty cascadeId from StartCascade response", async () => {
    const c = new SharedHubWebSocketClient({
      url: hubUrl,
      mode: "synthetic",
      unaryTimeoutMs: 1000,
    });
    await c.connect();
    fixture.setStartCascadeResponseMode("empty");
    await assert.rejects(
      () => c.startCascade({ workspaceUris: ["/tmp/x"] }),
      /non-empty cascadeId/
    );
    fixture.setStartCascadeResponseMode("omit");
    await assert.rejects(
      () => c.startCascade({ workspaceUris: ["/tmp/y"] }),
      /non-empty cascadeId/
    );
    fixture.setStartCascadeResponseMode("normal");
    const ok = await c.startCascade({ workspaceUris: ["/tmp/z"] });
    assert.ok(ok.conversationId.length > 0);
    await c.close();
  });

  it("does not route misrouted streamId to another conversation", async () => {
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    await hub.connect();

    const a = await hub.startCascade({ mcpTag: "conv-a", workspaceUris: ["/a"] });
    const b = await hub.startCascade({ mcpTag: "conv-b", workspaceUris: ["/b"] });

    const subA = await hub.subscribeUpdates({
      conversationId: a.conversationId,
      subscriberId: crypto.randomUUID(),
    });
    await hub.subscribeUpdates({
      conversationId: b.conversationId,
      subscriberId: crypto.randomUUID(),
    });

    const seenB: string[] = [];
    const unsub = hub.onUpdate((convId: string, update: CascadeStateUpdate) => {
      if (convId === b.conversationId) {
        const text =
          update.mainTrajectoryUpdate?.stepsUpdate?.steps?.[0]?.plannerResponse?.modifiedResponse;
        if (text) seenB.push(text);
      }
    });

    hub.client.ingestWireMessageForTests(
      JSON.stringify({
        type: "data",
        streamId: subA.streamId,
        payload: {
          update: {
            conversationId: b.conversationId,
            trajectoryId: crypto.randomUUID(),
            status: "CASCADE_RUN_STATUS_RUNNING",
            mainTrajectoryUpdate: {
              stepsUpdate: {
                indices: [0],
                steps: [
                  {
                    type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
                    status: "CORTEX_STEP_STATUS_DONE",
                    metadata: { createdAt: new Date().toISOString() },
                    plannerResponse: {
                      modifiedResponse: "leak-to-B",
                      messageId: crypto.randomUUID(),
                    },
                  },
                ],
                totalLength: 1,
                pageBounds: { startIndex: 0 },
              },
            },
          },
        },
      })
    );

    await new Promise((r) => setTimeout(r, 20));
    assert.equal(seenB.length, 0);
    unsub();
    await hub.close();
  });

  it("rejects terminal hub failures without exposing provider error details", async () => {
    const peer = new SharedHubWebSocketClient({ url: hubUrl, mode: "synthetic" });
    await peer.connect();
    try {
      const failures = [
        { statusCode: 500 },
        { statusCode: 404, error: { code: "not_found", message: "synthetic provider detail" } },
        { error: { code: "unknown", message: "synthetic provider detail" } },
        { status: 404 },
      ];
      for (const terminal of failures) {
        const conversationId = crypto.randomUUID();
        fixture.rejectCancellationFor(conversationId, terminal);
        await assert.rejects(peer.cancelCascadeTurn(conversationId), {
          message: `${HUB_SERVICE}/CancelCascadeInvocation rejected by hub`,
        });
      }
    } finally {
      await peer.close();
    }
  });

  it("rejects pending unary on client close", async () => {
    const c = new SharedHubWebSocketClient({
      url: hubUrl,
      mode: "synthetic",
      unaryTimeoutMs: 5000,
    });
    await c.connect();
    fixture.setStartCascadeResponseMode("omit");
    const p = c.startCascade({ workspaceUris: ["/tmp/close"] });
    await c.close();
    await assert.rejects(p, /closed/);
    fixture.setStartCascadeResponseMode("normal");
  });

  it("drops unknown streamId (no conversationId-only routing)", async () => {
    const c = new SharedHubWebSocketClient({
      url: hubUrl,
      mode: "synthetic",
    });
    await c.connect();
    const conv = await c.startCascade({ workspaceUris: ["/buf"] });
    const seen: number[] = [];
    const unsub = c.onUpdate(() => seen.push(1));
    const ghostStream = crypto.randomUUID();
    for (let i = 0; i < 12; i++) {
      c.ingestWireMessageForTests(
        JSON.stringify({
          type: "data",
          streamId: ghostStream,
          payload: {
            update: {
              conversationId: conv.conversationId,
              trajectoryId: crypto.randomUUID(),
              status: "RUNNING",
            },
          },
        })
      );
    }
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seen.length, 0);
    unsub();
    await c.close();
  });

  it("reconnect allows subscription on same fixture conversation", async () => {
    const c = new SharedHubWebSocketClient({ url: hubUrl, mode: "synthetic" });
    await c.connect();
    const conv = await c.startCascade({ workspaceUris: ["/epoch"] });
    await c.close();

    await c.connect();
    const seen: number[] = [];
    const unsub = c.onUpdate((id: string) => {
      if (id === conv.conversationId) seen.push(1);
    });
    const sub = await c.subscribeUpdates({
      conversationId: conv.conversationId,
      subscriberId: crypto.randomUUID(),
    });
    c.ingestWireMessageForTests(
      JSON.stringify({
        type: "data",
        streamId: sub.streamId,
        payload: {
          update: {
            conversationId: conv.conversationId,
            trajectoryId: crypto.randomUUID(),
            status: "RUNNING",
          },
        },
      })
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(seen.length, 1);
    unsub();
    await c.close();
  });
});