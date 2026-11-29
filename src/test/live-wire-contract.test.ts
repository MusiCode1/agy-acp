import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, beforeEach, afterEach } from "node:test";
import {
  DEFAULT_LIVE_MODEL,
  LIVE_HUB_SERVICE_PREFIX,
  buildLiveSendUserMessagePayload,
  buildLiveStartCascadePayload,
  buildLiveWireHeaders,
  cwdToWorkspaceUri,
  liveProcedure,
  requireLiveCsrfToken,
} from "../hub/liveWire.js";
import {
  assertHubModeAllowed,
  createLiveWorkspaceGuard,
  parseSharedHubArgv,
  resolveLiveHubWsUrl,
} from "../acp/config.js";
import { SharedHubWebSocketClient } from "../hub/SharedHubWebSocketClient.js";
import { SyntheticHubFixtureServer } from "../hub/fixture/SyntheticHubFixtureServer.js";

describe("live hub wire contract (synthetic, no secrets)", () => {
  const savedCsrf = process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;
  const savedModel = process.env.AGY_PROBE_MODEL;

  beforeEach(() => {
    process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN = "synthetic-csrf-for-unit-test";
    delete process.env.AGY_PROBE_MODEL;
  });

  afterEach(() => {
    if (savedCsrf === undefined) delete process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN = savedCsrf;
    if (savedModel === undefined) delete process.env.AGY_PROBE_MODEL;
    else process.env.AGY_PROBE_MODEL = savedModel;
  });

  it("uses observed procedure prefix and array-valued headers", () => {
    assert.equal(liveProcedure("StartCascade"), `${LIVE_HUB_SERVICE_PREFIX}StartCascade`);
    assert.match(liveProcedure("StartCascade"), /^\//);
    const headers = buildLiveWireHeaders("probe-token");
    assert.deepEqual(headers["x-codeium-csrf-token"], ["probe-token"]);
    assert.deepEqual(headers["connect-protocol-version"], ["1"]);
  });

  it("builds StartCascade and SendUserCascadeMessage payloads like the probe", () => {
    const start = buildLiveStartCascadePayload({
      proposedCascadeId: "proposed-id",
      workspaceUris: ["/tmp/ws-a"],
    });
    assert.equal(start.requestedModel, DEFAULT_LIVE_MODEL);
    assert.equal(start.cascadeId, "proposed-id");
    const uris = start.workspaceUris as string[] | undefined;
    assert.equal(uris?.[0], cwdToWorkspaceUri("/tmp/ws-a"));

    const send = buildLiveSendUserMessagePayload({
      conversationId: "conv-1",
      text: "hello",
    });
    const planner = (send.cascadeConfig as { plannerConfig: { planModel: string } })
      .plannerConfig;
    assert.equal(planner.planModel, DEFAULT_LIVE_MODEL);
    assert.equal(send.cascadeId, "conv-1");
  });

  it("requests a per-turn MCP approval without changing the text payload", () => {
    const base = { conversationId: "test-conversation", text: "synthetic prompt" };
    const planner = (payload: Record<string, unknown>) =>
      (payload.cascadeConfig as { plannerConfig: unknown }).plannerConfig;
    assert.deepEqual(planner(buildLiveSendUserMessagePayload(base)), {
      planModel: DEFAULT_LIVE_MODEL,
    });
    assert.deepEqual(planner(buildLiveSendUserMessagePayload({ ...base, requestMcpApproval: true })), {
      planModel: DEFAULT_LIVE_MODEL,
      conversational: { agenticMode: true, plannerMode: "CONVERSATIONAL_PLANNER_MODE_DEFAULT" },
      toolConfig: {
        mcp: { enableLazyLoad: false, nonBlockingTurnLoad: false },
        permissionConfig: { effectiveGrants: { ask: ["mcp(*)"] } },
      },
    });
  });

  it("fail-closes config and client without operator CSRF", () => {
    delete process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;
    assert.throws(() => requireLiveCsrfToken(), /fail closed/);
    const cfg = parseSharedHubArgv([
      "--live-text-probe",
      "--hub-port=59999",
    ]);
    assert.throws(() => assertHubModeAllowed(cfg), /ANTIGRAVITY_SERVER_CSRF_TOKEN/);
  });

  it("blocks general live while allowing explicit text probe opt-in", () => {
    const blocked = parseSharedHubArgv([
      "--experimental-shared-hub",
      "--hub-port=59998",
    ]);
    assert.equal(blocked.hubMode, "live");
    assert.equal(blocked.liveTextProbe, false);
    assert.throws(() => assertHubModeAllowed(blocked), /blocked until independent/);

    const allowed = parseSharedHubArgv([
      "--live-text-probe",
      "--hub-port=59997",
    ]);
    assert.equal(allowed.liveTextProbe, true);
    assertHubModeAllowed(allowed);
    const url = resolveLiveHubWsUrl(allowed);
    assert.equal(url, "ws://127.0.0.1:59997/connect-websocket");
  });

  it("accepts only an explicit live MCP probe with a separate loopback hub", () => {
    const cfg = parseSharedHubArgv(["--live-mcp-probe", "--hub-port=59997"]);
    assert.equal(cfg.hubMode, "live");
    assert.equal(cfg.liveTextProbe, false);
    assert.equal(cfg.liveMcpProbe, true);
    assertHubModeAllowed(cfg);
    assert.equal(resolveLiveHubWsUrl(cfg), "ws://127.0.0.1:59997/connect-websocket");
    assert.throws(() => assertHubModeAllowed(parseSharedHubArgv([
      "--live-mcp-probe", "--live-text-probe",
    ])), /one live probe mode/);
    assert.throws(() => assertHubModeAllowed(parseSharedHubArgv([
      "--live-mcp-probe", "--synthetic-hub",
    ])), /cannot be combined/);
  });

  it("rejects programmatic live without text-probe flag", () => {
    assert.throws(
      () =>
        new SharedHubWebSocketClient({
          url: "ws://127.0.0.1:9/connect-websocket",
          mode: "live",
        }),
      /blocked until independent/
    );
  });

  it("allows scratch child directories and rejects links outside the probe root", async () => {
    const top = await mkdtemp(join(tmpdir(), "agy-acp-live-guard-"));
    const root = join(top, "probe");
    const child = join(root, "session");
    const sibling = join(top, "outside");
    const link = join(root, "link");
    const previous = process.env.AGY_ACP_LIVE_WORKSPACE_ROOT;
    try {
      await mkdir(child, { recursive: true });
      await mkdir(sibling);
      await symlink(sibling, link, "junction");
      process.env.AGY_ACP_LIVE_WORKSPACE_ROOT = root;
      const guard = await createLiveWorkspaceGuard();
      assert.equal(await guard(child), child);
      await assert.rejects(() => guard(root), /outside the probe root/);
      await assert.rejects(() => guard(link), /outside the probe root/);
    } finally {
      if (previous === undefined) delete process.env.AGY_ACP_LIVE_WORKSPACE_ROOT;
      else process.env.AGY_ACP_LIVE_WORKSPACE_ROOT = previous;
      await rm(top, { recursive: true, force: true });
    }
  });

  it("accepts leading-slash RPC on fixture for contract replay", async () => {
    const fixture = new SyntheticHubFixtureServer();
    const info = await fixture.listen(0);
    const client = new SharedHubWebSocketClient({
      url: info.url,
      mode: "live",
      liveTextProbe: true,
    });
    try {
      await client.connect();
      const started = await client.startCascade({ workspaceUris: ["/tmp/live-wire"] });
      assert.ok(started.conversationId.length > 0);
      const sub = await client.subscribeUpdates({
        conversationId: started.conversationId,
        subscriberId: crypto.randomUUID(),
      });
      assert.ok(sub.streamId);
      await client.cancelStream(sub.streamId);
    } finally {
      await client.close();
      await fixture.close();
    }
  });
});