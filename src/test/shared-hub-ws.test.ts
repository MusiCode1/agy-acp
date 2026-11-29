import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { client, methods, RequestError } from "@agentclientprotocol/sdk";
import { SyntheticHubFixtureServer } from "../hub/fixture/SyntheticHubFixtureServer.js";
import { WebSocketHubBackend } from "../hub/WebSocketHubBackend.js";
import { createSharedHubAgentApp } from "../acp/createSharedHubAgentApp.js";

describe("shared hub over WebSocket", () => {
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

  it("two sessions on one WS fixture with distinct synthetic tags", async () => {
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    const { app, teardown } = createSharedHubAgentApp(hub);

    const chunksA: string[] = [];
    const chunksB: string[] = [];
    let sessionIdA = "";
    let sessionIdB = "";

    const clientApp = client({ name: "harness-client" });
    clientApp.onNotification(methods.client.session.update, (n) => {
      const u = n.params.update;
      const c = "content" in u ? u.content : undefined;
      if (!c || Array.isArray(c) || c.type !== "text") return;
      if (n.params.sessionId === sessionIdA) chunksA.push(c.text);
      if (n.params.sessionId === sessionIdB) chunksB.push(c.text);
    });

    await clientApp.connectWith(app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 });

      const sessA = await ctx.request(methods.agent.session.new, {
        cwd: "/tmp/harness-a",
        mcpServers: [{ name: "mcp-a", command: "/bin/true", args: [], env: [] }],
      });
      const sessB = await ctx.request(methods.agent.session.new, {
        cwd: "/tmp/harness-b",
        mcpServers: [{ name: "mcp-b", command: "/bin/true", args: [], env: [] }],
      });
      sessionIdA = sessA.sessionId;
      sessionIdB = sessB.sessionId;
      assert.notEqual(sessionIdA, sessionIdB);

      const [rA, rB] = await Promise.all([
        ctx.request(methods.agent.session.prompt, {
          sessionId: sessionIdA,
          prompt: [{ type: "text", text: "hello-A" }],
        }),
        ctx.request(methods.agent.session.prompt, {
          sessionId: sessionIdB,
          prompt: [{ type: "text", text: "hello-B" }],
        }),
      ]);
      assert.equal(rA.stopReason, "end_turn");
      assert.equal(rB.stopReason, "end_turn");
      assert.ok(chunksA.join("").includes("mcp-a"));
      assert.ok(chunksB.join("").includes("mcp-b"));
      assert.ok(!chunksA.join("").includes("mcp-b"));
      assert.ok(!chunksB.join("").includes("mcp-a"));

      fixture.setSendDelayMs(75);
      const cancelled = ctx.request(methods.agent.session.prompt, {
        sessionId: sessionIdA,
        prompt: [{ type: "text", text: "cancel-A" }],
      });
      const stillRunning = ctx.request(methods.agent.session.prompt, {
        sessionId: sessionIdB,
        prompt: [{ type: "text", text: "keep-B" }],
      });
      await ctx.notify(methods.agent.session.cancel, { sessionId: sessionIdA });
      assert.equal((await cancelled).stopReason, "cancelled");
      assert.equal((await stillRunning).stopReason, "end_turn");
      fixture.setSendDelayMs(0);

      await ctx.request(methods.agent.session.close, { sessionId: sessionIdA });
      await assert.rejects(
        () =>
          ctx.request(methods.agent.session.prompt, {
            sessionId: sessionIdA,
            prompt: [{ type: "text", text: "nope" }],
          }),
        (err) => err instanceof RequestError && err.code === -32002
      );

      const pB2 = await ctx.request(methods.agent.session.prompt, {
        sessionId: sessionIdB,
        prompt: [{ type: "text", text: "still-B" }],
      });
      assert.equal(pB2.stopReason, "end_turn");

      await ctx.request(methods.agent.session.close, { sessionId: sessionIdB });
    });

    await teardown();
  });
});