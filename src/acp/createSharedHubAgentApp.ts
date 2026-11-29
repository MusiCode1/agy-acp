import crypto from "node:crypto";
import {
  agent,
  methods,
  RequestError,
  type AgentContext,
  type PromptResponse,
} from "@agentclientprotocol/sdk";
import type { HubBackend, SyntheticPermissionRequest } from "../hub/types.js";
import { WebSocketHubBackend } from "../hub/WebSocketHubBackend.js";
import { expireLiveCancelIdle, SharedHubSessionRegistry, type SharedHubSessionRecord } from "./SharedHubSessionRegistry.js";
import { dispatchHubUpdate } from "./hubUpdateToAcp.js";

const VERIFIED_PROTOCOL = 1;
const PERMISSION_TIMEOUT_MS = 30_000;
const LIVE_CANCEL_IDLE_TIMEOUT_MS = 5_000;

function buildInitializeResponse() {
  return {
    protocolVersion: VERIFIED_PROTOCOL,
    agentInfo: { name: "agy-acp-shared-hub", version: "0.1.0-experimental" },
    agentCapabilities: {
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: {},
      sessionCapabilities: {
        close: {},
      },
    },
  };
}

function mcpTagFromServers(
  servers: Array<{ name?: string; type?: string; [k: string]: unknown }>
): string {
  return servers.map((s) => `${s.name ?? "anon"}:${s.type ?? "?"}`).join("|");
}

function hubConnected(hub: HubBackend): boolean {
  if (hub instanceof WebSocketHubBackend) return hub.client.connected;
  return true;
}

export function createSharedHubAgentApp(
  hub: HubBackend,
  {
    permissionTimeoutMs = PERMISSION_TIMEOUT_MS,
    liveWorkspaceGuard,
  }: {
    permissionTimeoutMs?: number;
    liveWorkspaceGuard?: (cwd: string) => Promise<string>;
  } = {}
) {
  const registry = new SharedHubSessionRegistry();
  let hubReady = false;
  let connectionCtx: AgentContext | undefined;
  let reconnecting: Promise<void> | null = null;

  let disposed = false;

  function settle(
    session: SharedHubSessionRecord,
    result: PromptResponse | Error
  ): void {
    const turn = session.activePrompt;
    if (!turn || turn.settled) return;
    turn.settled = true;
    turn.abort.abort();
    session.turnInProgress = false;
    if (result instanceof Error) turn.reject(result);
    else turn.resolve(result);
  }

  function cancelTurn(session: SharedHubSessionRecord): Promise<void> {
    const turn = session.activePrompt;
    if (!turn) return hub.cancelCascadeTurn(session.conversationId);
    if (!turn.cancellation) {
      if (hub.mode === "live") {
        session.waitingForLiveIdle = true;
        session.liveCancelIdleDeadline = performance.now() + LIVE_CANCEL_IDLE_TIMEOUT_MS;
        turn.liveCancelIdle = new AbortController();
      }
      turn.cancellation = hub.cancelCascadeTurn(session.conversationId);
    }
    return turn.cancellation;
  }

  async function handlePermission(
    session: SharedHubSessionRecord,
    ctx: AgentContext,
    request: SyntheticPermissionRequest
  ): Promise<void> {
    const turn = session.activePrompt;
    if (
      !turn || turn.settled || turn.id !== request.turnId ||
      typeof request.requestId !== "string" || !request.requestId ||
      turn.permissionRequestIds.has(request.requestId)
    ) return;
    turn.permissionRequestIds.add(request.requestId);
    const deadline = AbortSignal.timeout(permissionTimeoutMs);
    try {
      const result = await ctx.request(methods.client.session.requestPermission, {
        sessionId: session.acpSessionId,
        toolCall: {
          toolCallId: request.requestId,
          status: "pending",
          title: "Synthetic hub permission",
          kind: "other",
        },
        options: [
          { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject-once", kind: "reject_once", name: "Reject" },
        ],
      }, {
        cancellationSignal: AbortSignal.any([turn.abort.signal, deadline]),
        stopWaitingOnCancel: true,
      });
      if (session.activePrompt !== turn || turn.settled || turn.cancellation) return;
      const allowed = result.outcome.outcome === "selected" && result.outcome.optionId === "allow-once";
      await hub.resolveSyntheticPermission(session.conversationId, request, allowed);
    } catch {
      if (session.activePrompt !== turn || turn.settled || turn.cancellation) return;
      const reason = deadline.aborted ? "permission_timeout" : "permission_failed";
      let turnState = "cancelled";
      try {
        await cancelTurn(session);
      } catch {
        turnState = "unknown";
        session.turnStateUnknown = true;
      }
      if (session.activePrompt === turn) {
        settle(session, RequestError.internalError({ reason, turnState }));
      }
    }
  }

  const failActivePrompts = (err: Error) => {
    for (const session of registry.allOpen()) settle(session, err);
  };

  const resubscribeAll = async () => {
    for (const session of registry.allOpen()) {
      const sub = await hub.subscribeUpdates({
        conversationId: session.conversationId,
        subscriberId: session.subscriberId,
      });
      session.streamId = sub.streamId;
    }
  };

  const reconnectOnce = async (): Promise<void> => {
    if (disposed) throw RequestError.internalError({ reason: "hub_closed" });
    if (reconnecting) return reconnecting;
    reconnecting = (async () => {
      hubReady = false;
      await hub.reconnect();
      if (disposed) return hub.close();
      await resubscribeAll();
      hubReady = true;
    })().finally(() => {
      reconnecting = null;
    });
    return reconnecting;
  };

  const unsubHub = hub.onUpdate((conversationId, update, meta) => {
    const session = registry.getByConversation(conversationId);
    if (!session) return;
    if (session.streamId && session.streamId !== meta.streamId) return;
    const ctx = session.acpCtx ?? connectionCtx;
    if (!ctx) return;
    const turn = session.activePrompt;
    if (update.syntheticTurnId && turn?.id !== update.syntheticTurnId) return;
    if (hub.mode === "live" && update.syntheticPermission) return;
    const operation = update.syntheticPermission
      ? handlePermission(session, ctx, update.syntheticPermission)
      : dispatchHubUpdate(ctx, session, update, hub.mode);
    void operation.catch(() => {
      if (session.activePrompt === turn) {
        settle(session, RequestError.internalError({ reason: "hub_update_failed" }));
      }
    });
  });

  const unsubDisc = hub.onDisconnect(() => {
    if (hub.mode === "live") {
      for (const session of registry.allOpen()) {
        if (session.turnInProgress) session.waitingForLiveIdle = true;
      }
    }
    failActivePrompts(
      RequestError.internalError({
        reason: "hub_disconnected",
        detail: "hub websocket closed while turn state unknown",
      })
    );
    void reconnectOnce().catch(() => { hubReady = false; });
  });

  let teardownPromise: Promise<void> | undefined;
  const teardown = () => {
    if (teardownPromise) return teardownPromise;
    disposed = true;
    unsubHub();
    unsubDisc();
    teardownPromise = (async () => {
      const sessions = registry.allOpen();
      const cancels = sessions
        .filter((session) => session.turnInProgress)
        .map((session) => cancelTurn(session));
      failActivePrompts(RequestError.requestCancelled(undefined, "ACP connection closed"));
      await Promise.allSettled(cancels);
      await Promise.allSettled(sessions.flatMap((session) => {
        registry.close(session.acpSessionId);
        return session.streamId ? [hub.cancelStream(session.streamId)] : [];
      }));
      await hub.close();
    })();
    return teardownPromise;
  };

  let app = agent({ name: "agy-acp-shared-hub" })
    .onConnect((conn) => {
      connectionCtx = conn.client;
      conn.signal.addEventListener("abort", () => {
        void teardown().catch(() => {});
      }, { once: true });
    })
    .onRequest(methods.agent.initialize, async () => {
      if (!hubReady) {
        await hub.connect();
        hubReady = true;
      } else if (!hubConnected(hub)) {
        await reconnectOnce();
      }
      return buildInitializeResponse();
    });

  app = denyUnsupportedSessionMethods(app);

  app = app
    .onRequest(methods.agent.session.new, async (ctx) => {
      let cwd = ctx.params.cwd;
      if (hub.mode === "live") {
        if (!liveWorkspaceGuard) {
          throw RequestError.invalidParams({ reason: "live_workspace_guard_required" });
        }
        try {
          cwd = await liveWorkspaceGuard(cwd);
        } catch {
          throw RequestError.invalidParams({ reason: "outside_live_probe_workspace" });
        }
      }
      if (!hubReady || !hubConnected(hub)) {
        await reconnectOnce();
      } else if (reconnecting) {
        await reconnecting;
      }
      if (ctx.params.mcpServers?.length && hub.mode === "live") {
        throw RequestError.invalidParams({
          reason: "mcp_servers_not_verified",
          detail: "live shared hub MCP is unproven — omit mcpServers",
        });
      }

      const acpSessionId = crypto.randomUUID();
      const mcpTag = mcpTagFromServers(ctx.params.mcpServers ?? []);
      const started = await hub.startCascade({
        workspaceUris: [cwd],
        mcpTag: mcpTag || `cwd:${ctx.params.cwd}`,
      });

      const session = registry.registerNew({
        acpSessionId,
        conversationId: started.conversationId,
        cwd,
        mcpTag,
      });
      session.acpCtx = ctx.client;

      try {
        const sub = await hub.subscribeUpdates({
          conversationId: started.conversationId,
          subscriberId: session.subscriberId,
        });
        session.streamId = sub.streamId;
      } catch (error) {
        registry.close(acpSessionId);
        throw error;
      }

      return { sessionId: acpSessionId };
    })
    .onRequest(methods.agent.session.prompt, async (ctx) => {
      const session = registry.getByAcp(ctx.params.sessionId);
      if (!session) throw RequestError.sessionNotFound(ctx.params.sessionId);

      const blocks = ctx.params.prompt ?? [];
      const unsupported = blocks.filter((b) => b.type !== "text").map((b) => b.type);
      if (blocks.length === 0) {
        throw RequestError.invalidParams({ reason: "empty_prompt" });
      }
      if (unsupported.length > 0) {
        throw RequestError.invalidParams({
          reason: "unsupported_prompt_content",
          types: unsupported,
        });
      }

      if (session.activePrompt && !session.activePrompt.settled) {
        throw RequestError.invalidParams({
          reason: "prompt_in_progress",
          sessionId: session.acpSessionId,
        });
      }

      const text = blocks.map((block) => (block as { text: string }).text).join("\n");
      if (reconnecting) await reconnecting;
      else if (!hubReady || !hubConnected(hub)) await reconnectOnce();

      if (!registry.getByAcp(session.acpSessionId)) {
        throw RequestError.sessionNotFound(session.acpSessionId);
      }
      if (session.activePrompt && !session.activePrompt.settled) {
        throw RequestError.invalidParams({ reason: "prompt_in_progress" });
      }
      if (!session.streamId) {
        throw RequestError.internalError({ reason: "subscription_missing" });
      }

      expireLiveCancelIdle(session);
      if (session.turnStateUnknown || session.waitingForLiveIdle) {
        throw RequestError.internalError({ reason: "hub_turn_state_unknown" });
      }
      session.acpCtx = ctx.client;
      const turnId = crypto.randomUUID();
      try {
        return await new Promise<PromptResponse>((resolve, reject) => {
          session.activePrompt = {
            id: turnId,
            liveStartStep: hub.mode === "live" ? session.liveStepCount ?? 0 : undefined,
            permissionRequestIds: new Set(),
            abort: new AbortController(),
            settled: false,
            resolve,
            reject,
          };
          session.turnInProgress = true;
          void hub.sendUserMessage({ conversationId: session.conversationId, text, turnId }).catch(() => {
            const active = session.activePrompt;
            if (active?.id === turnId && !active.cancellation) {
              settle(session, RequestError.internalError({ reason: "hub_send_failed" }));
            }
          });
        });
      } finally {
        if (session.activePrompt?.id === turnId) session.activePrompt = undefined;
      }
    })
    .onNotification(methods.agent.session.cancel, async (ctx) => {
      const session = registry.getByAcp(ctx.params.sessionId);
      if (!session) return;
      const turn = session.activePrompt;
      if (!turn || !session.turnInProgress || turn.cancellation) return;
      try {
        await cancelTurn(session);

        const deadline = session.liveCancelIdleDeadline;
        if (turn.liveCancelIdle && deadline !== undefined && !turn.settled) {
          const remaining = Math.max(0, Math.ceil(deadline - performance.now()));
          const ready = AbortSignal.any([turn.liveCancelIdle.signal, turn.abort.signal]);
          if (!ready.aborted) {
            await new Promise<void>((resolve) => {
              const finish = () => {
                clearTimeout(timer);
                ready.removeEventListener("abort", finish);
                resolve();
              };
              const timer = setTimeout(finish, remaining);
              ready.addEventListener("abort", finish, { once: true });
            });
          }
        }

        if (session.activePrompt !== turn || turn.settled) return;
        expireLiveCancelIdle(session);
        if (session.turnStateUnknown) {
          settle(session, RequestError.internalError({
            reason: "hub_cancel_idle_timeout",
            turnState: "unknown",
          }));
        } else {
          settle(session, { stopReason: "cancelled" });
        }
      } catch {
        if (session.activePrompt === turn) {
          session.turnStateUnknown = true;
          settle(session, RequestError.internalError({ reason: "hub_cancel_failed", turnState: "unknown" }));
        }
      }
    })
    .onRequest(methods.agent.session.close, async (ctx) => {
      const existing = registry.getByAcp(ctx.params.sessionId);
      if (!existing) {
        return {};
      }
      expireLiveCancelIdle(existing);
      registry.close(ctx.params.sessionId);

      try {
        if (existing.turnInProgress || existing.turnStateUnknown) await cancelTurn(existing);
        settle(existing, { stopReason: "cancelled" });
      } catch {
        const error = RequestError.internalError({ reason: "hub_cancel_failed", turnState: "unknown" });
        settle(existing, error);
        throw error;
      } finally {
        if (existing.streamId) await hub.cancelStream(existing.streamId);
      }
      return {};
    });

  return {
    app,
    registry,
    teardown,
    reconnectOnce,
    hub,
  };
}

function denyUnsupportedSessionMethods(app: ReturnType<typeof agent>) {
  const deny = (name: string) => {
    throw RequestError.methodNotFound(name);
  };
  return app
    .onRequest(methods.agent.session.load, () => deny("session/load"))
    .onRequest(methods.agent.session.list, () => deny("session/list"))
    .onRequest(methods.agent.session.resume, () => deny("session/resume"))
    .onRequest(methods.agent.session.delete, () => deny("session/delete"));
}