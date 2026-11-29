import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { client, methods, RequestError } from "@agentclientprotocol/sdk";
import { SyntheticHubFixtureServer } from "../hub/fixture/SyntheticHubFixtureServer.js";
import { WebSocketHubBackend } from "../hub/WebSocketHubBackend.js";
import { createSharedHubAgentApp } from "../acp/createSharedHubAgentApp.js";

describe("ACP close and RPC regression", () => {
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

  it("rejects non-text and overlapping prompts; close is idempotent", async () => {
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    const { app, teardown } = createSharedHubAgentApp(hub);
    const clientApp = client({ name: "regression-client" });

    await clientApp.connectWith(app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 });
      const a = await ctx.request(methods.agent.session.new, {
        cwd: "/tmp/a",
        mcpServers: [],
      });
      const b = await ctx.request(methods.agent.session.new, {
        cwd: "/tmp/b",
        mcpServers: [],
      });

      await assert.rejects(
        () =>
          ctx.request(methods.agent.session.prompt, {
            sessionId: a.sessionId,
            prompt: [{ type: "image", mimeType: "image/png", data: "aGk=" }],
          }),
        (e) => e instanceof RequestError && e.code === -32602
      );

      fixture.setSendDelayMs(150);
      const slow = ctx.request(methods.agent.session.prompt, {
        sessionId: a.sessionId,
        prompt: [{ type: "text", text: "slow" }],
      });
      await assert.rejects(
        () =>
          ctx.request(methods.agent.session.prompt, {
            sessionId: a.sessionId,
            prompt: [{ type: "text", text: "overlap" }],
          }),
        (e) => e instanceof RequestError && e.code === -32602
      );
      await slow;
      fixture.setSendDelayMs(0);

      const okB = await ctx.request(methods.agent.session.prompt, {
        sessionId: b.sessionId,
        prompt: [{ type: "text", text: "still-ok" }],
      });
      assert.equal(okB.stopReason, "end_turn");

      await ctx.request(methods.agent.session.close, { sessionId: a.sessionId });
      await ctx.request(methods.agent.session.close, { sessionId: a.sessionId });

      await assert.rejects(
        () =>
          ctx.request(methods.agent.session.prompt, {
            sessionId: a.sessionId,
            prompt: [{ type: "text", text: "nope" }],
          }),
        (e) => e instanceof RequestError && e.code === -32002
      );
    });

    await teardown();
  });
});