import crypto from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { LiveMcpApproval } from "../acp/liveMcpApproval.js";
import type { LiveMcpHttpBroker } from "./LiveMcpHttpBroker.js";
import {
  type LiveMcpConfigDocument,
  type LiveMcpProjectCleanupQueue,
  type LiveMcpProjectHub,
  LiveMcpOwnedProject,
  rotateOwnedMcpConfigAtomically,
} from "./LiveMcpProject.js";

const inputServers = z.array(z.object({
  type: z.literal("http"),
  name: z.string().min(1),
  url: z.string().min(1),
  headers: z.array(z.object({ name: z.string(), value: z.string() })),
})).min(1);

type HttpServer = {
  name: string;
  url: string;
  headers: Record<string, string>;
};

function parseServers(input: unknown): HttpServer[] {
  const parsed = inputServers.safeParse(input);
  if (!parsed.success) throw new Error("the MCP probe supports HTTP servers only");
  const names = new Set<string>();
  return parsed.data.map((server) => {
    if (names.has(server.name)) throw new Error("duplicate MCP server name");
    names.add(server.name);
    let url: URL;
    let headers: Headers;
    try {
      url = new URL(server.url);
      headers = new Headers(server.headers.map(({ name, value }) => [name, value]));
    } catch {
      throw new Error("invalid MCP server URL or headers");
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.hash
    ) throw new Error("the MCP probe accepts only operator-owned loopback endpoints");
    const registeredHeaders = new Set(server.headers.map(({ name }) => name.toLowerCase()));
    if (registeredHeaders.size !== server.headers.length) throw new Error("duplicate MCP server header");
    return { name: server.name, url: url.href, headers: Object.fromEntries(headers) };
  });
}

export class LiveMcpWorkspaceSession {
  readonly #servers: HttpServer[];
  #activeTurn?: { id: string; paths: Map<string, string> };

  private constructor(
    readonly sessionId: string,
    readonly project: LiveMcpOwnedProject,
    readonly broker: LiveMcpHttpBroker,
    servers: HttpServer[],
  ) {
    this.#servers = servers;
  }

  static async prepare(options: {
    sessionId: string;
    cwd: string;
    servers: unknown;
    configParentDir: string;
    hub: LiveMcpProjectHub;
    broker: LiveMcpHttpBroker;
    cleanup: LiveMcpProjectCleanupQueue;
  }): Promise<LiveMcpWorkspaceSession> {
    const servers = parseServers(options.servers);
    const existingConfig = await lstat(join(options.cwd, ".agents", "mcp_config.json")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw new Error("could not verify MCP probe workspace configuration");
    });
    if (existingConfig) throw new Error("MCP probe workspace already has an MCP configuration");
    const project = await LiveMcpOwnedProject.prepare({
      workspaceCwd: options.cwd,
      label: options.sessionId,
      mcpDocument: { mcpServers: {} },
      configParentDir: options.configParentDir,
      hub: options.hub,
      cleanup: options.cleanup,
    });
    return new LiveMcpWorkspaceSession(options.sessionId, project, options.broker, servers);
  }

  async beginTurn(turnId: string): Promise<ReadonlyMap<string, string>> {
    this.endTurn();
    const paths = new Map<string, string>();
    const names = new Map<string, string>();
    const config: LiveMcpConfigDocument = { mcpServers: {} };
    this.#activeTurn = { id: turnId, paths };
    try {
      for (const server of this.#servers) {
        const alias = `agy_${crypto.randomBytes(8).toString("hex")}`;
        const route = this.broker.registerTurnRoute({
          sessionId: this.sessionId,
          turnId,
          serverName: alias,
          upstreamUrl: server.url,
          upstreamHeaders: server.headers,
        });
        paths.set(alias, route.localPath);
        names.set(alias, server.name);
        config.mcpServers[alias] = { serverUrl: route.localUrl };
      }
      await rotateOwnedMcpConfigAtomically(this.project.state.configRootPath, config);
      if (this.#activeTurn?.id !== turnId) throw new Error("MCP turn stopped during configuration");
      return names;
    } catch (error) {
      if (this.#activeTurn?.id === turnId) this.endTurn();
      throw error;
    }
  }

  grant(turnId: string, approval: LiveMcpApproval): () => void {
    const turn = this.#activeTurn;
    const path = turn?.id === turnId ? turn.paths.get(approval.providerServerName) : undefined;
    if (!path || !this.broker.hasTool(path, approval.toolName)) {
      throw new Error("MCP tool is not available on the active turn");
    }
    const id = this.broker.issueApproval(path, {
      sessionId: this.sessionId,
      turnId,
      stepIndex: approval.stepIndex,
      serverName: approval.providerServerName,
      toolName: approval.toolName,
      arguments: approval.args,
    });
    return () => { this.broker.revokeApproval(id); };
  }

  hasTool(turnId: string, approval: LiveMcpApproval): boolean {
    const turn = this.#activeTurn;
    const path = turn?.id === turnId ? turn.paths.get(approval.providerServerName) : undefined;
    return path !== undefined && this.broker.hasTool(path, approval.toolName);
  }

  endTurn(turnId?: string): void {
    const turn = this.#activeTurn;
    if (!turn || (turnId !== undefined && turn.id !== turnId)) return;
    this.#activeTurn = undefined;
    this.broker.cancelTurn(turn.id);
    for (const path of turn.paths.values()) this.broker.deactivateRoute(path);
  }

  async detach(hub: LiveMcpProjectHub, retry: LiveMcpProjectCleanupQueue): Promise<void> {
    this.endTurn();
    this.broker.closeSession(this.sessionId);
    await this.project.detachOwnedConfigRoot(hub, retry);
  }
}
