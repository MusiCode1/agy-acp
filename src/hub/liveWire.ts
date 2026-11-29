import { pathToFileURL } from "node:url";

/** Observed live hub WebSocket RPC prefix (leading slash, trailing slash on service). */
export const LIVE_HUB_SERVICE_PREFIX = "/exa.language_server_pb.LanguageServerService/";

export const LIVE_CSRF_HEADER = "x-codeium-csrf-token";

export const DEFAULT_LIVE_MODEL = "MODEL_PLACEHOLDER_M532";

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

export function buildLiveStartCascadePayload(options: {
  proposedCascadeId?: string;
  workspaceUris?: string[];
  requestedModel?: string;
}): Record<string, unknown> {
  const requestedModel = options.requestedModel ?? resolveLiveModelFromEnv();
  const uris = (options.workspaceUris ?? []).map(cwdToWorkspaceUri);
  return {
    source: "CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT",
    cascadeId: options.proposedCascadeId,
    requestedModel,
    workspaceUris: uris,
  };
}

export function buildLiveSendUserMessagePayload(options: {
  conversationId: string;
  text: string;
  model?: string;
}): Record<string, unknown> {
  const planModel = options.model ?? resolveLiveModelFromEnv();
  return {
    cascadeId: options.conversationId,
    items: [{ text: options.text }],
    cascadeConfig: {
      plannerConfig: { planModel },
    },
  };
}
