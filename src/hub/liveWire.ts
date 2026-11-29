import { pathToFileURL } from "node:url";
import type { ProjectEnvironmentConfig } from "./types.js";
import { LiveMcpProjectError } from "./types.js";

/** Observed live hub WebSocket RPC prefix (leading slash, trailing slash on service). */
export const LIVE_HUB_SERVICE_PREFIX = "/exa.language_server_pb.LanguageServerService/";

export const LIVE_CSRF_HEADER = "x-codeium-csrf-token";

export const DEFAULT_LIVE_MODEL = "MODEL_PLACEHOLDER_M532";

export const HUB_CASCADE_SOURCE = "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT";

export function liveProcedure(method: string): string {
  const base = method.startsWith("/") ? method.slice(1) : method;
  return `${LIVE_HUB_SERVICE_PREFIX}${base}`;
}

export function resolveLiveModelFromEnv(): string {
  const fromEnv =
    process.env.AGY_ACP_LIVE_MODEL?.trim() ||
    process.env.AGY_PROBE_MODEL?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_LIVE_MODEL;
}

export function requireLiveCsrfToken(): string {
  const token = process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "live text probe requires ANTIGRAVITY_SERVER_CSRF_TOKEN from the operator (fail closed)"
    );
  }
  return token;
}

/** Live hub expects header values as string arrays inside the JSON headers object. */
export function buildLiveWireHeaders(csrfToken: string): Record<string, string[]> {
  return {
    [LIVE_CSRF_HEADER]: [csrfToken],
    "connect-protocol-version": ["1"],
  };
}

export function cwdToWorkspaceUri(cwd: string): string {
  if (cwd.startsWith("file:")) return cwd;
  return pathToFileURL(cwd).href;
}

/** Measured probe: `workspaceUris` and `projectEnvConfig` are mutually exclusive. */
export function assertStartCascadeRouting(options: {
  workspaceUris?: string[];
  projectEnvConfig?: ProjectEnvironmentConfig;
}): "workspace" | "project" {
  const hasWorkspace = (options.workspaceUris?.length ?? 0) > 0;
  const hasProject =
    typeof options.projectEnvConfig?.projectId === "string" &&
    options.projectEnvConfig.projectId.trim() !== "";
  if (hasWorkspace && hasProject) {
    throw new LiveMcpProjectError(
      "start_cascade_routing_conflict",
      "StartCascade rejects workspaceUris together with projectEnvConfig"
    );
  }
  if (!hasWorkspace && !hasProject) {
    throw new LiveMcpProjectError(
      "start_cascade_routing_conflict",
      "StartCascade requires workspaceUris or projectEnvConfig"
    );
  }
  return hasProject ? "project" : "workspace";
}

export function buildLiveStartCascadePayload(options: {
  proposedCascadeId?: string;
  workspaceUris?: string[];
  projectEnvConfig?: ProjectEnvironmentConfig;
  requestedModel?: string;
}): Record<string, unknown> {
  const routing = assertStartCascadeRouting(options);
  const requestedModel = options.requestedModel ?? resolveLiveModelFromEnv();
  const base: Record<string, unknown> = {
    source: HUB_CASCADE_SOURCE,
    cascadeId: options.proposedCascadeId,
    requestedModel,
  };
  if (routing === "workspace") {
    const uris = (options.workspaceUris ?? []).map(cwdToWorkspaceUri);
    return { ...base, workspaceUris: uris };
  }
  return { ...base, projectEnvConfig: options.projectEnvConfig };
}

export function buildLiveSendUserMessagePayload(options: {
  conversationId: string;
  text: string;
  model?: string;
  requestMcpApproval?: boolean;
}): Record<string, unknown> {
  const planModel = options.model ?? resolveLiveModelFromEnv();
  return {
    cascadeId: options.conversationId,
    items: [{ text: options.text }],
    cascadeConfig: {
      plannerConfig: {
        planModel,
        ...(options.requestMcpApproval && {
          conversational: {
            agenticMode: true,
            plannerMode: "CONVERSATIONAL_PLANNER_MODE_DEFAULT",
          },
          toolConfig: {
            mcp: { enableLazyLoad: false, nonBlockingTurnLoad: false },
            permissionConfig: { effectiveGrants: { ask: ["mcp(*)"] } },
          },
        }),
      },
    },
  };
}