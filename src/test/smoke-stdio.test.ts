import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { describe, it, before, after } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { client, methods } from "@agentclientprotocol/sdk";
import { SyntheticHubFixtureServer } from "../hub/fixture/SyntheticHubFixtureServer.js";
import { createSharedHubAgentApp } from "../acp/createSharedHubAgentApp.js";
import { WebSocketHubBackend } from "../hub/WebSocketHubBackend.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("stdio smoke", () => {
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

  it("built stdio entrypoint exists", async () => {
    await access(join(repoRoot, "dist/cli/stdio-acp-server.js"));
  });

  it("initialize matches stdio agent stack (ndJsonStream-compatible agent)", async () => {
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    const { app, teardown } = createSharedHubAgentApp(hub);
    const clientApp = client({ name: "smoke-client" });

    await clientApp.connectWith(app, async (ctx) => {
      const res = await ctx.request(methods.agent.initialize, { protocolVersion: 1 });
      assert.equal(res.protocolVersion, 1);
      assert.equal(res.agentInfo?.name, "agy-acp-shared-hub");
    });

    await teardown();
  });
});