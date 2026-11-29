import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { client, methods, RequestError } from "@agentclientprotocol/sdk";
import { SyntheticHubFixtureServer } from "../hub/fixture/SyntheticHubFixtureServer.js";
import { WebSocketHubBackend } from "../hub/WebSocketHubBackend.js";
import { createSharedHubAgentApp } from "../acp/createSharedHubAgentApp.js";

describe("ACP synthetic permission", () => {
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

  it("routes session/request_permission to client and continues turn", async () => {
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    const { app, teardown } = createSharedHubAgentApp(hub);
    const sessions: string[] = [];
    const permissionIds: string[] = [];

    const clientApp = client({ name: "perm-client" });
    clientApp.onRequest(methods.client.session.requestPermission, (ctx) => {
      sessions.push(ctx.params.sessionId);
      permissionIds.push(ctx.params.toolCall.toolCallId);
      return {
        outcome: { outcome: "selected", optionId: "allow-once" },
      };
    });

    await clientApp.connectWith(app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 });
      const sess = await ctx.request(methods.agent.session.new, {
        cwd: "/tmp/perm",
        mcpServers: [],
      });

      fixture.requestPermissionForNextTurn(2);
      const res = await ctx.request(methods.agent.session.prompt, {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "synthetic tool request" }],
      });

      assert.equal(res.stopReason, "end_turn");
      assert.deepEqual(sessions, [sess.sessionId, sess.sessionId]);
      assert.equal(new Set(permissionIds).size, 2);
    });

    await teardown();
  });
  it("cancels the hub turn when the ACP permission request expires", async () => {
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    const { app, teardown } = createSharedHubAgentApp(hub, { permissionTimeoutMs: 50 });
    const clientApp = client({ name: "permission-timeout" });
    clientApp.onRequest(methods.client.session.requestPermission, (ctx) =>
      new Promise((resolve) => {
        ctx.signal.addEventListener("abort", () => {
          resolve({ outcome: { outcome: "cancelled" } });
        }, { once: true });
      })
    );

    try {
      await clientApp.connectWith(app, async (ctx) => {
        await ctx.request(methods.agent.initialize, { protocolVersion: 1 });
        const session = await ctx.request(methods.agent.session.new, {
          cwd: "/tmp/permission-timeout",
          mcpServers: [],
        });
        fixture.requestPermissionForNextTurn();
        await assert.rejects(
          () => ctx.request(methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: "text", text: "permission needed" }],
          }),
          (error: unknown) => {
            assert.ok(error instanceof RequestError);
            assert.equal(error.code, -32603);
            assert.deepEqual(error.data, { reason: "permission_timeout", turnState: "cancelled" });
            return true;
          }
        );
        const next = await ctx.request(methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "next turn" }],
        });
        assert.equal(next.stopReason, "end_turn");
      });
    } finally {
      await teardown();
    }
  });

});