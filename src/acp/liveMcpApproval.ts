import { methods, type AgentContext } from "@agentclientprotocol/sdk";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { CascadeStateUpdate } from "../protocol/messages.js";

const jsonObject = z.record(z.string(), z.json());
type JsonObject = z.infer<typeof jsonObject>;
const argumentsEnvelope = z.strictObject({
  ServerName: z.string(),
  ToolName: z.string(),
  Arguments: jsonObject,
});
const genericEnvelope = argumentsEnvelope.extend({ Arguments: z.string() });

function parseUniqueJsonObject(text: string): JsonObject | undefined {
  try {
    const raw: unknown = JSON.parse(text);
    const parsed = jsonObject.safeParse(raw);
    if (!parsed.success || !isDeepStrictEqual(raw, parsed.data)) return undefined;

    // Parsing first guarantees that a string followed by a colon is an object key.
    // Track keys at each object level, including objects inside arrays.
    const objects: Set<string>[] = [];
    for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gs)) {
      const value = token[0];
      if (value === "{") objects.push(new Set());
      else if (value === "}") objects.pop();
      else if (value.endsWith(":")) {
        const key: string = JSON.parse(value.slice(0, -1));
        const keys = objects.at(-1)!;
        if (keys.has(key)) return undefined;
        keys.add(key);
      }
    }
    return parsed.data;
  } catch {
    return undefined;
  }
}

function approvedArguments(
  text: string,
  generic: JsonObject | undefined,
  server: string,
  tool: string,
): JsonObject | undefined {
  const raw = parseUniqueJsonObject(text);
  if (!raw) return undefined;
  const isEnvelope = ["ServerName", "ToolName", "Arguments"].every((key) => Object.hasOwn(raw, key));
  if (!isEnvelope) return !generic || isDeepStrictEqual(raw, generic) ? raw : undefined;

  const envelope = argumentsEnvelope.safeParse(raw);
  if (!envelope.success || envelope.data.ServerName !== server || envelope.data.ToolName !== tool) return undefined;
  if (!generic) return envelope.data.Arguments;
  const echoed = genericEnvelope.safeParse(generic);
  if (!echoed.success || echoed.data.ServerName !== server || echoed.data.ToolName !== tool) return undefined;
  const args = parseUniqueJsonObject(echoed.data.Arguments);
  return isDeepStrictEqual(args, envelope.data.Arguments) ? args : undefined;
}

const permissionTarget = z.object({
  requestedInteraction: z.object({
    permission: z.object({
      resource: z.object({
        action: z.literal("mcp"),
        target: z.string(),
      }),
    }),
  }),
});

const permissionStep = permissionTarget.extend({
  metadata: z.object({
    toolCall: z.object({ argumentsJson: z.string() }),
    sourceTrajectoryStepInfo: z.object({
      cascadeId: z.string(),
      trajectoryId: z.string(),
      stepIndex: z.number().int().nonnegative().optional(),
    }).optional(),
  }),
  generic: z.object({ args: jsonObject }).optional(),
});

export interface LiveMcpApproval {
  conversationId: string;
  trajectoryId: string;
  stepIndex: number;
  providerServerName: string;
  clientServerName: string;
  toolName: string;
  args: JsonObject;
}

export function snapshotMatchesLiveMcpApproval(snapshot: unknown, approval: LiveMcpApproval): boolean {
  const response = snapshot as {
    trajectory?: { cascadeId?: unknown; trajectoryId?: unknown; steps?: unknown };
  } | null;
  const trajectory = response?.trajectory;
  if (trajectory?.cascadeId !== approval.conversationId ||
      trajectory.trajectoryId !== approval.trajectoryId ||
      !Array.isArray(trajectory.steps)) return false;
  const step = permissionTarget.safeParse(trajectory.steps[approval.stepIndex]);
  return step.success && step.data.requestedInteraction.permission.resource.target ===
    `${approval.providerServerName}/${approval.toolName}`;
}

/** Parse only new approval steps with an explicit index and a server owned by the active turn. */
export function readLiveMcpApprovals(
  update: CascadeStateUpdate,
  context: {
    conversationId: string;
    trajectoryId: string;
    firstStepIndex: number;
    servers: ReadonlyMap<string, string>;
  }
): LiveMcpApproval[] {
  if (
    update.conversationId !== context.conversationId ||
    !context.trajectoryId ||
    (update.trajectoryId && update.trajectoryId !== context.trajectoryId)
  ) return [];

  const page = update.mainTrajectoryUpdate?.stepsUpdate;
  if (!Array.isArray(page?.steps) || !Array.isArray(page.indices)) return [];

  const approvals: LiveMcpApproval[] = [];
  for (const [offset, rawStep] of page.steps.entries()) {
    const stepIndex = page.indices[offset];
    if (stepIndex === undefined || !Number.isSafeInteger(stepIndex) || stepIndex < context.firstStepIndex) continue;

    const parsed = permissionStep.safeParse(rawStep);
    if (!parsed.success) continue;
    const step = parsed.data;
    const source = step.metadata.sourceTrajectoryStepInfo;
    if (source && (
      source.cascadeId !== context.conversationId ||
      source.trajectoryId !== context.trajectoryId ||
      (source.stepIndex !== undefined && source.stepIndex !== stepIndex)
    )) continue;

    const [providerServerName, toolName, extra] = step.requestedInteraction.permission.resource.target.split("/");
    if (!providerServerName || !toolName || extra !== undefined) continue;
    const clientServerName = context.servers.get(providerServerName);
    if (clientServerName === undefined) continue;

    const args = approvedArguments(step.metadata.toolCall.argumentsJson, step.generic?.args, providerServerName, toolName);
    if (!args) continue;
    approvals.push({
      conversationId: context.conversationId,
      trajectoryId: context.trajectoryId,
      stepIndex,
      providerServerName,
      clientServerName,
      toolName,
      args,
    });
  }
  return approvals;
}

export async function requestLiveMcpApproval(
  ctx: AgentContext,
  approval: LiveMcpApproval,
  options: {
    sessionId: string;
    requestId: string;
    signal: AbortSignal;
    isActive: () => boolean;
    issueApproval: () => () => void;
    respondToHub: (allow: boolean) => Promise<void>;
  }
): Promise<void> {
  if (options.signal.aborted || !options.isActive()) return;
  const result = await ctx.request(methods.client.session.requestPermission, {
    sessionId: options.sessionId,
    toolCall: {
      toolCallId: options.requestId,
      status: "pending",
      title: `MCP: ${approval.clientServerName}/${approval.toolName}`,
      kind: "other",
      rawInput: approval.args,
    },
    options: [
      { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject-once", kind: "reject_once", name: "Reject" },
    ],
  }, {
    cancellationSignal: options.signal,
    stopWaitingOnCancel: true,
  });

  if (options.signal.aborted || !options.isActive()) return;
  const allow = result.outcome.outcome === "selected" && result.outcome.optionId === "allow-once";
  const revoke = allow ? options.issueApproval() : undefined;
  try {
    await options.respondToHub(allow);
  } catch {
    revoke?.();
    throw new Error("hub rejected MCP permission response");
  }
}
