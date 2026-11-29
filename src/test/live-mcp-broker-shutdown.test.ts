import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { it } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { LiveMcpHttpBroker } from "../hub/LiveMcpHttpBroker.js";

function registerFixture(broker: LiveMcpHttpBroker, upstreamUrl: string) {
  return broker.registerTurnRoute({
    upstreamUrl,
    upstreamHeaders: {},
    sessionId: "synthetic-session",
    turnId: "synthetic-turn",
    serverName: "synthetic",
  });
}

it("closes the listener with an MCP request still waiting for its body", async () => {
  const broker = new LiveMcpHttpBroker();
  const { port } = await broker.listen();
  const route = registerFixture(broker, "http://127.0.0.1:1/mcp");
  const socket = connect(port, "127.0.0.1");
  let closing: Promise<void> | undefined;
  try {
    await once(socket, "connect");
    socket.write(
      "POST " + new URL(route.localUrl).pathname + " HTTP/1.1\r\n" +
      "Host: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{"
    );
    await wait(30);
    closing = broker.close();
    assert.equal(await Promise.race([closing.then(() => true), wait(600, false)]), true);
  } finally {
    socket.destroy();
    await (closing ?? broker.close());
  }
});

it("cancels the upstream SSE response when the broker shuts down", async () => {
  let finishFixture!: () => void;
  const closedUpstream = new Promise<void>((resolve) => { finishFixture = resolve; });
  const fixture = createServer((req, res) => {
    req.resume();
    req.once("end", () => {
      res.once("close", finishFixture);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n');
    });
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const broker = new LiveMcpHttpBroker();
  let closing: Promise<void> | undefined;
  try {
    await broker.listen();
    const { port } = fixture.address() as AddressInfo;
    const route = registerFixture(broker, `http://127.0.0.1:${port}/mcp`);
    const response = await fetch(route.localUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" },
      }),
    });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    try {
      const first = await reader.read();
      assert.match(Buffer.from(first.value!).toString(), /notifications\/progress/);
      closing = broker.close();
      const allClosed = Promise.all([closing, closedUpstream]).then(() => true);
      assert.equal(await Promise.race([allClosed, wait(750, false)]), true);
    } finally {
      await reader.cancel().catch(() => {});
    }
  } finally {
    fixture.closeAllConnections();
    fixture.close();
    await (closing ?? broker.close());
  }
});
