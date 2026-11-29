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
import type { LiveMcpHttpBroker } from "../hub/LiveMcpHttpBroker.js";
import { LiveMcpProjectCleanupQueue } from "../hub/LiveMcpProject.js";
import { LiveMcpWorkspaceSession } from "../hub/LiveMcpWorkspaceSession.js";
import { readLiveMcpApprovals, requestLiveMcpApproval, snapshotMatchesLiveMcpApproval } from "./liveMcpApproval.js";
import type { CascadeStateUpdate } from "../protocol/messages.js";

const VERIFIED_PROTOCOL = 1;
const PERMISSION_TIMEOUT_MS = 30_000;
const LIVE_CANCEL_IDLE_TIMEOUT_MS = 5_000;

function buildInitializeResponse(httpMcp = false) {
  return {
    protocolVersion: VERIFIED_PROTOCOL,
    agentInfo: { name: "agy-acp-shared-hub", version: "0.1.0-experimental" },
    agentCapabilities: {
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      mcpCapabilities: httpMcp ? { http: true } : {},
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
    liveMcp,
  }: {
    permissionTimeoutMs?: number;
    liveWorkspaceGuard?: (cwd: string) => Promise<string>;
    liveMcp?: { broker: LiveMcpHttpBroker; configParentDir: string };
  } = {}
) {
  const registry = new SharedHubSessionRegistry();
  const mcpCleanup = new LiveMcpProjectCleanupQueue();
  const closingMcp = new Map<string, SharedHubSessionRecord>();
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
    session.liveMcp?.endTurn();
    if (!turn) return hub.cancelCascadeTurn(session.conversationId);
    if (turn.sent === false) {
      turn.cancellation ??= Promise.resolve();
      return turn.cancellation;
    }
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

  async function handleLivePermissions(
    ctx: AgentContext,
    session: SharedHubSessionRecord,
    update: CascadeStateUpdate,
    streamId: string
  ): Promise<void> {
    const turn = session.activePrompt;
    const workspace = session.liveMcp;
    if (!turn?.mcpServers || !workspace || !hub.getCascadeTrajectory || !hub.resolveLiveMcpPermission) return;
    const isActive = () => session.activePrompt === turn && !session.closed &&
      session.streamId === streamId && !turn.settled && !turn.cancellation;
    if (!isActive()) return;

    const candidates = readLiveMcpApprovals(update, {
      conversationId: session.conversationId,
      trajectoryId: update.trajectoryId,
      firstStepIndex: turn.liveStartStep ?? 0,
      servers: turn.mcpServers,
    }).filter((approval) => {
      if (!workspace.hasTool(turn.id, approval)) return false;
      const key = `mcp:${approval.trajectoryId}:${approval.stepIndex}`;
      if (turn.permissionRequestIds.has(key)) return false;
      turn.permissionRequestIds.add(key);
      return true;
    });
    if (!candidates.length) return;

    turn.activeMcpPermissions = (turn.activeMcpPermissions ?? 0) + candidates.length;
    try {
      const result = await hub.getCascadeTrajectory(session.conversationId);
      if (!isActive()) return;
      if (!candidates.every((approval) => snapshotMatchesLiveMcpApproval(result, approval))) {
        throw new Error("could not verify the MCP permission step");
      }
      await Promise.all(candidates.map((approval) => requestLiveMcpApproval(ctx, approval, {
        sessionId: session.acpSessionId,
        requestId: `mcp:${turn.id}:${approval.stepIndex}`,
        signal: AbortSignal.any([turn.abort.signal, AbortSignal.timeout(permissionTimeoutMs)]),
        isActive,
        issueApproval: () => workspace.grant(turn.id, approval),
        respondToHub: (allow) => hub.resolveLiveMcpPermission!({
          conversationId: session.conversationId,
          trajectoryId: approval.trajectoryId,
          stepIndex: approval.stepIndex,
          allow,
        }),
      })));
    } finally {
      turn.activeMcpPermissions -= candidates.length;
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

  async function readIdleTrajectory(conversationId: string) {
    const snapshot = await hub.getCascadeTrajectory?.(conversationId) as {
      status?: unknown;
      trajectory?: { cascadeId?: unknown; steps?: unknown };
    } | undefined;
    if (snapshot?.status !== "CASCADE_RUN_STATUS_IDLE" ||
        snapshot.trajectory?.cascadeId !== conversationId) return undefined;
    return snapshot.trajectory;
  }

  const retryMcpCleanup = () => mcpCleanup.retryDetachedRoots(hub, async (record) =>
    record.unopenedProject !== undefined ||
    (record.conversationId !== undefined && (await readIdleTrajectory(record.conversationId)) !== undefined)
  );

  const reconnectOnce = async (): Promise<void> => {
    if (disposed) throw RequestError.internalError({ reason: "hub_closed" });
    if (reconnecting) return reconnecting;
    reconnecting = (async () => {
      hubReady = false;
      await hub.reconnect();
      if (disposed) return hub.close();
      await resubscribeAll();
      hubReady = true;
      if (liveMcp) void retryMcpCleanup();
    })().finally(() => {
      reconnecting = null;
    });
    return reconnecting;
  };

  const unsubHub = hub.onUpdate((conversationId, update, meta) => {
    const session = registry.getByConversation(conversationId) ?? closingMcp.get(conversationId);
    if (!session) return;
    if (session.streamId && session.streamId !== meta.streamId) return;
    const ctx = session.acpCtx ?? connectionCtx;
    if (!ctx) return;
    const turn = session.activePrompt;
    if (update.syntheticTurnId && turn?.id !== update.syntheticTurnId) return;
    if (hub.mode === "live" && update.syntheticPermission) return;
    const operation = update.syntheticPermission
      ? handlePermission(session, ctx, update.syntheticPermission)
      : Promise.all([
          handleLivePermissions(ctx, session, update, meta.streamId),
          dispatchHubUpdate(ctx, session, update, hub.mode),
        ]);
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

  async function waitForCancelIdle(session: SharedHubSessionRecord): Promise<void> {
    const turn = session.activePrompt;
    if (!turn) return;
    const deadline = session.liveCancelIdleDeadline;
    if (turn.liveCancelIdle && deadline !== undefined && !turn.settled) {
      const ready = AbortSignal.any([turn.liveCancelIdle.signal, turn.abort.signal]);
      while (!ready.aborted) {
        // An early timer wakeup is not an idle update or proof of deadline expiry.
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) break;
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
    expireLiveCancelIdle(session);
  }

  async function closeMcpSession(session: SharedHubSessionRecord): Promise<void> {
    const workspace = session.liveMcp;
    if (!workspace) return;
    const remember = () => mcpCleanup.remember({
      projectId: workspace.project.state.projectId,
      configRootPath: workspace.project.state.configRootPath,
      workspaceUri: workspace.project.state.workspaceUri,
      conversationId: session.conversationId,
    });
    closingMcp.set(session.conversationId, session);
    try {
      workspace.endTurn();
      if (session.turnInProgress) {
        await cancelTurn(session);
        await waitForCancelIdle(session);
      }
      await session.activePrompt?.preparation?.catch(() => {});
      if (session.turnStateUnknown || session.waitingForLiveIdle) {
        throw new Error("MCP session turn state unknown at close");
      }
      await workspace.detach(hub, mcpCleanup);
      settle(session, { stopReason: "cancelled" });
    } catch {
      await workspace.project.localCleanupConfigRootOnly().catch(() => {});
      remember();
      const error = RequestError.internalError({ reason: "mcp_session_cleanup_failed" });
      settle(session, error);
      throw error;
    } finally {
      closingMcp.delete(session.conversationId);
      if (session.streamId) await hub.cancelStream(session.streamId);
    }
  }

  let teardownPromise: Promise<void> | undefined;
  const teardown = () => {
    if (teardownPromise) return teardownPromise;
    disposed = true;
    unsubDisc();
    teardownPromise = (async () => {
      const sessions = registry.allOpen();
      const mcp = sessions.filter((session) => session.liveMcp);
      const ordinary = sessions.filter((session) => !session.liveMcp);
      const cancels = ordinary.filter((session) => session.turnInProgress)
        .map((session) => cancelTurn(session));
      for (const session of ordinary) {
        settle(session, RequestError.requestCancelled(undefined, "ACP connection closed"));
        registry.close(session.acpSessionId);
      }
      await Promise.allSettled([
        ...cancels,
        ...mcp.map((session) => {
          registry.close(session.acpSessionId);
          return closeMcpSession(session);
        }),
      ]);
      unsubHub();
      await Promise.allSettled(ordinary.flatMap((session) =>
        session.streamId ? [hub.cancelStream(session.streamId)] : []
      ));
      if (liveMcp) await retryMcpCleanup();
      await liveMcp?.broker.close();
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
      return buildInitializeResponse(hub.mode === "live" && liveMcp !== undefined);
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
      if (ctx.params.mcpServers?.length && hub.mode === "live" && !liveMcp) {
        throw RequestError.invalidParams({
          reason: "mcp_servers_not_verified",
          detail: "live shared hub MCP is unproven — omit mcpServers",
        });
      }

      const acpSessionId = crypto.randomUUID();
      const mcpTag = mcpTagFromServers(ctx.params.mcpServers ?? []);
      const workspace = hub.mode === "live" && liveMcp && ctx.params.mcpServers?.length
        ? await LiveMcpWorkspaceSession.prepare({
            sessionId: acpSessionId, cwd, servers: ctx.params.mcpServers,
            configParentDir: liveMcp.configParentDir, broker: liveMcp.broker, hub, cleanup: mcpCleanup,
          }).catch(() => {
            // Reconnect can finish before the failed registration queues its rollback.
            if (!disposed && hubReady && hubConnected(hub)) void retryMcpCleanup();
            throw RequestError.invalidParams({ reason: "mcp_probe_registration_failed" });
          })
        : undefined;
      const started = await (workspace
        ? workspace.project.startCascade(hub)
        : hub.startCascade({ workspaceUris: [cwd], mcpTag: mcpTag || `cwd:${ctx.params.cwd}` }))
        .catch(async () => {
          await workspace?.detach(hub, mcpCleanup).catch(() => {});
          throw RequestError.internalError({ reason: "hub_start_failed" });
        });

      if (disposed) {
        await workspace?.detach(hub, mcpCleanup).catch(() => {});
        throw RequestError.internalError({ reason: "hub_closed" });
      }
      let session: SharedHubSessionRecord;
      try {
        session = registry.registerNew({ acpSessionId, conversationId: started.conversationId, cwd, mcpTag });
      } catch {
        await workspace?.detach(hub, mcpCleanup).catch(() => {});
        throw RequestError.internalError({ reason: "hub_session_registration_failed" });
      }
      session.acpCtx = ctx.client;
      session.liveMcp = workspace;

      try {
        const sub = await hub.subscribeUpdates({
          conversationId: started.conversationId,
          subscriberId: session.subscriberId,
        });
        session.streamId = sub.streamId;
      } catch (error) {
        registry.close(acpSessionId);
        await workspace?.detach(hub, mcpCleanup).catch(() => {});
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

      expireLiveCancelIdle(session);
      if (session.waitingForLiveIdle && !session.turnStateUnknown &&
          session.liveCancelIdleDeadline === undefined && session.streamId) {
        const streamId = session.streamId;
        const idle = await readIdleTrajectory(session.conversationId).catch(() => undefined);
        if (idle && Array.isArray(idle.steps) && session.streamId === streamId && hubConnected(hub) &&
            session.waitingForLiveIdle && !session.turnInProgress && !session.turnStateUnknown &&
            session.liveCancelIdleDeadline === undefined) {
          session.liveStepCount = Math.max(session.liveStepCount ?? 0, idle.steps.length);
          session.waitingForLiveIdle = false;
        }
      }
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
          const turn = session.activePrompt;
          session.turnInProgress = true;
          turn.sent = false;
          turn.abort.signal.addEventListener("abort", () => session.liveMcp?.endTurn(turnId), { once: true });
          const workspace = session.liveMcp;
          turn.preparation = workspace?.beginTurn(turnId).then((names) => {
            turn.mcpServers = names;
          });
          const send = (turn.preparation ?? Promise.resolve()).then(async () => {
            if (turn.settled || turn.cancellation || session.closed) return;
            turn.sent = true;
            await hub.sendUserMessage({
              conversationId: session.conversationId, text, turnId,
              requestMcpApproval: session.liveMcp !== undefined,
            });
          });
          void send.catch(() => {
            if (session.activePrompt === turn && !turn.cancellation) {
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

        await waitForCancelIdle(session);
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
      if (existing.liveMcp) {
        await closeMcpSession(existing);
        return {};
      }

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
