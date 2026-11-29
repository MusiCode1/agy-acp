import crypto from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { HubStateUpdate, SyntheticPermissionRequest } from "../types.js";
import {
  HUB_SERVICE,
  SYNTHETIC_HUB_HEADER,
  SYNTHETIC_HUB_PROTOCOL,
  type HubWireCancel,
  type HubWireData,
  type HubWireEnd,
  type HubWireStart,
  parseHubWireMessage,
} from "../wire.js";

type ConversationState = {
  conversationId: string;
  mcpTag?: string;
  cwd?: string;
  subscription?: { streamId: string; socket: WebSocket };
  turn: { id?: string; permission?: SyntheticPermissionRequest; remaining?: number } | undefined;
};

/**
 * WebSocket fixture — speaks measured start/data/end/cancel over /connect-websocket.
 */
export type StartCascadeFixtureMode = "normal" | "empty" | "omit";

export class SyntheticHubFixtureServer {
  #http: HttpServer | null = null;
  #wss: WebSocketServer | null = null;
  #sockets = new Set<WebSocket>();
  #conversations = new Map<string, ConversationState>();
  #sendEarlyUpdates = false;
  #startCascadeMode: StartCascadeFixtureMode = "normal";
  #sendDelayMs = 0;
  #permissionsForNextTurn = 0;
  #failSendFor = new Set<string>();
  #rejectedCancellations = new Map<string, Pick<HubWireEnd, "status" | "statusCode" | "error">>();

  enableEarlyUpdates(): void {
    this.#sendEarlyUpdates = true;
  }

  requestPermissionForNextTurn(count = 1): void {
    this.#permissionsForNextTurn = count;
  }

  setSendDelayMs(ms: number): void {
    this.#sendDelayMs = ms;
  }

  failSendUserMessageFor(conversationId: string): void {
    this.#failSendFor.add(conversationId);
  }

  rejectCancellationFor(
    conversationId: string,
    terminal: Pick<HubWireEnd, "status" | "statusCode" | "error">
  ): void {
    this.#rejectedCancellations.set(conversationId, terminal);
  }

  setStartCascadeResponseMode(mode: StartCascadeFixtureMode): void {
    this.#startCascadeMode = mode;
  }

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
      this.#sockets.add(ws);
      ws.on("close", () => {
        this.#sockets.delete(ws);
        for (const conv of this.#conversations.values()) {
          if (conv.subscription?.socket === ws) conv.subscription = undefined;
        }
      });
      ws.on("message", (data) => {
        const msg = parseHubWireMessage(data.toString());
        if (msg?.type === "start") this.#onStart(ws, msg);
        if (msg?.type === "cancel") {
          for (const conv of this.#conversations.values()) {
            if (conv.subscription?.socket === ws && conv.subscription.streamId === msg.streamId) {
              conv.subscription = undefined;
              this.#replyEnd(ws, msg.streamId, 200);
              break;
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => this.#http!.listen(port, "127.0.0.1", resolve));
    const addr = this.#http!.address() as AddressInfo;
    const url = `ws://127.0.0.1:${addr.port}/connect-websocket`;
    return { port: addr.port, url };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.#wss?.close(() => resolve()));
    await new Promise<void>((resolve) => this.#http?.close(() => resolve()));
    this.#wss = null;
    this.#http = null;
    this.#conversations.clear();
    this.#sockets.clear();
  }

  openConnectionCount(): number {
    return this.#sockets.size;
  }

  async waitForConnectionsClosed(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.#sockets.size === 0) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`fixture still has ${this.#sockets.size} open WebSocket connection(s)`);
  }

  mcpTagFor(conversationId: string): string | undefined {
    return this.#conversations.get(conversationId)?.mcpTag;
  }

  #onStart(ws: WebSocket, msg: HubWireStart): void {
    const procedure = msg.procedure.replace(
      /^\/exa\.language_server_pb\.LanguageServerService\//,
      `${HUB_SERVICE}/`
    );
    if (procedure === `${HUB_SERVICE}/GetAuthStatus`) {
      this.#replyData(ws, msg.streamId, { authResult: { hasValidAuth: true } });
      this.#replyEnd(ws, msg.streamId, 200);
      return;
    }
    if (procedure === `${HUB_SERVICE}/StartCascade`) {
      this.#handleStartCascade(ws, msg);
      return;
    }
    if (procedure === `${HUB_SERVICE}/SendUserCascadeMessage`) {
      void this.#handleSendMessage(ws, msg);
      return;
    }
    if (procedure === `${HUB_SERVICE}/StreamAgentStateUpdates`) {
      this.#handleStreamSubscribe(ws, msg);
      return;
    }
    if (procedure === `${HUB_SERVICE}/CancelCascadeInvocation`) {
      this.#handleCancelCascade(ws, msg);
      return;
    }
    if (procedure === `${HUB_SERVICE}/SyntheticPermissionResult`) {
      this.#handlePermissionResult(ws, msg);
      return;
    }
    this.#replyEnd(ws, msg.streamId, 404);
  }

  #handlePermissionResult(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as SyntheticPermissionRequest & {
      conversationId: string;
      allowed: boolean;
    };
    const conv = this.#conversations.get(body.conversationId);
    const request = conv?.turn?.permission;
    if (!conv || !request || request.requestId !== body.requestId || request.turnId !== body.turnId) {
      this.#replyEnd(ws, msg.streamId, 404);
      return;
    }
    this.#replyEnd(ws, msg.streamId, 200);
    const turn = conv.turn;
    const streamId = conv.subscription?.streamId;
    if (body.allowed && turn?.remaining && streamId) {
      turn.remaining--;
      this.#requestPermission(ws, conv, body.turnId, streamId);
      return;
    }
    conv.turn = undefined;
    if (streamId) {
      this.#pushUpdate(ws, streamId, conv.conversationId,
        "CASCADE_RUN_STATUS_IDLE", true, body.allowed ? "allowed" : "denied", body.turnId);
    }
  }

  #requestPermission(
    ws: WebSocket,
    conversation: ConversationState,
    turnId: string,
    streamId: string
  ): void {
    const permission = { turnId, requestId: crypto.randomUUID() };
    if (!conversation.turn) return;
    conversation.turn.permission = permission;
    const update = this.#makeUpdate(conversation.conversationId, "CASCADE_RUN_STATUS_RUNNING", false);
    update.syntheticTurnId = turnId;
    update.syntheticPermission = permission;
    this.#replyData(ws, streamId, { update });
  }

  #handleStartCascade(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as {
      cascadeId?: string;
      workspaceUris?: string[];
      __harness?: { mcpTag?: string };
    };
    const conversationId = crypto.randomUUID();
    this.#conversations.set(conversationId, {
      conversationId,
      mcpTag: body.__harness?.mcpTag,
      cwd: body.workspaceUris?.[0],
      turn: undefined,
    });
    if (this.#sendEarlyUpdates) {
      this.#pushUpdate(ws, crypto.randomUUID(), conversationId,
        "CASCADE_RUN_STATUS_RUNNING", false, "unregistered stream");
    }
    if (this.#startCascadeMode === "empty") {
      this.#replyData(ws, msg.streamId, { cascadeId: "" });
    } else if (this.#startCascadeMode === "omit") {
      /* no data frame */
    } else {
      this.#replyData(ws, msg.streamId, { cascadeId: conversationId });
    }
    this.#replyEnd(ws, msg.streamId, 200);
  }

  async #handleSendMessage(ws: WebSocket, msg: HubWireStart): Promise<void> {
    const body = msg.payload as {
      cascadeId: string;
      items?: Array<{ text: string }>;
      syntheticTurnId?: string;
    };
    const conv = this.#conversations.get(body.cascadeId);
    if (!conv || this.#failSendFor.has(body.cascadeId)) {
      this.#replyEnd(ws, msg.streamId, conv ? 500 : 404);
      return;
    }
    const turn: NonNullable<ConversationState["turn"]> = { id: body.syntheticTurnId };
    conv.turn = turn;
    const streamId = conv.subscription?.streamId;
    if (this.#permissionsForNextTurn > 0 && streamId && turn.id) {
      turn.remaining = this.#permissionsForNextTurn - 1;
      this.#permissionsForNextTurn = 0;
      this.#replyEnd(ws, msg.streamId, 200);
      this.#requestPermission(ws, conv, turn.id, streamId);
      return;
    }

    const text = body.items?.map((i) => i.text).join("\n") ?? "";
    if (this.#sendDelayMs > 0) await this.#delay(this.#sendDelayMs);
    if (conv.turn === turn && streamId) {
      this.#pushUpdate(ws, streamId, conv.conversationId, "CASCADE_RUN_STATUS_RUNNING", false, text, turn.id);
      await this.#delay(5);
      if (conv.turn === turn) {
        this.#pushUpdate(ws, streamId, conv.conversationId, "CASCADE_RUN_STATUS_IDLE", true, undefined, turn.id);
      }
    }
    if (conv.turn === turn) conv.turn = undefined;
    this.#replyEnd(ws, msg.streamId, 200);
  }

  #handleStreamSubscribe(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as { conversationId: string; subscriberId: string };
    const conv = this.#conversations.get(body.conversationId);
    if (!conv) {
      this.#replyEnd(ws, msg.streamId, 404);
      return;
    }
    if (conv.subscription) {
      this.#replyEnd(conv.subscription.socket, conv.subscription.streamId, 200);
    }
    conv.subscription = { socket: ws, streamId: msg.streamId };
    if (this.#sendEarlyUpdates) {
      this.#pushUpdate(ws, msg.streamId, body.conversationId,
        "CASCADE_RUN_STATUS_RUNNING", false, "registered stream");
    }
  }

  #handleCancelCascade(ws: WebSocket, msg: HubWireStart): void {
    const body = msg.payload as { cascadeId: string };
    const rejection = this.#rejectedCancellations.get(body.cascadeId);
    if (rejection) {
      const end: HubWireEnd = { type: "end", streamId: msg.streamId, ...rejection };
      ws.send(JSON.stringify(end));
      return;
    }
    const conv = this.#conversations.get(body.cascadeId);
    if (conv) conv.turn = undefined;
    this.#replyData(ws, msg.streamId, {});
    this.#replyEnd(ws, msg.streamId, 200);
  }

  #pushUpdate(
    ws: WebSocket,
    streamId: string,
    conversationId: string,
    status: string,
    fullyIdle: boolean,
    text?: string,
    turnId?: string
  ): void {
    const update = this.#makeUpdate(conversationId, status, fullyIdle, text);
    update.syntheticTurnId = turnId;
    this.#replyData(ws, streamId, { update });
  }

  #makeUpdate(
    conversationId: string,
    status: string,
    fullyIdle: boolean,
    text?: string
  ): HubStateUpdate {
    const conv = this.#conversations.get(conversationId);
    const chunk =
      text !== undefined
        ? `synthetic:${conv?.mcpTag ?? "default"}:${text}`
        : undefined;
    const update: HubStateUpdate = {
      conversationId,
      trajectoryId: crypto.randomUUID(),
      status,
      fullyIdle,
    };
    if (chunk) {
      update.mainTrajectoryUpdate = {
        stepsUpdate: {
          indices: [0],
          steps: [
            {
              type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
              status: "CORTEX_STEP_STATUS_DONE",
              metadata: { createdAt: new Date().toISOString() },
              plannerResponse: { modifiedResponse: chunk, messageId: crypto.randomUUID() },
            },
          ],
          totalLength: 1,
          pageBounds: { startIndex: 0 },
        },
      };
    }
    return update;
  }

  #replyData(ws: WebSocket, streamId: string, payload: unknown): void {
    const data: HubWireData = { type: "data", streamId, payload };
    ws.send(JSON.stringify(data));
  }

  #replyEnd(ws: WebSocket, streamId: string, status: number): void {
    const end: HubWireEnd = { type: "end", streamId, status };
    ws.send(JSON.stringify(end));
  }

  #delay(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
}
