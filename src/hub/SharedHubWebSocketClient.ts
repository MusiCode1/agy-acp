import crypto from "node:crypto";
import WebSocket from "ws";
import type { CascadeStateUpdate, RawStreamFrame } from "../protocol/messages.js";
import {
  buildLiveSendUserMessagePayload,
  buildLiveStartCascadePayload,
  buildLiveWireHeaders,
  liveProcedure,
  requireLiveCsrfToken,
  resolveLiveModelFromEnv,
} from "./liveWire.js";
import {
  HUB_SERVICE,
  SYNTHETIC_HUB_HEADER,
  SYNTHETIC_HUB_PROTOCOL,
  type HubWireCancel,
  type HubWireData,
  type HubWireEnd,
  type HubWireStart,
  parseHubWireMessage,
} from "./wire.js";
import type {
  CreateProjectHubRequest,
  DeleteProjectHubRequest,
  HubDisconnectHandler,
  HubStreamSubscription,
  HubStateUpdate,
  HubLocalProject,
  LiveMcpPermissionResponse,
  SyntheticPermissionRequest,
  HubUpdateHandler,
  SendCascadeMessageRequest,
  StartCascadeHubRequest,
  StartCascadeHubResult,
  UpdateProjectHubRequest,
} from "./types.js";

const DEFAULT_UNARY_TIMEOUT_MS = 30_000;
const TURN_CANCEL_TIMEOUT_MS = 2_000;

type PendingUnary = {
  procedure: string;
  resolve: (payload: unknown) => void;
  reject: (err: Error) => void;
  lastPayload?: unknown;
  timer: ReturnType<typeof setTimeout>;
};

type ActiveStream = {
  conversationId: string;
  subscriberId: string;
};

/**
 * One WebSocket for all sessions belonging to a synthetic hub fixture.
 */
export class SharedHubWebSocketClient {
  readonly #url: string;
  readonly mode: "live" | "synthetic";
  readonly #unaryTimeoutMs: number;
  readonly #liveHeaders: Record<string, string[]> | null;
  #ws: WebSocket | null = null;
  #epoch = 0;
  #handlers = new Set<HubUpdateHandler>();
  #disconnectHandlers = new Set<HubDisconnectHandler>();
  #pendingUnary = new Map<string, PendingUnary>();
  #activeStreams = new Map<string, ActiveStream>();
  #conversationToStream = new Map<string, string>();

  constructor(options: {
    url: string;
    mode: "live" | "synthetic";
    liveTextProbe?: boolean;
    unaryTimeoutMs?: number;
  }) {
    if (options.mode === "live" && options.liveTextProbe !== true) {
      throw new Error("live shared hub is blocked until independent runtime verification");
    }
    const url = new URL(options.url);
    if (
      url.protocol !== "ws:" ||
      !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash ||
      url.pathname !== "/connect-websocket"
    ) {
      throw new Error(
        options.mode === "synthetic"
          ? "synthetic hub requires a loopback WebSocket fixture"
          : "live text probe requires a loopback hub WebSocket"
      );
    }
    this.#url = url.href;
    this.mode = options.mode;
    this.#unaryTimeoutMs = options.unaryTimeoutMs ?? DEFAULT_UNARY_TIMEOUT_MS;
    this.#liveHeaders =
      options.mode === "live" ? buildLiveWireHeaders(requireLiveCsrfToken()) : null;
  }

  onUpdate(handler: HubUpdateHandler): () => void {
    this.#handlers.add(handler);
    return () => this.#handlers.delete(handler);
  }

  onDisconnect(handler: HubDisconnectHandler): () => void {
    this.#disconnectHandlers.add(handler);
    return () => this.#disconnectHandlers.delete(handler);
  }

  get connected(): boolean {
    return this.#ws?.readyState === WebSocket.OPEN;
  }

  async connect(): Promise<void> {
    if (this.#ws?.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const ws =
        this.mode === "synthetic"
          ? new WebSocket(this.#url, SYNTHETIC_HUB_PROTOCOL, { handshakeTimeout: 5_000 })
          : new WebSocket(this.#url, { handshakeTimeout: 5_000 });
      const epoch = ++this.#epoch;
      if (this.mode === "synthetic") {
        ws.once("upgrade", (response) => {
          if (response.headers[SYNTHETIC_HUB_HEADER] !== "1") {
            reject(new Error("WebSocket peer did not identify as an agy-acp fixture"));
            ws.terminate();
          }
        });
      }
      ws.once("open", () => {
        this.#ws = ws;
        ws.on("message", (data) => {
          if (epoch !== this.#epoch) return;
          this.#onMessage(data.toString());
        });
        ws.on("close", () => {
          if (epoch !== this.#epoch) return;
          this.#rejectAllPending(new Error("hub websocket closed"));
          this.#ws = null;
          this.#emitDisconnect();
        });
        resolve();
      });
      ws.once("error", reject);
    });
    if (this.mode === "live") {
      try {
        const status = await this.#unaryRpc(this.#procedure("GetAuthStatus"), crypto.randomUUID(), {}, 5000) as
          { authResult?: { hasValidAuth?: boolean } };
        if (status.authResult?.hasValidAuth !== true) {
          throw new Error("test hub has no valid account authentication");
        }
      } catch (error) {
        await this.close();
        throw error;
      }
    }
  }

  async reconnect(): Promise<void> {
    await this.close();
    await this.connect();
  }

  async forceDisconnect(): Promise<void> {
    this.#epoch++;
    this.#rejectAllPending(new Error("hub websocket disconnected"));
    try {
      this.#ws?.terminate();
    } catch {
      /* ignore */
    }
    this.#ws = null;
    this.#emitDisconnect();
  }

  async close(): Promise<void> {
    this.#epoch++;
    this.#rejectAllPending(new Error("hub websocket closed by client"));
    try {
      this.#ws?.close();
    } catch {
      /* ignore */
    }
    this.#ws = null;
    this.#pendingUnary.clear();
    this.#activeStreams.clear();
    this.#conversationToStream.clear();
  }

  async startCascade(req: StartCascadeHubRequest): Promise<StartCascadeHubResult> {
    const streamId = crypto.randomUUID();
    const proposedCascadeId = req.proposedCascadeId ?? crypto.randomUUID();
    const payload =
      this.mode === "live"
        ? buildLiveStartCascadePayload({
            proposedCascadeId,
            workspaceUris: req.workspaceUris,
            projectEnvConfig: req.projectEnvConfig,
            requestedModel: req.requestedModel ?? resolveLiveModelFromEnv(),
          })
        : (() => {
            if (req.projectEnvConfig && (req.workspaceUris?.length ?? 0) > 0) {
              throw new Error("StartCascade rejects workspaceUris together with projectEnvConfig");
            }
            const synthetic: Record<string, unknown> = {
              source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
              cascadeId: proposedCascadeId,
              requestedModel: req.requestedModel ?? "MODEL_PLACEHOLDER_M132",
              __harness: req.mcpTag ? { mcpTag: req.mcpTag } : undefined,
            };
            if (req.projectEnvConfig) {
              synthetic.projectEnvConfig = req.projectEnvConfig;
              synthetic.__harness = {
                ...(synthetic.__harness as object | undefined),
                projectId: req.projectEnvConfig.projectId,
              };
            } else {
              synthetic.workspaceUris = req.workspaceUris;
            }
            return synthetic;
          })();
    const result = await this.#unaryRpc(this.#procedure("StartCascade"), streamId, payload);
    const body = result as { cascadeId?: string };
    if (typeof body.cascadeId !== "string" || body.cascadeId.trim() === "") {
      throw new Error("StartCascade response missing non-empty cascadeId");
    }
    return { conversationId: body.cascadeId, proposedCascadeId };
  }

  async createProject(req: CreateProjectHubRequest): Promise<{ project?: HubLocalProject }> {
    const streamId = crypto.randomUUID();
    const result = await this.#unaryRpc(this.#procedure("CreateProject"), streamId, req);
    return (result ?? {}) as { project?: HubLocalProject };
  }

  async readProject(id: string): Promise<{ project?: HubLocalProject }> {
    const streamId = crypto.randomUUID();
    const result = await this.#unaryRpc(this.#procedure("ReadProject"), streamId, { id });
    return (result ?? {}) as { project?: HubLocalProject };
  }

  async updateProject(req: UpdateProjectHubRequest): Promise<{ project?: HubLocalProject }> {
    const streamId = crypto.randomUUID();
    const result = await this.#unaryRpc(this.#procedure("UpdateProject"), streamId, req);
    return (result ?? {}) as { project?: HubLocalProject };
  }

  async deleteProject(req: DeleteProjectHubRequest): Promise<unknown> {
    const streamId = crypto.randomUUID();
    return this.#unaryRpc(this.#procedure("DeleteProject"), streamId, req);
  }

  async getCascadeTrajectory(cascadeId: string): Promise<unknown> {
    const streamId = crypto.randomUUID();
    return this.#unaryRpc(this.#procedure("GetCascadeTrajectory"), streamId, { cascadeId });
  }

  async resolveLiveMcpPermission(response: LiveMcpPermissionResponse): Promise<void> {
    if (this.mode !== "live") throw new Error("live MCP permission requires a live hub");
    await this.#unaryRpc(this.#procedure("HandleCascadeUserInteraction"), crypto.randomUUID(), {
      cascadeId: response.conversationId,
      interaction: {
        trajectoryId: response.trajectoryId,
        stepIndex: response.stepIndex,
        permission: { allow: response.allow, scope: "PERMISSION_SCOPE_ONCE" },
      },
    });
  }

  async sendUserMessage(req: SendCascadeMessageRequest & { text: string }): Promise<void> {
    const streamId = crypto.randomUUID();
    const payload =
      this.mode === "live"
        ? buildLiveSendUserMessagePayload({
            conversationId: req.conversationId,
            text: req.text,
            requestMcpApproval: req.requestMcpApproval,
          })
        : {
            cascadeId: req.conversationId,
            items: [{ text: req.text }],
            syntheticTurnId: req.turnId,
          };
    await this.#unaryRpc(this.#procedure("SendUserCascadeMessage"), streamId, payload);
  }

  async subscribeUpdates(req: {
    conversationId: string;
    subscriberId: string;
  }): Promise<HubStreamSubscription> {
    const existing = this.#conversationToStream.get(req.conversationId);
    if (existing) {
      await this.cancelStream(existing);
    }

    const streamId = crypto.randomUUID();
    const start: HubWireStart = {
      type: "start",
      streamId,
      procedure: this.#procedure("StreamAgentStateUpdates"),
      stream: true,
      headers: this.#streamHeaders(),
      payload: {
        conversationId: req.conversationId,
        subscriberId: req.subscriberId,
        initialStepsPageBounds: { startIndex: -50 },
        initialGeneratorMetadatasPageBounds: { startIndex: -1 },
        initialExecutorMetadatasPageBounds: { endIndexExclusive: 0 },
      },
    };

    // Install routing before any data can arrive on this connection.
    this.#activeStreams.set(streamId, req);
    this.#conversationToStream.set(req.conversationId, streamId);
    try {
      this.#send(start);
    } catch (error) {
      this.#activeStreams.delete(streamId);
      this.#conversationToStream.delete(req.conversationId);
      throw error;
    }

    return { streamId, conversationId: req.conversationId, subscriberId: req.subscriberId };
  }

  async cancelStream(streamId: string): Promise<void> {
    const sub = this.#activeStreams.get(streamId);
    if (!sub) return;
    try {
      const cancel: HubWireCancel = { type: "cancel", streamId };
      this.#send(cancel);
    } catch {
      /* still tear down local state */
    }
    this.#activeStreams.delete(streamId);
    if (sub && this.#conversationToStream.get(sub.conversationId) === streamId) {
      this.#conversationToStream.delete(sub.conversationId);
    }
  }

  async resolveSyntheticPermission(
    conversationId: string,
    request: SyntheticPermissionRequest,
    allowed: boolean
  ): Promise<void> {
    if (this.mode === "live") {
      throw new Error("live hub does not support synthetic permission resolution");
    }
    await this.#unaryRpc(this.#procedure("SyntheticPermissionResult"), crypto.randomUUID(), {
      conversationId,
      ...request,
      allowed,
    });
  }

  async cancelCascadeTurn(conversationId: string): Promise<void> {
    const streamId = crypto.randomUUID();
    await this.#unaryRpc(
      this.#procedure("CancelCascadeInvocation"),
      streamId,
      { cascadeId: conversationId },
      Math.min(this.#unaryTimeoutMs, TURN_CANCEL_TIMEOUT_MS)
    );
  }

  /** @internal regression harness — inject wire JSON as if from socket */
  ingestWireMessageForTests(raw: string): void {
    this.#onMessage(raw);
  }

  #unaryRpc(
    procedure: string,
    streamId: string,
    payload: unknown,
    timeoutMs = this.#unaryTimeoutMs
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingUnary.delete(streamId);
        reject(new Error(`${procedure} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.#pendingUnary.set(streamId, {
        procedure,
        resolve,
        reject,
        timer,
      });

      try {
        const start: HubWireStart = {
          type: "start",
          streamId,
          procedure,
          stream: false,
          headers: this.#streamHeaders(),
          payload,
        };
        this.#send(start);
      } catch (err) {
        clearTimeout(timer);
        this.#pendingUnary.delete(streamId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  #rejectAllPending(err: Error): void {
    for (const p of this.#pendingUnary.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.#pendingUnary.clear();
  }

  #send(msg: HubWireStart | HubWireCancel): void {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) {
      throw new Error("hub websocket not connected");
    }
    this.#ws.send(JSON.stringify(msg));
  }

  #onMessage(raw: string): void {
    const msg = parseHubWireMessage(raw);
    if (!msg || msg.type === "start" || msg.type === "cancel") return;

    if (msg.type === "data") {
      this.#onData(msg);
    } else if (msg.type === "end" || msg.type === "error") {
      this.#onEnd(msg);
    }
  }

  #onData(msg: HubWireData): void {
    const pending = this.#pendingUnary.get(msg.streamId);
    if (pending) {
      pending.lastPayload = msg.payload;
      return;
    }

    const stream = this.#activeStreams.get(msg.streamId);
    if (stream) {
      const update = this.#extractUpdate(msg.payload);
      if (!update) return;
      if (update.conversationId !== stream.conversationId) return;
      this.#emitUpdate(stream.conversationId, update, msg.streamId);
      return;
    }

    // Unknown streamId — drop (no conversationId-only routing).
  }

  #onEnd(msg: HubWireEnd): void {
    const pending = this.#pendingUnary.get(msg.streamId);
    if (pending) {
      clearTimeout(pending.timer);
      this.#pendingUnary.delete(msg.streamId);
      if (msg.type === "error" || msg.error || msg.payload?.error || msg.code ||
          (msg.status !== undefined && msg.status >= 400) ||
          (msg.statusCode !== undefined && msg.statusCode >= 400)) {
        pending.reject(Object.assign(new Error(`${pending.procedure} rejected by hub`), {
          statusCode: msg.statusCode ?? msg.status,
        }));
      } else {
        pending.resolve(pending.lastPayload ?? {});
      }
      return;
    }

    const stream = this.#activeStreams.get(msg.streamId);
    if (stream) {
      this.#activeStreams.delete(msg.streamId);
      if (this.#conversationToStream.get(stream.conversationId) === msg.streamId) {
        this.#conversationToStream.delete(stream.conversationId);
      }
    }
  }

  #extractUpdate(payload: unknown): CascadeStateUpdate | null {
    if (!payload || typeof payload !== "object") return null;
    const wrapped = payload as RawStreamFrame | CascadeStateUpdate;
    if ("update" in wrapped && wrapped.update) {
      return wrapped.update;
    }
    if ("conversationId" in wrapped && typeof (wrapped as CascadeStateUpdate).conversationId === "string") {
      return wrapped as CascadeStateUpdate;
    }
    return null;
  }

  #emitUpdate(conversationId: string, update: HubStateUpdate, streamId: string): void {
    for (const h of this.#handlers) {
      h(conversationId, update, { streamId });
    }
  }

  #emitDisconnect(): void {
    for (const h of this.#disconnectHandlers) {
      h();
    }
  }

  #procedure(method: string): string {
    return this.mode === "live" ? liveProcedure(method) : `${HUB_SERVICE}/${method}`;
  }

  #streamHeaders(): HubWireStart["headers"] {
    if (this.mode === "live" && this.#liveHeaders) {
      return this.#liveHeaders;
    }
    return { "connect-protocol-version": "1" };
  }
}
