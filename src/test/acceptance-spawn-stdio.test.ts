import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { resolveSyntheticHubWsUrl, parseSharedHubArgv } from "../acp/config.js";
import { SyntheticHubFixtureServer } from "../hub/fixture/SyntheticHubFixtureServer.js";
import { runStdioAcceptance } from "./helpers/spawn-stdio-acp.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");

describe("acceptance spawn stdio", () => {
  let fixture: SyntheticHubFixtureServer;
  let hubWsUrl: string;

  before(async () => {
    fixture = new SyntheticHubFixtureServer();
    const info = await fixture.listen(0);
    hubWsUrl = info.url;
  });

  after(async () => {
    await fixture.close();
  });

  it("refuses hub without explicit synthetic mode", () => {
    const cfg = parseSharedHubArgv(["--hub-port=1234"]);
    assert.throws(() => resolveSyntheticHubWsUrl(cfg), /explicit synthetic mode/);
  });

  it("spawn dist/cli/stdio-acp-server.js: initialize, 2x session/new, prompt, stdin close", async () => {
    const { lines, exitCode } = await runStdioAcceptance({
      repoRoot,
      hubWsUrl,
      fixture,
    });
    const init = lines.map((l) => JSON.parse(l) as { id?: number }).find((m) => m.id === 1);
    assert.ok(init);
    const prompt = lines
      .map((l) => {
        try {
          return JSON.parse(l) as { id?: number; result?: { stopReason?: string } };
        } catch {
          return null;
        }
      })
      .find((m) => m?.id === 4);
    assert.equal(prompt?.result?.stopReason, "end_turn");
    assert.equal(exitCode, 0);
    assert.equal(fixture.openConnectionCount(), 0);
  });
});