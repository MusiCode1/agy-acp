import crypto from "node:crypto";
import WebSocket from "ws";
import type { CascadeStateUpdate, RawStreamFrame } from "../protocol/messages.js";
import {
  HUB_SERVICE,
  SYNTHETIC_HUB_PROTOCOL,
  type HubWireCancel,
  type HubWireData,
  type HubWireEnd,
  type HubWireStart,
  parseHubWireMessage,
} from "./wire.js";
import type {
  HubDisconnectHandler,
  HubStreamSubscription,
  HubStateUpdate,
  SyntheticPermissionRequest,
  HubUpdateHandler,
  SendCascadeMessageRequest,
  StartCascadeHubRequest,
  StartCascadeHubResult,
} from "./types.js";

const EARLY_BUFFER_MAX = 8;
const DEFAULT_UNARY_TIMEOUT_MS = 30_000;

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

type PendingSubscribe = {
  conversationId: string;
  subscriberId: string;
  early: CascadeStateUpdate[];
};

/**
 * One WebSocket for all sessions belonging to a synthetic hub fixture.
 */
export class SharedHubWebSocketClient {
  readonly #url: string;
  readonly mode: "live" | "synthetic";
  readonly #unaryTimeoutMs: number;
  #ws: WebSocket | null = null;
  #epoch = 0;
  #handlers = new Set<HubUpdateHandler>();
  #disconnectHandlers = new Set<HubDisconnectHandler>();
  #pendingUnary = new Map<string, PendingUnary>();
  #activeStreams = new Map<string, ActiveStream>();
  #conversationToStream = new Map<string, string>();
  #pendingSubscribe = new Map<string, PendingSubscribe>();

  constructor(options: {
    url: string;
    mode: "live" | "synthetic";
    unaryTimeoutMs?: number;
  }) {
    if (options.mode !== "synthetic") {
      throw new Error("live shared hub is blocked until independent runtime verification");
    }
    const url = new URL(options.url);
    if (
      url.protocol !== "ws:" ||
      !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash ||
      url.pathname !== "/connect-websocket"
    ) {
      throw new Error("synthetic hub requires a loopback WebSocket fixture");
    }
    this.#url = url.href;
    this.mode = options.mode;
    this.#unaryTimeoutMs = options.unaryTimeoutMs ?? DEFAULT_UNARY_TIMEOUT_MS;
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
      const ws = new WebSocket(this.#url, SYNTHETIC_HUB_PROTOCOL, { handshakeTimeout: 5_000 });
      const epoch = ++this.#epoch;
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
    this.#pendingSubscribe.clear();
  }

  async startCascade(req: StartCascadeHubRequest): Promise<StartCascadeHubResult> {
    const streamId = crypto.randomUUID();
    const payload = {
      source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
      cascadeId: req.proposedCascadeId ?? crypto.randomUUID(),
      requestedModel: req.requestedModel ?? "MODEL_PLACEHOLDER_M132",
      workspaceUris: req.workspaceUris,
      __harness: req.mcpTag ? { mcpTag: req.mcpTag } : undefined,
    };
    const result = await this.#unaryRpc(`${HUB_SERVICE}/StartCascade`, streamId, payload);
    const body = result as { cascadeId?: string };
    if (typeof body.cascadeId !== "string" || body.cascadeId.trim() === "") {
      throw new Error("StartCascade response missing non-empty cascadeId");
    }
    return { conversationId: body.cascadeId };
  }

  async sendUserMessage(req: SendCascadeMessageRequest & { text: string }): Promise<void> {
    const streamId = crypto.randomUUID();
    await this.#unaryRpc(`${HUB_SERVICE}/SendUserCascadeMessage`, streamId, {
      cascadeId: req.conversationId,
      items: [{ text: req.text }],
      syntheticTurnId: req.turnId,
    });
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
    this.#pendingSubscribe.set(streamId, {
      conversationId: req.conversationId,
      subscriberId: req.subscriberId,
      early: [],
    });

    const start: HubWireStart = {
      type: "start",
      streamId,
      procedure: `${HUB_SERVICE}/StreamAgentStateUpdates`,
      stream: true,
      headers: { "connect-protocol-version": "1" },
      payload: {
        conversationId: req.conversationId,
        subscriberId: req.subscriberId,
        initialStepsPageBounds: { startIndex: -50 },
        initialGeneratorMetadatasPageBounds: { startIndex: -1 },
        initialExecutorMetadatasPageBounds: { endIndexExclusive: 0 },
      },
    };

    try {
      this.#send(start);
    } catch (err) {
      this.#pendingSubscribe.delete(streamId);
      throw err;
    }

    this.#activeStreams.set(streamId, {
      conversationId: req.conversationId,
      subscriberId: req.subscriberId,
    });
    this.#conversationToStream.set(req.conversationId, streamId);

    const pending = this.#pendingSubscribe.get(streamId);
    this.#pendingSubscribe.delete(streamId);
    if (pending?.early.length) {
      for (const u of pending.early) {
        if (u.conversationId !== req.conversationId) continue;
        this.#emitUpdate(req.conversationId, u, streamId);
      }
    }

    return { streamId, conversationId: req.conversationId, subscriberId: req.subscriberId };
  }

  async cancelStream(streamId: string): Promise<void> {
    const sub = this.#activeStreams.get(streamId);
    if (!sub && !this.#pendingSubscribe.has(streamId)) return;
    try {
      const cancel: HubWireCancel = { type: "cancel", streamId };
      this.#send(cancel);
    } catch {
      /* still tear down local state */
    }
    this.#activeStreams.delete(streamId);
    this.#pendingSubscribe.delete(streamId);
    if (sub && this.#conversationToStream.get(sub.conversationId) === streamId) {
      this.#conversationToStream.delete(sub.conversationId);
    }
  }

  async resolveSyntheticPermission(
    conversationId: string,
    request: SyntheticPermissionRequest,
    allowed: boolean
  ): Promise<void> {
    await this.#unaryRpc(`${HUB_SERVICE}/SyntheticPermissionResult`, crypto.randomUUID(), {
      conversationId,
      ...request,
      allowed,
    });
  }

  async cancelCascadeTurn(conversationId: string): Promise<void> {
    if (this.mode === "live") {
      throw new Error("CancelCascadeInvocation over hub WebSocket is unverified for live hub");
    }
    const streamId = crypto.randomUUID();
    await this.#unaryRpc(`${HUB_SERVICE}/CancelCascadeInvocation`, streamId, {
      cascadeId: conversationId,
    });
  }

  /** @internal regression harness — inject wire JSON as if from socket */
  ingestWireMessageForTests(raw: string): void {
    this.#onMessage(raw);
  }

  #unaryRpc(procedure: string, streamId: string, payload: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingUnary.delete(streamId);
        reject(new Error(`${procedure} timed out after ${this.#unaryTimeoutMs}ms`));
      }, this.#unaryTimeoutMs);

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
          headers: { "connect-protocol-version": "1" },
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
    } else if (msg.type === "end") {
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

    const sub = this.#pendingSubscribe.get(msg.streamId);
    if (sub) {
      const update = this.#extractUpdate(msg.payload);
      if (!update) return;
      if (update.conversationId !== sub.conversationId) return;
      if (sub.early.length >= EARLY_BUFFER_MAX) return;
      sub.early.push(update);
      return;
    }

    // Unknown streamId — drop (no conversationId-only routing).
  }

  #onEnd(msg: HubWireEnd): void {
    const pending = this.#pendingUnary.get(msg.streamId);
    if (pending) {
      clearTimeout(pending.timer);
      this.#pendingUnary.delete(msg.streamId);
      if (msg.status !== undefined && msg.status >= 400) {
        pending.reject(new Error(`${pending.procedure} failed status=${msg.status}`));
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
    this.#pendingSubscribe.delete(msg.streamId);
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
}