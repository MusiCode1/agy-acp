import type { LiveMcpWorkspaceSession } from "../hub/LiveMcpWorkspaceSession.js";
import crypto from "node:crypto";
import type { AgentContext } from "@agentclientprotocol/sdk";
import type { PromptResponse } from "@agentclientprotocol/sdk";

export interface ActivePrompt {
  id: string;
  permissionRequestIds: Set<string>;
  cancellation?: Promise<void>;
  liveCancelIdle?: AbortController;
  sent?: boolean;
  mcpServers?: ReadonlyMap<string, string>;
  activeMcpPermissions?: number;
  preparation?: Promise<void>;
  abort: AbortController;
  settled: boolean;
  liveActivitySeen?: boolean;
  liveStartStep?: number;
  resolve: (response: PromptResponse) => void;
  reject: (err: Error) => void;
}

export interface SharedHubSessionRecord {
  acpSessionId: string;
  conversationId: string;
  cwd: string;
  mcpTag: string;
  liveMcp?: LiveMcpWorkspaceSession;
  closed: boolean;
  streamId?: string;
  subscriberId: string;
  activePrompt?: ActivePrompt;
  acpCtx?: AgentContext;
  turnInProgress?: boolean;
  turnStateUnknown?: boolean;
  waitingForLiveIdle?: boolean;
  liveCancelIdleDeadline?: number;
  liveStepCount?: number;
}

export function expireLiveCancelIdle(session: SharedHubSessionRecord): void {
  const deadline = session.liveCancelIdleDeadline;
  if (deadline === undefined || performance.now() < deadline) return;
  session.liveCancelIdleDeadline = undefined;
  session.waitingForLiveIdle = false;
  session.turnStateUnknown = true;
}

export class SharedHubSessionRegistry {
  #byAcp = new Map<string, SharedHubSessionRecord>();
  #byConversation = new Map<string, string>();

  registerNew(args: {
    acpSessionId: string;
    conversationId: string;
    cwd: string;
    mcpTag: string;
  }): SharedHubSessionRecord {
    if (this.#byConversation.has(args.conversationId)) {
      throw new Error("hub returned a conversation already assigned to a session");
    }
    const rec: SharedHubSessionRecord = {
      acpSessionId: args.acpSessionId,
      conversationId: args.conversationId,
      cwd: args.cwd,
      mcpTag: args.mcpTag,
      closed: false,
      subscriberId: crypto.randomUUID(),
    };
    this.#byAcp.set(args.acpSessionId, rec);
    this.#byConversation.set(args.conversationId, args.acpSessionId);
    return rec;
  }

  getByAcp(sessionId: string): SharedHubSessionRecord | undefined {
    const rec = this.#byAcp.get(sessionId);
    if (!rec || rec.closed) return undefined;
    return rec;
  }

  getByConversation(conversationId: string): SharedHubSessionRecord | undefined {
    const acp = this.#byConversation.get(conversationId);
    if (!acp) return undefined;
    return this.getByAcp(acp);
  }

  /** Remove mapping immediately; record returned for async cleanup. */
  close(sessionId: string): SharedHubSessionRecord | undefined {
    const rec = this.#byAcp.get(sessionId);
    if (!rec) return undefined;
    rec.closed = true;
    this.#byAcp.delete(sessionId);
    this.#byConversation.delete(rec.conversationId);
    return rec;
  }

  allOpen(): SharedHubSessionRecord[] {
    return [...this.#byAcp.values()].filter((s) => !s.closed);
  }
}