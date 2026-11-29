import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { client, methods } from "@agentclientprotocol/sdk";
import { createSharedHubAgentApp } from "../acp/createSharedHubAgentApp.js";
import { LiveMcpHttpBroker } from "../hub/LiveMcpHttpBroker.js";
import type { HubBackend, HubDisconnectHandler, HubLocalProject } from "../hub/types.js";

it("retries an unopened project's rollback when reconnect finished before it was queued", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "agy-acp-project-recovery-"));
  const cwd = join(scratch, "work");
  const configParentDir = join(scratch, "config");
  await Promise.all([mkdir(cwd), mkdir(configParentDir, { mode: 0o700 })]);
  const calls: string[] = [];
  const rollback = new EventEmitter();
  let disconnect!: HubDisconnectHandler;
  let reconnectOnce!: () => Promise<void>;
  let project: HubLocalProject | undefined;
  const hub: HubBackend = {
    mode: "live",
    connect: async () => {},
    reconnect: async () => { calls.push("reconnect"); },
    close: async () => {},
    forceDisconnect: async () => disconnect(),
    onUpdate: () => () => {},
    onDisconnect: (handler) => { disconnect = handler; return () => {}; },
    createProject: async (request) => {
      calls.push("create");
      project = request.project;
      disconnect();
      throw new Error("reply lost across disconnect");
    },
    readProject: async (id) => {
      assert.equal(id, project?.id);
      if (!calls.includes("read failed")) {
        await reconnectOnce();
        calls.push("read failed");
        throw new Error("the original rollback read lost its connection");
      }
      calls.push("read owned");
      return { project };
    },
    deleteProject: async ({ id }) => {
      assert.equal(id, project?.id);
      calls.push("delete");
      rollback.emit("deleted");
      return {};
    },
    updateProject: async () => { assert.fail("unopened project does not need detach"); },
    startCascade: async () => { assert.fail("unopened project must not start a conversation"); },
    sendUserMessage: async () => { assert.fail("unopened project must not receive a turn"); },
    subscribeUpdates: async () => { assert.fail("unopened project must not subscribe"); },
    cancelStream: async () => {},
    resolveSyntheticPermission: async () => {},
    cancelCascadeTurn: async () => {},
  };
  const broker = new LiveMcpHttpBroker();
  const service = createSharedHubAgentApp(hub, {
    liveWorkspaceGuard: async (path) => path,
    liveMcp: { broker, configParentDir },
  });
  reconnectOnce = service.reconnectOnce;
  try {
    await client({ name: "lost-project-recovery" }).connectWith(service.app, async (ctx) => {
      await ctx.request(methods.agent.initialize, { protocolVersion: 1 });
      await assert.rejects(ctx.request(methods.agent.session.new, {
        cwd,
        mcpServers: [{ type: "http", name: "dummy", url: "http://127.0.0.1:1/mcp", headers: [] }],
      }), { data: { reason: "mcp_probe_registration_failed" } });
      if (!calls.includes("delete")) {
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), 2000);
        try {
          await once(rollback, "deleted", { signal: deadline.signal });
        } finally {
          clearTimeout(timer);
        }
      }
      assert.deepEqual(calls, ["create", "reconnect", "read failed", "read owned", "delete"]);
      assert.deepEqual(await readdir(configParentDir), []);
    });
  } finally {
    await service.teardown();
    await rm(scratch, { recursive: true, force: true });
  }
});
