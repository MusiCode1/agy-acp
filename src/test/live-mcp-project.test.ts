import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, before, after } from "node:test";
import { WebSocketHubBackend } from "../hub/WebSocketHubBackend.js";
import {
  LiveMcpOwnedProject,
  LiveMcpProjectCleanupQueue,
  LiveMcpProjectError,
  buildLoopbackMcpConfig,
  rotateOwnedMcpConfigAtomically,
  workspaceHasAgentsMcpConfig,
  writeMcpConfigAtomically,
} from "../hub/LiveMcpProject.js";
import { assertStartCascadeRouting, cwdToWorkspaceUri } from "../hub/liveWire.js";
import { SharedHubWebSocketClient } from "../hub/SharedHubWebSocketClient.js";
import { SyntheticHubProjectFixtureServer } from "./live-mcp-project-fixture.js";
import type { HubLocalProject, HubProjectRpcClient } from "../hub/types.js";

describe("live MCP owned project infrastructure", () => {
  let fixture: SyntheticHubProjectFixtureServer;
  let hubUrl: string;

  before(async () => {
    fixture = new SyntheticHubProjectFixtureServer();
    const info = await fixture.listen(0);
    hubUrl = info.url;
  });

  after(async () => {
    await fixture.close();
  });

  it("rejects StartCascade routing conflict (workspaceUris XOR projectEnvConfig)", () => {
    assert.throws(
      () =>
        assertStartCascadeRouting({
          workspaceUris: ["/tmp/a"],
          projectEnvConfig: { projectId: "00000000-0000-4000-8000-000000000001" },
        }),
      (err: unknown) => err instanceof LiveMcpProjectError && err.code === "start_cascade_routing_conflict"
    );
    assert.equal(assertStartCascadeRouting({ workspaceUris: ["/tmp/a"] }), "workspace");
    assert.equal(
      assertStartCascadeRouting({ projectEnvConfig: { projectId: "x" } }),
      "project"
    );
  });

  it("rejects non-loopback MCP URLs before writing config", () => {
    assert.throws(
      () =>
        buildLoopbackMcpConfig({
          remote: { serverUrl: "http://example.com/mcp", enabledTools: ["t"] },
        }),
      (err: unknown) => err instanceof LiveMcpProjectError && err.code === "non_loopback_mcp_url"
    );
  });

  it("rejects config parent inside workspace cwd", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "agy-parent-in-cwd-"));
    const cwd = join(scratch, "workspace");
    await mkdir(cwd, { recursive: true });
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    const doc = buildLoopbackMcpConfig({
      s: { serverUrl: "http://127.0.0.1:9/x", enabledTools: ["probe"] },
    });
    try {
      await assert.rejects(
        () =>
          LiveMcpOwnedProject.prepare({
            workspaceCwd: cwd,
            label: "bad-parent",
            mcpDocument: doc,
            configParentDir: cwd,
            hub,
          }),
        (err: unknown) =>
          err instanceof LiveMcpProjectError && err.code === "config_parent_inside_cwd"
      );
      assert.equal(await workspaceHasAgentsMcpConfig(cwd), false);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("writes mcp_config.json with 0700 dir and 0600 file", async () => {
    const root = await mkdtemp(join(tmpdir(), "agy-mcp-mode-"));
    try {
      const doc = buildLoopbackMcpConfig({
        s: { serverUrl: "http://127.0.0.1:9/a", enabledTools: ["probe"] },
      });
      const configPath = await writeMcpConfigAtomically(root, doc);
      const agentsStat = await stat(join(root, ".agents"));
      const fileStat = await stat(configPath);
      assert.equal(agentsStat.mode & 0o777, 0o700);
      assert.equal(fileStat.mode & 0o777, 0o600);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("two owned projects on shared cwd with separate config roots", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "agy-shared-cwd-"));
    const sharedCwd = join(scratch, "shared-cwd");
    await mkdir(sharedCwd, { recursive: true });

    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    await hub.connect();

    const mkServers = (tag: string) =>
      buildLoopbackMcpConfig({
        [`synthetic_${tag}`]: {
          serverUrl: `http://127.0.0.1:9/${tag}`,
          enabledTools: [`probe_read_${tag}`],
        },
      });

    try {
      const projectA = await LiveMcpOwnedProject.prepare({
        workspaceCwd: sharedCwd,
        label: "A",
        mcpDocument: mkServers("a"),
        configParentDir: scratch,
        hub,
      });
      const projectB = await LiveMcpOwnedProject.prepare({
        workspaceCwd: sharedCwd,
        label: "B",
        mcpDocument: mkServers("b"),
        configParentDir: scratch,
        hub,
      });

      assert.notEqual(projectA.state.projectId, projectB.state.projectId);
      assert.notEqual(projectA.state.configRootPath, projectB.state.configRootPath);

      const noWriteInCwd = await workspaceHasAgentsMcpConfig(sharedCwd);
      assert.equal(noWriteInCwd, false);

      const proposed = crypto.randomUUID();
      const openedA = await projectA.startCascade(hub, { proposedCascadeId: proposed });
      const openedB = await projectB.startCascade(hub);
      assert.notEqual(openedA.conversationId, openedB.conversationId);
      assert.equal(openedA.proposedCascadeId, proposed);
      assert.equal(projectA.state.lastProposedCascadeId, proposed);

      await projectA.detachOwnedConfigRoot(hub);
      await projectB.detachOwnedConfigRoot(hub);
    } finally {
      await hub.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("rollback path deletes project before StartCascade; detach preserves history", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "agy-rollback-"));
    const cwd = join(scratch, "workspace");
    await mkdir(cwd, { recursive: true });
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    await hub.connect();
    const doc = buildLoopbackMcpConfig({
      s: { serverUrl: "http://127.0.0.1:9/x", enabledTools: ["probe"] },
    });

    let prepared: LiveMcpOwnedProject | undefined;
    try {
      prepared = await LiveMcpOwnedProject.prepare({
        workspaceCwd: cwd,
        label: "rollback",
        mcpDocument: doc,
        configParentDir: scratch,
        hub,
      });
      const configPath = prepared.state.configRootPath;
      await prepared.rollbackBeforeOpen(hub);
      await assert.rejects(() => hub.readProject(prepared!.state.projectId), /rejected/);
      let missing = false;
      try {
        await stat(configPath);
      } catch {
        missing = true;
      }
      assert.equal(missing, true);

      const kept = await LiveMcpOwnedProject.prepare({
        workspaceCwd: cwd,
        label: "detach",
        mcpDocument: doc,
        configParentDir: scratch,
        hub,
      });
      const cascade = await kept.startCascade(hub);
      await assert.rejects(
        () => kept.rollbackBeforeOpen(hub),
        (err: unknown) =>
          err instanceof LiveMcpProjectError && err.code === "delete_after_start_forbidden"
      );
      const before = await hub.readProject(kept.state.projectId);
      assert.equal(before.project?.projectResources?.resources?.length, 2);

      await kept.detachOwnedConfigRoot(hub);
      const after = await hub.readProject(kept.state.projectId);
      assert.equal(after.project?.projectResources?.resources?.length, 1);

      const client = new SharedHubWebSocketClient({ url: hubUrl, mode: "synthetic" });
      await client.connect();
      try {
        const trajectory = (await client.getCascadeTrajectory(cascade.conversationId)) as {
          trajectory?: { steps?: Array<{ plannerResponse?: { modifiedResponse?: string } }> };
        };
        const marker = trajectory.trajectory?.steps?.[0]?.plannerResponse?.modifiedResponse;
        assert.equal(marker, "OWNED_PROJECT_HISTORY");
      } finally {
        await client.close();
      }

      assert.notEqual(cascade.conversationId, "");
    } finally {
      await hub.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("rejects the filesystem root as a workspace before allocating or registering MCP config", async () => {
    const configParentDir = await mkdtemp(join(tmpdir(), "agy-root-workspace-"));
    let creates = 0;
    const hub: HubProjectRpcClient = {
      createProject: async () => { creates++; return {}; },
      readProject: async () => ({}),
      updateProject: async () => ({}),
      deleteProject: async () => ({}),
    };
    try {
      await assert.rejects(LiveMcpOwnedProject.prepare({
        workspaceCwd: "/", configParentDir, label: "root", mcpDocument: { mcpServers: {} }, hub,
      }), { code: "config_parent_inside_cwd" });
      assert.equal(creates, 0);
      assert.deepEqual(await readdir(configParentDir), []);
    } finally {
      await rm(configParentDir, { recursive: true, force: true });
    }
  });

  it("reconciles a lost create response without deleting an unverified project", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "agy-lost-create-"));
    const cwd = join(scratch, "workspace");
    await mkdir(cwd);
    let saved: HubLocalProject | undefined;
    let disconnected = true;
    let showForeign = false;
    let deletes = 0;
    const hub: HubProjectRpcClient = {
      createProject: async ({ project }) => { saved = project; throw new Error("reply lost"); },
      readProject: async (id) => {
        if (disconnected) throw new Error("disconnected");
        assert.equal(id, saved?.id);
        return { project: showForeign && saved ? { ...saved, name: "foreign" } : saved };
      },
      updateProject: async () => { throw new Error("unexpected update"); },
      deleteProject: async ({ id }) => { assert.equal(id, saved?.id); deletes++; return {}; },
    };
    const queue = new LiveMcpProjectCleanupQueue();
    try {
      await assert.rejects(LiveMcpOwnedProject.prepare({
        workspaceCwd: cwd, configParentDir: scratch, label: "lost", mcpDocument: { mcpServers: {} },
        hub, cleanup: queue,
      }), { code: "create_project_failed" });
      assert.equal(queue.snapshot()[0]?.projectId, saved?.id);
      assert.deepEqual(await readdir(scratch), ["workspace"]);
      assert.equal(deletes, 0);

      disconnected = false;
      showForeign = true;
      await queue.retryDetachedRoots(hub, async () => true);
      assert.equal(deletes, 0);
      assert.equal(queue.snapshot().length, 1);
      showForeign = false;
      await queue.retryDetachedRoots(hub, async () => true);
      assert.equal(deletes, 1);
      assert.equal(queue.snapshot().length, 0);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("atomic config rotation for a later turn", async () => {
    const root = await mkdtemp(join(tmpdir(), "agy-rotate-"));
    const first = buildLoopbackMcpConfig({
      a: { serverUrl: "http://127.0.0.1:9/a", enabledTools: ["one"] },
    });
    const second = buildLoopbackMcpConfig({
      b: { serverUrl: "http://127.0.0.1:9/b", enabledTools: ["two"] },
    });
    try {
      await writeMcpConfigAtomically(root, first);
      await rotateOwnedMcpConfigAtomically(root, second);
      const noCwdLeak = await workspaceHasAgentsMcpConfig(join(root, ".."));
      assert.equal(noCwdLeak, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleanup queue retries detach after synthetic disconnect", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "agy-queue-"));
    const cwd = join(scratch, "ws");
    await mkdir(cwd, { recursive: true });
    const hub = new WebSocketHubBackend({ url: hubUrl, mode: "synthetic" });
    await hub.connect();
    const queue = new LiveMcpProjectCleanupQueue();
    const doc = buildLoopbackMcpConfig({
      s: { serverUrl: "http://127.0.0.1:9/q", enabledTools: ["probe"] },
    });

    try {
      const owned = await LiveMcpOwnedProject.prepare({
        workspaceCwd: cwd,
        label: "queue",
        mcpDocument: doc,
        configParentDir: scratch,
        hub,
      });
      await owned.startCascade(hub);
      queue.remember({
        projectId: owned.state.projectId,
        configRootPath: owned.state.configRootPath,
        workspaceUri: owned.state.workspaceUri,
      });
      await queue.retryDetachedRoots(hub, async () => false);
      assert.equal(queue.snapshot().length, 1);
      const active = await hub.readProject(owned.state.projectId);
      assert.equal(active.project?.projectResources?.resources?.length, 2);
      await queue.retryDetachedRoots(hub, async () => true);
      assert.equal(queue.snapshot().length, 0);
      const after = await hub.readProject(owned.state.projectId);
      assert.equal(after.project?.projectResources?.resources?.length, 1);

      const blocker = join(scratch, "blocker");
      await writeFile(blocker, "");
      queue.remember({
        projectId: owned.state.projectId,
        configRootPath: join(blocker, "owned"),
        workspaceUri: cwdToWorkspaceUri(cwd),
      });
      await queue.retryDetachedRoots(hub, async () => true);
      assert.equal(queue.snapshot().length, 1);
      await rm(blocker);
      await queue.retryDetachedRoots(hub, async () => true);
      assert.equal(queue.snapshot().length, 0);

      const stale = new LiveMcpProjectCleanupQueue();
      stale.remember({
        projectId: crypto.randomUUID(),
        configRootPath: join(scratch, "missing"),
        workspaceUri: cwdToWorkspaceUri(cwd),
      });
      await stale.retryDetachedRoots(hub, async () => true);
      assert.equal(stale.snapshot().length, 1);
    } finally {
      await hub.close();
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
