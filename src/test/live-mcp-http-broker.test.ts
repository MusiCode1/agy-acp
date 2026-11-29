import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, beforeEach, afterEach } from "node:test";
import {
  LiveMcpBrokerError,
  LiveMcpHttpBroker,
  jsonArgumentsEqual,
} from "../hub/LiveMcpHttpBroker.js";

type RecordedCall = {
  method: string;
  body: string;
  headers: Record<string, string | string[] | undefined>;
};

async function startSyntheticUpstream(options?: {
  statefulSession?: string;
}): Promise<{
  url: string;
  calls: RecordedCall[];
  close: () => Promise<void>;
}> {
  const calls: RecordedCall[] = [];
  let server: Server;
  const listenPromise = new Promise<{ port: number }>((resolve) => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        calls.push({ method: req.method ?? "", body, headers: { ...req.headers } });
        let parsed: { method?: string; id?: number };
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400);
          res.end();
          return;
        }
        if (parsed.method === "initialize") {
          const initHeaders: Record<string, string> = { "content-type": "application/json" };
          if (options?.statefulSession) {
            initHeaders["mcp-session-id"] = options.statefulSession;
          }
          res.writeHead(200, initHeaders);
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "synthetic", version: "1" },
              },
            })
          );
          return;
        }
        if (parsed.method === "notifications/initialized" && parsed.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        if (parsed.method === "server/discover" || parsed.method === "notifications/initialized") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }));
          return;
        }
        if (parsed.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { tools: [{ name: "probe_read", inputSchema: { type: "object" } }] },
            })
          );
          return;
        }
        if (parsed.method === "tools/call") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { content: [{ type: "text", text: "ok" }], isError: false },
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ port: addr.port });
    });
  });
  const { port } = await listenPromise;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    close: () =>
      new Promise((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function postMcp(
  localUrl: string,
  method: string,
  params: Record<string, unknown>,
  id: number,
  extraHeaders?: Record<string, string>
): Promise<{ status: number; body: string; hubSessionId: string | null }> {
  const payload = { jsonrpc: "2.0", id, method, params };
  const res = await fetch(localUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": "2024-11-05",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  return {
    status: res.status,
    body: await res.text(),
    hubSessionId: res.headers.get("mcp-session-id"),
  };
}

async function openHubRoute(
  localUrl: string,
  route?: { mcpSessionId: string }
): Promise<string> {
  const init = await postMcp(localUrl, "initialize", { protocolVersion: "2024-11-05" }, 1);
  assert.equal(init.status, 200);
  assert.ok(init.hubSessionId);
  if (route) assert.equal(init.hubSessionId, route.mcpSessionId);
  return init.hubSessionId!;
}

function hubSessionHeaders(hubSessionId: string): Record<string, string> {
  return { "mcp-session-id": hubSessionId };
}

async function postNotification(
  localUrl: string,
  method: string,
  params: Record<string, unknown>,
  hubSessionId: string
): Promise<{ status: number; body: string }> {
  const res = await fetch(localUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": "2024-11-05",
      ...hubSessionHeaders(hubSessionId),
    },
    body: JSON.stringify({ jsonrpc: "2.0", method, params }),
  });
  return { status: res.status, body: await res.text() };
}

async function postToolsCallNotification(
  localUrl: string,
  hubSessionId: string,
  params: Record<string, unknown>
): Promise<{ status: number; body: string }> {
  const res = await fetch(localUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": "2024-11-05",
      ...hubSessionHeaders(hubSessionId),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: "tools/call",
      params,
    }),
  });
  return { status: res.status, body: await res.text() };
}

describe("LiveMcpHttpBroker", () => {
  let broker: LiveMcpHttpBroker;
  let upstream: Awaited<ReturnType<typeof startSyntheticUpstream>>;

  beforeEach(async () => {
    broker = new LiveMcpHttpBroker();
    upstream = await startSyntheticUpstream();
    await broker.listen(0);
  });

  afterEach(async () => {
    await broker.close();
    await upstream.close();
  });

  it("jsonArgumentsEqual compares nested values and array order", () => {
    assert.equal(jsonArgumentsEqual({ tag: "x", n: 2 }, { n: 2, tag: "x" }), true);
    assert.equal(jsonArgumentsEqual({ arr: [1, 2] }, { arr: [2, 1] }), false);
    assert.equal(jsonArgumentsEqual([], {}), false);
    assert.equal(jsonArgumentsEqual([1], { "0": 1 }), false);
  });

  it("forwards streamable lifecycle without tools/call upstream", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: { "X-Probe-Identity": "A" },
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const lifecycle = [
      ["initialize", { protocolVersion: "2024-11-05", capabilities: {} }],
      ["notifications/initialized", {}],
      ["server/discover", {}],
      ["tools/list", {}],
    ] as const;
    let id = 1;
    let hubSessionId = "";
    for (const [method, params] of lifecycle) {
      const res =
        method === "initialize"
          ? await postMcp(route.localUrl, method, { ...params }, id++)
          : method === "notifications/initialized"
            ? await postNotification(route.localUrl, method, { ...params }, hubSessionId)
            : await postMcp(route.localUrl, method, { ...params }, id++, hubSessionHeaders(hubSessionId));
      if (method === "initialize") {
        const init = res as Awaited<ReturnType<typeof postMcp>>;
        assert.ok(init.hubSessionId);
        hubSessionId = init.hubSessionId!;
        assert.equal(hubSessionId, route.mcpSessionId);
      }
      assert.equal(res.status, method === "notifications/initialized" ? 202 : 200, `${method} status`);
    }
    const initialized = upstream.calls.find((call) =>
      JSON.parse(call.body).method === "notifications/initialized"
    );
    assert.ok(initialized);
    assert.equal(Object.hasOwn(JSON.parse(initialized.body), "id"), false);
    assert.equal(initialized.headers.accept, "application/json, text/event-stream");
    assert.equal(
      upstream.calls.filter((c) => JSON.parse(c.body).method === "tools/call").length,
      0
    );
  });

  it("tools/call requires approval and consumes atomically", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: { "X-Probe-Identity": "A" },
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    broker.issueApproval(route.localPath, {
      sessionId: "session-a",
      turnId: "turn-1",
      stepIndex: 2,
      serverName: "synthetic_a",
      toolName: "probe_read",
      arguments: { tag: "SAFE_A" },
    });
    const ambiguous = await fetch(route.localUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...hubSessionHeaders(hub) },
      body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probe_read","arguments":{"tag":"OTHER","tag":"SAFE_A"}}}',
    });
    assert.equal(ambiguous.status, 400);
    assert.equal(upstream.calls.filter((call) => JSON.parse(call.body).method === "tools/call").length, 0);
    assert.equal(broker.pendingApprovalCount(route.localPath), 1);
    const first = await postMcp(
      route.localUrl,
      "tools/call",
      { name: "probe_read", arguments: { tag: "SAFE_A" } },
      2,
      hubSessionHeaders(hub)
    );
    assert.equal(first.status, 200);
    assert.equal(upstream.calls.filter((c) => JSON.parse(c.body).method === "tools/call").length, 1);

    const second = await postMcp(
      route.localUrl,
      "tools/call",
      { name: "probe_read", arguments: { tag: "SAFE_A" } },
      3,
      hubSessionHeaders(hub)
    );
    assert.equal(second.status, 403);
    assert.match(second.body, /approval_required/);
    assert.equal(upstream.calls.filter((c) => JSON.parse(c.body).method === "tools/call").length, 1);
  });

  it("rejects tools/call with different args and wrong route", async () => {
    const routeA = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: { "X-Probe-Identity": "A" },
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const routeB = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: { "X-Probe-Identity": "B" },
      sessionId: "session-b",
      serverName: "synthetic_b",
      turnId: "turn-2",
    });
    const hubA = await openHubRoute(routeA.localUrl, routeA);
    const hubB = await openHubRoute(routeB.localUrl, routeB);
    broker.issueApproval(routeA.localPath, {
      sessionId: "session-a",
      turnId: "turn-1",
      stepIndex: 1,
      serverName: "synthetic_a",
      toolName: "probe_read",
      arguments: { tag: "SAFE_A" },
    });
    const wrongArgs = await postMcp(
      routeA.localUrl,
      "tools/call",
      { name: "probe_read", arguments: { tag: "OTHER" } },
      2,
      hubSessionHeaders(hubA)
    );
    assert.equal(wrongArgs.status, 403);
    assert.match(wrongArgs.body, /approval_mismatch/);

    const wrongRoute = await postMcp(
      routeB.localUrl,
      "tools/call",
      { name: "probe_read", arguments: { tag: "SAFE_A" } },
      2,
      hubSessionHeaders(hubB)
    );
    assert.equal(wrongRoute.status, 403);
    assert.match(wrongRoute.body, /approval_required/);
    assert.equal(upstream.calls.filter((c) => JSON.parse(c.body).method === "tools/call").length, 0);
  });

  it("rejects nested arrays substituted for objects and objects substituted for arrays", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    broker.issueApproval(route.localPath, {
      sessionId: "session-a",
      turnId: "turn-1",
      stepIndex: 1,
      serverName: "synthetic_a",
      toolName: "probe_read",
      arguments: { values: [1], options: {} },
    });
    const before = upstream.calls.length;
    for (const [id, args] of [
      [2, { values: { "0": 1 }, options: {} }],
      [3, { values: [1], options: [] }],
    ] as const) {
      const response = await postMcp(route.localUrl, "tools/call", {
        name: "probe_read",
        arguments: args,
      }, id, hubSessionHeaders(hub));
      assert.equal(response.status, 403);
      assert.match(response.body, /approval_mismatch/);
    }
    assert.equal(upstream.calls.length, before);
    assert.equal(broker.pendingApprovalCount(route.localPath), 1);
  });

  it("sends the approved copy of tool arguments after validating the request", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: { "X-Probe-Identity": "A" },
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    const args = { url: "fixture://document", details: { headers: ["example"] } };
    const supplied = structuredClone(args);
    const input = { name: "probe_read", arguments: args };
    broker.issueApproval(route.localPath, {
      sessionId: "session-a",
      turnId: "turn-1",
      stepIndex: 1,
      serverName: "synthetic_a",
      toolName: input.name,
      arguments: supplied,
    });
    supplied.url = "fixture://other";
    supplied.details.headers[0] = "changed";

    const before = upstream.calls.length;
    const overridden = await postMcp(route.localUrl, "tools/call", {
      ...input, url: "fixture://unexpected",
    }, 2, hubSessionHeaders(hub));
    assert.equal(overridden.status, 403);
    assert.match(overridden.body, /forbidden_target_override/);

    const modified = await postMcp(route.localUrl, "tools/call", {
      ...input, arguments: supplied,
    }, 3, hubSessionHeaders(hub));
    assert.equal(modified.status, 403);
    assert.match(modified.body, /approval_mismatch/);
    assert.equal(upstream.calls.length, before);
    assert.equal(broker.pendingApprovalCount(route.localPath), 1);

    const accepted = await postMcp(route.localUrl, "tools/call", input, 4, hubSessionHeaders(hub));
    assert.equal(accepted.status, 200);
    assert.equal(upstream.calls.length, before + 1);
    assert.deepEqual(JSON.parse(upstream.calls[before]!.body).params, input);
    assert.equal(upstream.calls[before]!.headers["x-probe-identity"], "A");
    assert.equal(broker.pendingApprovalCount(route.localPath), 0);
  });

  it("rejects inactive route after rotation even with fresh identical approval", async () => {
    const binding = {
      upstreamUrl: upstream.url,
      upstreamHeaders: { "X-Probe-Identity": "A" },
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    };
    const original = broker.registerTurnRoute(binding);
    const rotated = broker.rotateRoute(original.localPath, { ...binding, turnId: "turn-2" });
    const hubRotated = await openHubRoute(rotated.localUrl, rotated);
    broker.issueApproval(rotated.localPath, {
      sessionId: "session-a",
      turnId: "turn-2",
      stepIndex: 3,
      serverName: "synthetic_a",
      toolName: "probe_read",
      arguments: { tag: "SAFE_A" },
    });
    const stale = await postMcp(
      original.localUrl,
      "tools/call",
      { name: "probe_read", arguments: { tag: "SAFE_A" } },
      9,
      hubSessionHeaders(hubRotated)
    );
    assert.equal(stale.status, 404);
    assert.match(stale.body, /route_inactive/);
    const fresh = await postMcp(
      rotated.localUrl,
      "tools/call",
      { name: "probe_read", arguments: { tag: "SAFE_A" } },
      10,
      hubSessionHeaders(hubRotated)
    );
    assert.equal(fresh.status, 200);
  });

  it("rejects duplicate JSON-RPC id within transport", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    const first = await postMcp(route.localUrl, "server/discover", {}, 7, hubSessionHeaders(hub));
    assert.equal(first.status, 200);
    const dup = await postMcp(route.localUrl, "server/discover", {}, 7, hubSessionHeaders(hub));
    assert.equal(dup.status, 403);
    assert.match(dup.body, /duplicate_request_id/);
  });

  it("blocks target override params and redirects", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    const override = await postMcp(
      route.localUrl,
      "tools/list",
      { url: "http://127.0.0.1:9/evil" },
      1,
      hubSessionHeaders(hub)
    );
    assert.equal(override.status, 403);
    assert.match(override.body, /forbidden_target_override/);

    broker.setUpstreamFetch(async () =>
      new Response("", { status: 302, headers: { location: "http://127.0.0.1:9/elsewhere" } })
    );
    const redirect = await postMcp(route.localUrl, "tools/list", {}, 2, hubSessionHeaders(hub));
    assert.equal(redirect.status, 502);
    assert.match(redirect.body, /upstream_redirect/);
  });

  it("drops unsupported handshake capabilities without allowing a target override", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const before = upstream.calls.length;
    const otherUrl = new URL("/mcp/another-route", route.localUrl).href;
    const wrongRoute = await postMcp(route.localUrl, "initialize", { url: otherUrl }, 1);
    assert.equal(wrongRoute.status, 403);
    const nestedOverride = await postMcp(route.localUrl, "server/discover", {
      data: { serverUrl: otherUrl },
    }, 2);
    assert.equal(nestedOverride.status, 403);
    assert.equal(upstream.calls.length, before);

    const discovery = await postMcp(route.localUrl, "server/discover", {
      _meta: { "io.example/extension": { elicitation: { url: {} } } },
    }, 1);
    assert.equal(discovery.status, 200);
    const init = await postMcp(route.localUrl, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: { elicitation: { url: {} } },
    }, 2);
    assert.equal(init.status, 200);
    assert.deepEqual(upstream.calls.slice(before).map(({ body }) => JSON.parse(body).params), [
      {}, { protocolVersion: "2024-11-05", capabilities: {} },
    ]);
    const noSession = await postMcp(route.localUrl, "tools/list", {}, 3);
    assert.equal(noSession.status, 403);
  });

  it("revokes pending approvals on cancel and close", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub1 = await openHubRoute(route.localUrl, route);
    broker.issueApproval(route.localPath, {
      sessionId: "session-a",
      turnId: "turn-1",
      stepIndex: 1,
      serverName: "synthetic_a",
      toolName: "probe_read",
      arguments: { tag: "SAFE_A" },
    });
    broker.cancelTurn("turn-1");
    const cancelled = await postMcp(
      route.localUrl,
      "tools/call",
      { name: "probe_read", arguments: { tag: "SAFE_A" } },
      4,
      hubSessionHeaders(hub1)
    );
    assert.equal(cancelled.status, 403);
    assert.match(cancelled.body, /turn_cancelled/);

    const route2 = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-b",
      serverName: "synthetic_b",
      turnId: "turn-9",
    });
    broker.issueApproval(route2.localPath, {
      sessionId: "session-b",
      turnId: "turn-9",
      stepIndex: 1,
      serverName: "synthetic_b",
      toolName: "probe_read",
      arguments: { tag: "SAFE_B" },
    });
    const hub2 = await openHubRoute(route2.localUrl, route2);
    broker.closeSession("session-b");
    const closed = await postMcp(
      route2.localUrl,
      "tools/call",
      { name: "probe_read", arguments: { tag: "SAFE_B" } },
      5,
      hubSessionHeaders(hub2)
    );
    assert.equal(closed.status, 403);
    assert.match(closed.body, /session_closed/);
  });

  it("uses only registered upstream headers", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: { "X-Probe-Identity": "A" },
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    await postMcp(route.localUrl, "tools/list", {}, 2, hubSessionHeaders(hub));
    const call = upstream.calls.find((c) => JSON.parse(c.body).method === "tools/list");
    assert.ok(call);
    assert.equal(call!.headers["x-probe-identity"], "A");
    assert.equal(call!.headers.accept, "application/json, text/event-stream");
    assert.equal(call!.headers["x-forged"], undefined);
    assert.equal(call!.headers["mcp-session-id"], undefined);
    const before = upstream.calls.length;
    const browser = await postMcp(route.localUrl, "tools/list", {}, 3, {
      ...hubSessionHeaders(hub),
      origin: "https://example.invalid",
    });
    assert.equal(browser.status, 403);
    assert.equal(upstream.calls.length, before);
  });

  it("rejects forged hub mcp-session-id and maps stateful upstream ids", async () => {
    const upA = await startSyntheticUpstream({ statefulSession: "upstream-state-a" });
    const upB = await startSyntheticUpstream({ statefulSession: "upstream-state-b" });
    try {
      const routeA = broker.registerTurnRoute({
        upstreamUrl: upA.url,
        upstreamHeaders: { "Mcp-Session-Id": "configured-but-not-issued" },
        sessionId: "session-a",
        serverName: "synthetic_a",
        turnId: "turn-1",
      });
      const routeB = broker.registerTurnRoute({
        upstreamUrl: upB.url,
        upstreamHeaders: {},
        sessionId: "session-b",
        serverName: "synthetic_b",
        turnId: "turn-2",
      });
      assert.notEqual(routeA.mcpSessionId, routeB.mcpSessionId);
      const hubA = await openHubRoute(routeA.localUrl, routeA);
      const hubB = await openHubRoute(routeB.localUrl, routeB);
      const reinitialized = await postMcp(routeA.localUrl, "initialize", {}, 8, hubSessionHeaders(hubA));
      assert.equal(reinitialized.status, 200);
      const initializations = upA.calls.filter((call) => JSON.parse(call.body).method === "initialize");
      assert.equal(initializations.length, 2);
      assert.ok(initializations.every((call) => call.headers["mcp-session-id"] === undefined));
      const forged = await postMcp(routeA.localUrl, "tools/list", {}, 2, {
        "mcp-session-id": "forged-shared",
      });
      assert.equal(forged.status, 403);
      assert.match(forged.body, /mcp-session-id mismatch/);

      await postMcp(routeA.localUrl, "tools/list", {}, 3, hubSessionHeaders(hubA));
      await postMcp(routeB.localUrl, "tools/list", {}, 3, hubSessionHeaders(hubB));
      const listA = upA.calls.filter((c) => JSON.parse(c.body).method === "tools/list");
      const listB = upB.calls.filter((c) => JSON.parse(c.body).method === "tools/list");
      assert.equal(listA.length, 1);
      assert.equal(listB.length, 1);
      assert.equal(listA[0]!.headers["mcp-session-id"], "upstream-state-a");
      assert.equal(listB[0]!.headers["mcp-session-id"], "upstream-state-b");
      assert.notEqual(listA[0]!.headers["mcp-session-id"], routeA.mcpSessionId);
      assert.equal(broker.hasTool(routeA.localPath, "probe_read"), true);
      assert.equal(broker.hasTool(routeB.localPath, "unlisted_tool"), false);
    } finally {
      await upA.close();
      await upB.close();
    }
  });

  it("rejects tools/call notification before upstream", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    broker.issueApproval(route.localPath, {
      sessionId: "session-a",
      turnId: "turn-1",
      stepIndex: 1,
      serverName: "synthetic_a",
      toolName: "probe_read",
      arguments: { tag: "SAFE_A" },
    });
    const before = upstream.calls.length;
    const rejected = await postToolsCallNotification(route.localUrl, hub, {
      name: "probe_read",
      arguments: { tag: "SAFE_A" },
    });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body, /tools\/call requires a JSON-RPC request id/);
    assert.equal(upstream.calls.length, before);
  });

  it("revokes approval and enforces TTL", async () => {
    const shortTtlBroker = new LiveMcpHttpBroker({ approvalTtlMs: 25 });
    await shortTtlBroker.listen(0);
    try {
      const route = shortTtlBroker.registerTurnRoute({
        upstreamUrl: upstream.url,
        upstreamHeaders: {},
        sessionId: "session-a",
        serverName: "synthetic_a",
        turnId: "turn-1",
      });
      const hub = await openHubRoute(route.localUrl, route);
      const approvalId = shortTtlBroker.issueApproval(route.localPath, {
        sessionId: "session-a",
        turnId: "turn-1",
        stepIndex: 1,
        serverName: "synthetic_a",
        toolName: "probe_read",
        arguments: { tag: "SAFE_A" },
      });
      assert.equal(shortTtlBroker.revokeApproval(approvalId), true);
      const revoked = await postMcp(
        route.localUrl,
        "tools/call",
        { name: "probe_read", arguments: { tag: "SAFE_A" } },
        90,
        hubSessionHeaders(hub)
      );
      assert.equal(revoked.status, 403);
      assert.match(revoked.body, /approval_required/);

      const approvalId2 = shortTtlBroker.issueApproval(route.localPath, {
        sessionId: "session-a",
        turnId: "turn-1",
        stepIndex: 2,
        serverName: "synthetic_a",
        toolName: "probe_read",
        arguments: { tag: "SAFE_TTL" },
      });
      assert.ok(approvalId2);
      await new Promise((r) => setTimeout(r, 40));
      const expired = await postMcp(
        route.localUrl,
        "tools/call",
        { name: "probe_read", arguments: { tag: "SAFE_TTL" } },
        91,
        hubSessionHeaders(hub)
      );
      assert.equal(expired.status, 403);
      assert.match(expired.body, /approval_required/);
    } finally {
      await shortTtlBroker.close();
    }
  });

  it("rejects route closed during body wait race", async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    broker.issueApproval(route.localPath, {
      sessionId: "session-a",
      turnId: "turn-1",
      stepIndex: 1,
      serverName: "synthetic_a",
      toolName: "probe_read",
      arguments: { tag: "SAFE_A" },
    });
    broker.pauseAfterBodyMs = 50;
    const inFlight = postMcp(
      route.localUrl,
      "tools/call",
      { name: "probe_read", arguments: { tag: "SAFE_A" } },
      77,
      hubSessionHeaders(hub)
    );
    await new Promise((r) => setTimeout(r, 5));
    broker.deactivateRoute(route.localPath);
    const result = await inFlight;
    assert.equal(result.status, 404);
    assert.match(result.body, /route_inactive/);
    broker.pauseAfterBodyMs = 0;
  });

  it("rejects upstream credentials and streams basic SSE", async () => {
    assert.throws(
      () =>
        broker.registerTurnRoute({
          upstreamUrl: "http://user:pass@127.0.0.1:9/mcp",
          upstreamHeaders: {},
          sessionId: "session-a",
          serverName: "synthetic_a",
          turnId: "turn-1",
        }),
      (err: unknown) => err instanceof LiveMcpBrokerError
    );

    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    broker.setUpstreamFetch(async () =>
      new Response('data: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"other_tool"}]}}\r\n\r\n' +
        'data: {"jsonrpc":"2.0","id":55,\r\ndata: "result":{"tools":[{"name":"sse_tool"}]}}\r\n\r\n', {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    );
    const sse = await postMcp(route.localUrl, "tools/list", {}, 55, hubSessionHeaders(hub));
    assert.equal(sse.status, 200);
    assert.match(sse.body, /^data:/);
    assert.equal(broker.hasTool(route.localPath, "other_tool"), false);
    assert.equal(broker.hasTool(route.localPath, "sse_tool"), true);
    broker.deactivateRoute(route.localPath);
    assert.equal(broker.hasTool(route.localPath, "sse_tool"), false);
  });

  it("delivers SSE before EOF and closes the response when upstream fails", { timeout: 4000 }, async () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    const hub = await openHubRoute(route.localUrl, route);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    broker.setUpstreamFetch(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        controller.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n'));
      },
    }), { headers: { "content-type": "text/event-stream" } }));

    const response = await fetch(route.localUrl, {
      method: "POST",
      headers: { "content-type": "application/json", ...hubSessionHeaders(hub) },
      body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 2, params: {} }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    assert.match(new TextDecoder().decode(chunk.value), /notifications\/progress/);
    stream.error(new Error("synthetic upstream stream failure"));
    assert.equal((await reader.read()).done, true);
  });

  it("throws typed broker error on bad approval binding", () => {
    const route = broker.registerTurnRoute({
      upstreamUrl: upstream.url,
      upstreamHeaders: {},
      sessionId: "session-a",
      serverName: "synthetic_a",
      turnId: "turn-1",
    });
    assert.throws(
      () =>
        broker.issueApproval(route.localPath, {
          sessionId: "other",
          turnId: "turn-1",
          stepIndex: 1,
          serverName: "synthetic_a",
          toolName: "probe_read",
          arguments: {},
        }),
      (err: unknown) => err instanceof LiveMcpBrokerError && err.code === "approval_mismatch"
    );
  });
});
