import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { client, methods } from "@agentclientprotocol/sdk";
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
    let seenSession = "";

    const clientApp = client({ name: "perm-client" });
    clientApp.onRequest(methods.client.session.requestPermission, (ctx) => {
      seenSession = ctx.params.sessionId;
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

      fixture.requestPermissionForNextTurn();
      const res = await ctx.request(methods.agent.session.prompt, {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "synthetic tool request" }],
      });

      assert.equal(res.stopReason, "end_turn");
      assert.equal(seenSession, sess.sessionId);
    });

    await teardown();
  });
});