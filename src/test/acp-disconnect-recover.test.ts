import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { client, methods, RequestError } from "@agentclientprotocol/sdk";
import { SyntheticHubFixtureServer } from "../hub/fixture/SyntheticHubFixtureServer.js";
import { WebSocketHubBackend } from "../hub/WebSocketHubBackend.js";
import { createSharedHubAgentApp } from "../acp/createSharedHubAgentApp.js";

describe("ACP disconnect mid-turn", () => {
  let fixture: SyntheticHubFixtureServer;
  let hubUrl: string;

  before(async () => {
    fixture = new SyntheticHubFixtureServer();
    fixture.setSendDelayMs(300);
    const info = await fixture.listen(0);
    hubUrl = info.url;
  });

  after(async () => {
    await fixture.close();
  });

  it("rejects in-flight prompt then recovers with new streamId", async () => {
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    const { app, teardown, reconnectOnce } = createSharedHubAgentApp(hub);
    const clientApp = client({ name: "disconnect-client" });

    await clientApp.connectWith(app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 });
      const sess = await ctx.request(methods.agent.session.new, {
        cwd: "/tmp/disc",
        mcpServers: [],
      });

      const hanging = ctx.request(methods.agent.session.prompt, {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "slow-turn" }],
      });

      await new Promise((r) => setTimeout(r, 40));
      await hub.forceDisconnect();

      await assert.rejects(hanging, (e) => e instanceof RequestError);

      await reconnectOnce();

      const recovery = await ctx.request(methods.agent.session.prompt, {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "after-reconnect" }],
      });
      assert.equal(recovery.stopReason, "end_turn");
    });

    await teardown();
  });
});