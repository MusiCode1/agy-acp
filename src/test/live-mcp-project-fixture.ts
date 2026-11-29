import crypto from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import {
  HUB_SERVICE,
  SYNTHETIC_HUB_HEADER,
  SYNTHETIC_HUB_PROTOCOL,
  type HubWireData,
  type HubWireEnd,
  type HubWireStart,
  parseHubWireMessage,
} from "../hub/wire.js";
import type { HubLocalProject } from "../hub/types.js";
import { HUB_PROJECT_BACKEND_LOCAL } from "../hub/types.js";

type StoredProject = {
  project: HubLocalProject;
  started: boolean;
};

type StoredConversation = {
  projectId?: string;
  historyMarker?: string;
};

/**
 * Minimal hub fixture for owned local project RPC shapes (no live hub, no secrets).
 */
export class SyntheticHubProjectFixtureServer {
  #http: HttpServer | null = null;
  #wss: WebSocketServer | null = null;
  #projects = new Map<string, StoredProject>();
  #conversations = new Map<string, StoredConversation>();

  async listen(port = 0): Promise<{ port: number; url: string }> {
    this.#http = createServer();
    this.#wss = new WebSocketServer({
      server: this.#http,
      path: "/connect-websocket",
      handleProtocols: (protocols) =>
        protocols.has(SYNTHETIC_HUB_PROTOCOL) ? SYNTHETIC_HUB_PROTOCOL : false,
    });

    this.#wss.on("headers", (headers) => headers.push(`${SYNTHETIC_HUB_HEADER}: 1`));
    this.#wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        const msg = parseHubWireMessage(data.toString());
        if (msg?.type === "start") this.#onStart(ws, msg);
      });
    });

    await new Promise<void>((resolve) => this.#http!.listen(port, "127.0.0.1", resolve));
    const addr = this.#http!.address() as AddressInfo;
    return { port: addr.port, url: `ws://127.0.0.1:${addr.port}/connect-websocket` };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.#wss?.close(() => resolve()));
    await new Promise<void>((resolve) => this.#http?.close(() => resolve()));
    this.#wss = null;
    this.#http = null;
    this.#projects.clear();
    this.#conversations.clear();
  }

  #onStart(ws: WebSocket, msg: HubWireStart): void {
    const procedure = msg.procedure.replace(
      /^\/exa\.language_server_pb\.LanguageServerService\//,
      `${HUB_SERVICE}/`
    );
    const method = procedure.slice(`${HUB_SERVICE}/`.length);

    if (method === "CreateProject") {
      this.#handleCreate(ws, msg);
      return;
    }
    if (method === "ReadProject") {
      this.#handleRead(ws, msg);
      return;
    }
    if (method === "UpdateProject") {
      this.#handleUpdate(ws, msg);
      return;
    }
    if (method === "DeleteProject") {
      this.#handleDelete(ws, msg);
      return;
    }
    if (method === "StartCascade") {
      this.#handleStartCascade(ws, msg);
      return;
    }
    if (method === "GetCascadeTrajectory") {
      this.#handleGetTrajectory(ws, msg);
      return;
    }

    this.#replyEnd(ws, msg.streamId, 404);
  }

  #handleCreate(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as {
      backend?: string;
      project?: HubLocalProject;
    };
    const project = body.project;
    const id = project?.id;
    const resources = project?.projectResources?.resources;
    if (
      body.backend !== HUB_PROJECT_BACKEND_LOCAL ||
      !id ||
      this.#projects.has(id) ||
      !Array.isArray(resources) ||
      resources.length !== 2 ||
      resources[0]?.folderUri === resources[1]?.folderUri
    ) {
      this.#replyEnd(ws, msg.streamId, 400);
      return;
    }
    this.#projects.set(id, { project: structuredClone(project), started: false });
    this.#replyData(ws, msg.streamId, { project });
    this.#replyEnd(ws, msg.streamId, 200);
  }

  #handleRead(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as { id?: string };
    const stored = body.id ? this.#projects.get(body.id) : undefined;
    if (!stored) {
      this.#replyEnd(ws, msg.streamId, 404);
      return;
    }
    this.#replyData(ws, msg.streamId, { project: stored.project });
    this.#replyEnd(ws, msg.streamId, 200);
  }

  #handleUpdate(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as { project?: HubLocalProject };
    const project = body.project;
    const stored = project?.id ? this.#projects.get(project.id) : undefined;
    const resources = project?.projectResources?.resources;
    if (!stored || !resources || resources.length !== 1) {
      this.#replyEnd(ws, msg.streamId, 400);
      return;
    }
    if (resources[0]?.folderUri !== stored.project.projectResources.resources[0]?.folderUri) {
      this.#replyEnd(ws, msg.streamId, 400);
      return;
    }
    stored.project = structuredClone(project);
    this.#replyData(ws, msg.streamId, { project });
    this.#replyEnd(ws, msg.streamId, 200);
  }

  #handleDelete(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as { id?: string; backend?: string };
    const stored = body.id ? this.#projects.get(body.id) : undefined;
    if (!stored || body.backend !== HUB_PROJECT_BACKEND_LOCAL || stored.started) {
      this.#replyEnd(ws, msg.streamId, 400);
      return;
    }
    this.#projects.delete(body.id!);
    this.#replyData(ws, msg.streamId, {});
    this.#replyEnd(ws, msg.streamId, 200);
  }

  #handleStartCascade(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as {
      cascadeId?: string;
      workspaceUris?: string[];
      projectEnvConfig?: { projectId?: string };
    };
    const projectId = body.projectEnvConfig?.projectId;
    const hasWorkspace = (body.workspaceUris?.length ?? 0) > 0;
    const hasProject = typeof projectId === "string" && projectId.length > 0;
    if (hasWorkspace && hasProject) {
      this.#replyEnd(ws, msg.streamId, 400);
      return;
    }
    if (hasProject) {
      const stored = this.#projects.get(projectId);
      if (!stored) {
        this.#replyEnd(ws, msg.streamId, 404);
        return;
      }
      stored.started = true;
    }
    const conversationId = crypto.randomUUID();
    this.#conversations.set(conversationId, { projectId, historyMarker: "OWNED_PROJECT_HISTORY" });
    this.#replyData(ws, msg.streamId, { cascadeId: conversationId });
    this.#replyEnd(ws, msg.streamId, 200);
  }

  #handleGetTrajectory(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as { cascadeId?: string };
    const conv = body.cascadeId ? this.#conversations.get(body.cascadeId) : undefined;
    if (!conv) {
      this.#replyEnd(ws, msg.streamId, 404);
      return;
    }
    const projectDeleted =
      conv.projectId !== undefined && !this.#projects.has(conv.projectId);
    if (projectDeleted) {
      this.#replyEnd(ws, msg.streamId, 404);
      return;
    }
    this.#replyData(ws, msg.streamId, {
      trajectory: {
        cascadeId: body.cascadeId,
        steps: [{ plannerResponse: { modifiedResponse: conv.historyMarker } }],
      },
    });
    this.#replyEnd(ws, msg.streamId, 200);
  }

  #replyData(ws: WebSocket, streamId: string, payload: unknown): void {
    const data: HubWireData = { type: "data", streamId, payload };
    ws.send(JSON.stringify(data));
  }

  #replyEnd(ws: WebSocket, streamId: string, status: number): void {
    const end: HubWireEnd = { type: "end", streamId, status };
    ws.send(JSON.stringify(end));
  }
}