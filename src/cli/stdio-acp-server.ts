#!/usr/bin/env node
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import {
  assertHubModeAllowed,
  createLiveWorkspaceGuard,
  parseSharedHubArgv,
  resolveLiveHubWsUrl,
  resolveSyntheticHubWsUrl,
} from "../acp/config.js";
import { WebSocketHubBackend } from "../hub/WebSocketHubBackend.js";
import { createSharedHubAgentApp } from "../acp/createSharedHubAgentApp.js";

async function main(): Promise<void> {
  const config = parseSharedHubArgv(process.argv.slice(2));
  assertHubModeAllowed(config);

  const liveProbe = config.liveTextProbe;
  const url = liveProbe ? resolveLiveHubWsUrl(config) : resolveSyntheticHubWsUrl(config);

  const hub = new WebSocketHubBackend({
    url,
    mode: liveProbe ? "live" : "synthetic",
    liveTextProbe: liveProbe,
  });

  const liveWorkspaceGuard = liveProbe ? await createLiveWorkspaceGuard() : undefined;
  const { app, teardown } = createSharedHubAgentApp(hub, { liveWorkspaceGuard });

  const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = ndJsonStream(output, input);
  const conn = app.connect(stream);

  const finishOnStdinEnd = () => {
    conn.close();
  };
  process.stdin.once("end", finishOnStdinEnd);
  process.stdin.once("close", finishOnStdinEnd);

  const onSignal = () => {
    void teardown().finally(() => conn.close());
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  await conn.closed;
  await teardown();
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});