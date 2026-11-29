import crypto from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { cwdToWorkspaceUri } from "./liveWire.js";
import type {
  HubLocalProject,
  HubProjectRpcClient,
  ProjectEnvironmentConfig,
  StartCascadeHubRequest,
  StartCascadeHubResult,
} from "./types.js";
import {
  HUB_PROJECT_BACKEND_LOCAL,
  LiveMcpProjectError,
  type CreateProjectHubRequest,
  type DeleteProjectHubRequest,
} from "./types.js";

export { LiveMcpProjectError } from "./types.js";

const CONFIG_DIR_MODE = 0o700;
const CONFIG_FILE_MODE = 0o600;
const MCP_CONFIG_RELATIVE = [".agents", "mcp_config.json"] as const;

/** Hub-visible loopback MCP record — upstream headers belong to the broker, not this file. */
export interface LiveMcpLoopbackServerRecord {
  serverUrl: string;
  enabledTools?: string[];
  tools?: Record<string, { eager?: boolean }>;
}

export interface LiveMcpConfigDocument {
  mcpServers: Record<string, LiveMcpLoopbackServerRecord>;
}

export interface LiveMcpOwnedProjectState {
  projectId: string;
  workspaceCwd: string;
  workspaceUri: string;
  configRootPath: string;
  configRootUri: string;
  startCascadeCommitted: boolean;
  lastProposedCascadeId?: string;
  conversationId?: string;
  expectedProject: HubLocalProject;
}

interface OwnedProjectCleanupRecord {
  projectId: string;
  configRootPath: string;
  workspaceUri: string;
}

export interface LiveMcpPendingDetachRecord extends OwnedProjectCleanupRecord {
  conversationId?: string;
  unopenedProject?: HubLocalProject;
}

export interface LiveMcpProjectHub extends HubProjectRpcClient {
  startCascade(req: StartCascadeHubRequest): Promise<StartCascadeHubResult>;
}

function isLoopbackHttpUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return ["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname);
}

export function assertLoopbackMcpServers(servers: LiveMcpLoopbackServerRecord[]): void {
  for (const server of servers) {
    const record = server as LiveMcpLoopbackServerRecord & { headers?: unknown };
    if (record.headers !== undefined) {
      throw new LiveMcpProjectError(
        "upstream_headers_forbidden",
        "mcp_config must not store upstream headers; broker owns headers locally"
      );
    }
    if (!isLoopbackHttpUrl(server.serverUrl)) {
      throw new LiveMcpProjectError(
        "non_loopback_mcp_url",
        "MCP serverUrl must be loopback HTTP(S)"
      );
    }
  }
}

function isPathInsideWorkspace(workspaceCwd: string, targetPath: string): boolean {
  const path = relative(workspaceCwd, targetPath);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

async function assertConfigParentOutsideWorkspace(
  workspaceCwd: string,
  configParentDir?: string
): Promise<string> {
  const base = configParentDir ?? tmpdir();
  let resolvedParent: string;
  try {
    resolvedParent = await realpath(base);
  } catch {
    throw new LiveMcpProjectError("invalid_cwd", "config parent directory is not available");
  }
  if (isPathInsideWorkspace(workspaceCwd, resolvedParent)) {
    throw new LiveMcpProjectError(
      "config_parent_inside_cwd",
      "owned MCP config must not live under the workspace cwd"
    );
  }
  return resolvedParent;
}

async function assertConfigRootOutsideWorkspace(
  workspaceCwd: string,
  configRootPath: string
): Promise<void> {
  let canonical: string;
  try {
    canonical = await realpath(configRootPath);
  } catch {
    throw new LiveMcpProjectError("invalid_cwd", "owned config root is not available");
  }
  if (isPathInsideWorkspace(workspaceCwd, canonical)) {
    await bestEffortLocalCleanup(configRootPath);
    throw new LiveMcpProjectError(
      "config_parent_inside_cwd",
      "owned MCP config must not live under the workspace cwd"
    );
  }
}

async function resolveCanonicalCwd(cwd: string): Promise<string> {
  try {
    return await realpath(cwd);
  } catch {
    throw new LiveMcpProjectError("invalid_cwd", `workspace cwd is not available: ${cwd}`);
  }
}

export async function writeMcpConfigAtomically(
  configRootPath: string,
  document: LiveMcpConfigDocument
): Promise<string> {
  const agentsDir = join(configRootPath, MCP_CONFIG_RELATIVE[0]);
  await mkdir(agentsDir, { recursive: true, mode: CONFIG_DIR_MODE });
  await chmod(agentsDir, CONFIG_DIR_MODE);
  const configPath = join(agentsDir, MCP_CONFIG_RELATIVE[1]);
  const tempPath = join(agentsDir, `.mcp_config.${crypto.randomUUID()}.tmp`);
  const body = `${JSON.stringify(document)}\n`;
  try {
    await writeFile(tempPath, body, { mode: CONFIG_FILE_MODE, encoding: "utf8" });
    await rename(tempPath, configPath);
    await chmod(configPath, CONFIG_FILE_MODE);
  } catch (err) {
    await rm(tempPath, { force: true });
    await bestEffortLocalCleanup(configRootPath);
    throw new LiveMcpProjectError("config_write_failed", "failed to write mcp_config.json", {
      cause: err,
    });
  }
  return configPath;
}

function buildProjectResourceUris(workspaceUri: string, configRootUri: string): string[] {
  return [workspaceUri, configRootUri];
}

export function assertProjectResourceOrder(
  resources: Array<{ folderUri: string }>,
  workspaceUri: string,
  configRootUri: string
): void {
  if (resources.length !== 2) {
    throw new LiveMcpProjectError(
      "resource_order",
      `expected two project resources, got ${resources.length}`
    );
  }
  if (resources[0]?.folderUri !== workspaceUri || resources[1]?.folderUri !== configRootUri) {
    throw new LiveMcpProjectError(
      "resource_order",
      "project resources must be [workspaceUri, configRootUri]"
    );
  }
}

export async function createOwnedConfigRoot(parentDir?: string): Promise<string> {
  const base = parentDir ?? tmpdir();
  const root = await mkdtemp(join(base, "agy-acp-mcp-config-"));
  await chmod(root, CONFIG_DIR_MODE);
  return root;
}

export class LiveMcpOwnedProject {
  readonly state: LiveMcpOwnedProjectState;

  private constructor(state: LiveMcpOwnedProjectState) {
    this.state = state;
  }

  static async prepare(options: {
    workspaceCwd: string;
    label: string;
    mcpDocument: LiveMcpConfigDocument;
    configParentDir?: string;
    projectId?: string;
    hub: HubProjectRpcClient;
    cleanup?: LiveMcpProjectCleanupQueue;
  }): Promise<LiveMcpOwnedProject> {
    const workspaceCwd = await resolveCanonicalCwd(options.workspaceCwd);
    const workspaceUri = cwdToWorkspaceUri(workspaceCwd);
    assertLoopbackMcpServers(Object.values(options.mcpDocument.mcpServers));
    const configParent = await assertConfigParentOutsideWorkspace(workspaceCwd, options.configParentDir);

    const configRootPath = await createOwnedConfigRoot(configParent);
    await assertConfigRootOutsideWorkspace(workspaceCwd, configRootPath);
    const configRootUri = cwdToWorkspaceUri(configRootPath);
    try {
      await writeMcpConfigAtomically(configRootPath, options.mcpDocument);
    } catch (err) {
      await bestEffortLocalCleanup(configRootPath);
      throw err;
    }

    const projectId = options.projectId ?? crypto.randomUUID();
    const project: HubLocalProject = {
      id: projectId,
      name: `agy ACP owned project ${options.label}`,
      backendType: HUB_PROJECT_BACKEND_LOCAL,
      projectResources: {
        resources: buildProjectResourceUris(workspaceUri, configRootUri).map((folderUri) => ({
          folderUri,
        })),
      },
    };

    const createReq: CreateProjectHubRequest = {
      backend: HUB_PROJECT_BACKEND_LOCAL,
      project,
    };
    const rollback = () => rollbackUnopened(options.hub, {
      projectId, configRootPath, workspaceUri, unopenedProject: project,
    }, options.cleanup);

    try {
      await options.hub.createProject(createReq);
    } catch (err) {
      await rollback();
      throw new LiveMcpProjectError("create_project_failed", "CreateProject rejected", {
        cause: err,
      });
    }

    let loaded: { project?: HubLocalProject };
    try {
      loaded = await options.hub.readProject(projectId);
    } catch (err) {
      await rollback();
      throw new LiveMcpProjectError("read_project_mismatch", "ReadProject failed after create", {
        cause: err,
      });
    }

    const resources = loaded.project?.projectResources?.resources;
    if (loaded.project?.id !== projectId || !resources) {
      await rollback();
      throw new LiveMcpProjectError("read_project_mismatch", "ReadProject returned unexpected project");
    }

    try {
      assertProjectResourceOrder(resources, workspaceUri, configRootUri);
    } catch (err) {
      await rollback();
      throw err;
    }

    return new LiveMcpOwnedProject({
      projectId,
      workspaceCwd,
      workspaceUri,
      configRootPath,
      configRootUri,
      startCascadeCommitted: false,
      expectedProject: project,
    });
  }

  projectEnvConfig(): ProjectEnvironmentConfig {
    return {
      projectId: this.state.projectId,
      defaultProjectEnvironment: {},
    };
  }

  async startCascade(
    hub: LiveMcpProjectHub,
    options?: { proposedCascadeId?: string; requestedModel?: string; mcpTag?: string }
  ): Promise<StartCascadeHubResult> {
    const proposedCascadeId = options?.proposedCascadeId ?? crypto.randomUUID();
    this.state.lastProposedCascadeId = proposedCascadeId;
    this.state.startCascadeCommitted = true;
    const started = await hub.startCascade({
      proposedCascadeId,
      projectEnvConfig: this.projectEnvConfig(),
      requestedModel: options?.requestedModel,
      mcpTag: options?.mcpTag,
    });
    this.state.conversationId = started.conversationId;
    return started;
  }

  /** Pre-open failure — DeleteProject plus remove the owned config root. */
  async rollbackBeforeOpen(hub: HubProjectRpcClient, queue?: LiveMcpProjectCleanupQueue): Promise<void> {
    if (this.state.startCascadeCommitted) {
      throw new LiveMcpProjectError(
        "delete_after_start_forbidden",
        "cannot DeleteProject after StartCascade was attempted; detach config root only"
      );
    }
    await rollbackUnopened(hub, {
      projectId: this.state.projectId,
      configRootPath: this.state.configRootPath,
      workspaceUri: this.state.workspaceUri,
      unopenedProject: this.state.expectedProject,
    }, queue);
  }

  /**
   * Post-open cleanup — UpdateProject keeps only the workspace root, then delete owned config dir.
   * DeleteProject is intentionally not used so cascade history remains reachable.
   */
  async detachOwnedConfigRoot(
    hub: HubProjectRpcClient,
    queue?: LiveMcpProjectCleanupQueue
  ): Promise<void> {
    try {
      let existing: { project?: HubLocalProject };
      try {
        existing = await hub.readProject(this.state.projectId);
      } catch (err) {
        throw new LiveMcpProjectError("update_project_failed", "ReadProject before detach failed", {
          cause: err,
        });
      }
      const project = existing.project;
      if (!project || project.id !== this.state.projectId) {
        throw new LiveMcpProjectError("read_project_mismatch", "project missing before detach");
      }

      const remaining = (project.projectResources?.resources ?? []).filter(
        (resource) => resource.folderUri !== this.state.configRootUri
      );
      if (remaining.length !== 1 || remaining[0]?.folderUri !== this.state.workspaceUri) {
        throw new LiveMcpProjectError(
          "resource_order",
          "unexpected project roots before detach"
        );
      }

      const updated: HubLocalProject = {
        ...project,
        projectResources: { resources: remaining },
      };

      try {
        await hub.updateProject({ project: updated });
      } catch (err) {
        throw new LiveMcpProjectError("update_project_failed", "UpdateProject detach failed", {
          cause: err,
        });
      }

      const confirmed = await hub.readProject(this.state.projectId);
      if (!readProjectConfirmsDetach(confirmed.project, this.state)) {
        throw new LiveMcpProjectError("read_project_mismatch", "ReadProject after detach mismatch");
      }

      await localCleanupConfigRoot(this.state.configRootPath);
    } catch (err) {
      await bestEffortLocalCleanup(this.state.configRootPath);
      queue?.remember({
        projectId: this.state.projectId,
        configRootPath: this.state.configRootPath,
        workspaceUri: this.state.workspaceUri,
        conversationId: this.state.conversationId ?? this.state.lastProposedCascadeId,
      });
      throw err;
    }
  }

  async localCleanupConfigRootOnly(): Promise<void> {
    await localCleanupConfigRoot(this.state.configRootPath);
  }
}

async function bestEffortLocalCleanup(configRootPath: string): Promise<void> {
  try {
    await rm(configRootPath, { recursive: true, force: true });
  } catch {
    /* retry path may run again */
  }
}

async function localCleanupConfigRoot(configRootPath: string): Promise<void> {
  try {
    await rm(configRootPath, { recursive: true, force: true });
  } catch (err) {
    throw new LiveMcpProjectError("local_cleanup_failed", "failed to remove owned config root", {
      cause: err,
    });
  }
}

function readProjectConfirmsDetach(
  project: HubLocalProject | undefined,
  state: Pick<LiveMcpOwnedProjectState, "projectId" | "workspaceUri">
): boolean {
  return (
    project?.id === state.projectId &&
    project.projectResources?.resources?.length === 1 &&
    project.projectResources.resources[0]?.folderUri === state.workspaceUri
  );
}

async function removeUnopenedProject(
  hub: HubProjectRpcClient,
  expected: HubLocalProject
): Promise<void> {
  let project: HubLocalProject | undefined;
  try {
    ({ project } = await hub.readProject(expected.id));
  } catch (error) {
    if ((error as { statusCode?: number } | null)?.statusCode === 404) return;
    throw error;
  }
  if (project?.id !== expected.id || project.name !== expected.name ||
      project.backendType !== expected.backendType) {
    throw new LiveMcpProjectError("read_project_mismatch", "cannot verify unopened project ownership");
  }
  const expectedResources = expected.projectResources.resources;
  assertProjectResourceOrder(project.projectResources?.resources ?? [],
    expectedResources[0]!.folderUri, expectedResources[1]!.folderUri);
  const deleteReq: DeleteProjectHubRequest = { id: expected.id, backend: HUB_PROJECT_BACKEND_LOCAL };
  await hub.deleteProject(deleteReq);
}

async function rollbackUnopened(
  hub: HubProjectRpcClient,
  record: LiveMcpPendingDetachRecord & { unopenedProject: HubLocalProject },
  queue?: LiveMcpProjectCleanupQueue
): Promise<void> {
  const outcomes = await Promise.allSettled([
    localCleanupConfigRoot(record.configRootPath),
    removeUnopenedProject(hub, record.unopenedProject),
  ]);
  const failed = outcomes.find((result) => result.status === "rejected");
  if (failed) {
    if (!queue) throw failed.reason;
    queue.remember(record);
  }
}

export class LiveMcpProjectCleanupQueue {
  readonly #pending = new Map<string, LiveMcpPendingDetachRecord>();
  readonly #retrying = new Set<string>();

  remember(record: LiveMcpPendingDetachRecord): void {
    this.#pending.set(record.projectId, record);
  }

  forget(projectId: string): void {
    this.#pending.delete(projectId);
  }

  snapshot(): LiveMcpPendingDetachRecord[] {
    return [...this.#pending.values()];
  }

  async retryDetachedRoots(
    hub: HubProjectRpcClient,
    canRetry: (record: LiveMcpPendingDetachRecord) => Promise<boolean>
  ): Promise<void> {
    for (const record of this.#pending.values()) {
      if (this.#retrying.has(record.projectId)) continue;
      this.#retrying.add(record.projectId);
      try {
        if (!(await canRetry(record))) continue;
        if (record.unopenedProject) {
          await removeUnopenedProject(hub, record.unopenedProject);
          await localCleanupConfigRoot(record.configRootPath);
          if (this.#pending.get(record.projectId) === record) this.forget(record.projectId);
          continue;
        }
        const existing = await hub.readProject(record.projectId);
        const project = existing.project;
        if (!project || project.id !== record.projectId) {
          continue;
        }

        const configUri = cwdToWorkspaceUri(record.configRootPath);
        const resources = project.projectResources?.resources ?? [];
        const alreadyDetached =
          resources.length === 1 && resources[0]?.folderUri === record.workspaceUri;

        if (!alreadyDetached) {
          const remaining = resources.filter((resource) => resource.folderUri !== configUri);
          if (remaining.length !== 1 || remaining[0]?.folderUri !== record.workspaceUri) {
            continue;
          }
          await hub.updateProject({
            project: { ...project, projectResources: { resources: remaining } },
          });
          const confirmed = await hub.readProject(record.projectId);
          if (!readProjectConfirmsDetach(confirmed.project, record)) {
            continue;
          }
        }

        await localCleanupConfigRoot(record.configRootPath);
        if (this.#pending.get(record.projectId) === record) this.forget(record.projectId);
      } catch {
        /* keep for a later hub reconnect */
      } finally {
        this.#retrying.delete(record.projectId);
      }
    }
  }
}

/**
 * Harness helper: prepare document from broker-supplied loopback targets without writing upstream headers.
 */
export function buildLoopbackMcpConfig(
  servers: Record<string, { serverUrl: string; enabledTools: string[] }>
): LiveMcpConfigDocument {
  const mcpServers: LiveMcpConfigDocument["mcpServers"] = {};
  for (const [name, value] of Object.entries(servers)) {
    mcpServers[name] = {
      serverUrl: value.serverUrl,
      enabledTools: value.enabledTools,
      tools: Object.fromEntries(
        value.enabledTools.map((tool) => [tool, { eager: true }])
      ),
    };
  }
  assertLoopbackMcpServers(Object.values(mcpServers));
  return { mcpServers };
}

/** Next-turn config swap — atomic replacement of the owned mcp_config.json. */
export async function rotateOwnedMcpConfigAtomically(
  configRootPath: string,
  document: LiveMcpConfigDocument
): Promise<void> {
  assertLoopbackMcpServers(Object.values(document.mcpServers));
  await writeMcpConfigAtomically(configRootPath, document);
}

/** Test helper: detect writes into client workspace (must stay absent on shared cwd). */
export async function workspaceHasAgentsMcpConfig(workspaceCwd: string): Promise<boolean> {
  const path = join(workspaceCwd, ...MCP_CONFIG_RELATIVE);
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

export function fileUriToPath(uri: string): string {
  if (!uri.startsWith("file:")) {
    throw new LiveMcpProjectError("invalid_cwd", "expected a file URI");
  }
  return fileURLToPath(uri);
}

export function parentDirForFixture(configRootPath: string): string {
  return dirname(configRootPath);
}
