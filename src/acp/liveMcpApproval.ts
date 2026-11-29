import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { CascadeStateUpdate } from "../protocol/messages.js";

const jsonObject = z.record(z.string(), z.json());
type JsonObject = z.infer<typeof jsonObject>;

const permissionStep = z.object({
  requestedInteraction: z.object({
    permission: z.object({
      resource: z.object({
        action: z.literal("mcp"),
        target: z.string(),
      }),
    }),
  }),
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

    let rawArgs: unknown;
    try {
      rawArgs = JSON.parse(step.metadata.toolCall.argumentsJson);
    } catch {
      continue;
    }
    const args = jsonObject.safeParse(rawArgs);
    if (
      !args.success ||
      !isDeepStrictEqual(rawArgs, args.data) ||
      (step.generic && !isDeepStrictEqual(args.data, step.generic.args))
    ) continue;
    approvals.push({
      conversationId: context.conversationId,
      trajectoryId: context.trajectoryId,
      stepIndex,
      providerServerName,
      clientServerName,
      toolName,
      args: args.data,
    });
  }
  return approvals;
}
