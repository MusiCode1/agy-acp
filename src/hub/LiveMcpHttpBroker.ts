import crypto from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { parseUniqueJson } from "../protocol/parseUniqueJson.js";

export const MCP_BROKER_ALLOWED_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "server/discover",
  "tools/list",
  "tools/call",
  "ping",
  "resources/list",
  "prompts/list",
  "resources/templates/list",
]);

/** Measured hub notifications without JSON-RPC id — nothing else. */
export const MCP_BROKER_NOTIFICATION_METHODS = new Set(["notifications/initialized"]);

const FORWARDABLE_CLIENT_HEADERS = new Set(["mcp-protocol-version"]);
const FORBIDDEN_PARAM_KEYS = new Set([
  "url",
  "serverurl",
  "endpoint",
  "baseurl",
  "headers",
  "authorization",
  "target",
  "upstream",
]);

const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;
const DEFAULT_APPROVAL_TTL_MS = 120_000;
const DEFAULT_MAX_RETIRED_ROUTES = 32;

export type LiveMcpBrokerErrorCode =
  | "route_not_found"
  | "route_inactive"
  | "method_not_allowed"
  | "duplicate_request_id"
  | "approval_required"
  | "approval_mismatch"
  | "approval_consumed"
  | "approval_expired"
  | "approval_revoked"
  | "upstream_redirect"
  | "forbidden_target_override"
  | "session_closed"
  | "turn_cancelled"
  | "invalid_jsonrpc"
  | "upstream_unreachable"
  | "request_body_too_large"
  | "upstream_timeout";

export class LiveMcpBrokerError extends Error {
  readonly code: LiveMcpBrokerErrorCode;
  readonly httpStatus: number;
  constructor(code: LiveMcpBrokerErrorCode, message: string, httpStatus = 403) {
    super(message);
    this.name = "LiveMcpBrokerError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface LiveMcpBrokerUpstreamBinding {
  upstreamUrl: string;
  upstreamHeaders: Readonly<Record<string, string>>;
  sessionId: string;
  serverName: string;
  turnId: string;
}

export interface LiveMcpBrokerApprovalGrant {
  sessionId: string;
  turnId: string;
  stepIndex: number;
  serverName: string;
  toolName: string;
  arguments: unknown;
}

export interface LiveMcpBrokerRoute {
  routeId: string;
  localPath: string;
  localUrl: string;
  transportId: string;
  mcpSessionId: string;
  binding: LiveMcpBrokerUpstreamBinding;
  active: boolean;
}

export interface LiveMcpHttpBrokerOptions {
  maxRequestBodyBytes?: number;
  upstreamTimeoutMs?: number;
  approvalTtlMs?: number;
  maxRetiredRoutes?: number;
}

type ApprovalTicket = LiveMcpBrokerApprovalGrant & {
  approvalId: string;
  consumed: boolean;
  expiresAt: number;
  revoked: boolean;
};

type RouteState = {
  route: LiveMcpBrokerRoute;
  active: boolean;
  approvals: ApprovalTicket[];
  seenRequestIds: Set<string | number>;
  /** Opaque id returned to the hub — never forwarded upstream. */
  localMcpSessionId: string;
  /** Set only from upstream initialize response header. */
  upstreamMcpSessionId?: string;
  tools: Set<string>;
};

type JsonRpcRequest = {
  kind: "request";
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
};

type JsonRpcNotification = {
  kind: "notification";
  method: string;
  params?: Record<string, unknown>;
};

type ParsedInbound = JsonRpcRequest | JsonRpcNotification;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function recordToolCatalog(state: RouteState, id: string | number, text: string): void {
  let value: unknown;
  try {
    value = parseUniqueJson(text);
  } catch {
    return;
  }
  if (!isPlainObject(value) || value.jsonrpc !== "2.0" || value.id !== id ||
      !isPlainObject(value.result) || !Array.isArray(value.result.tools)) return;
  for (const tool of value.result.tools) {
    if (isPlainObject(tool) && typeof tool.name === "string" && tool.name) state.tools.add(tool.name);
  }
}

function isFiniteJsonValue(value: unknown): boolean {
  const t = typeof value;
  if (t === "string" || t === "boolean") return true;
  if (t === "number") return Number.isFinite(value as number);
  if (value === null) return true;
  if (Array.isArray(value)) {
    return value.every((entry) => isFiniteJsonValue(entry));
  }
  if (isPlainObject(value)) {
    return Object.getOwnPropertyNames(value).every((key) =>
      isFiniteJsonValue((value as Record<string, unknown>)[key])
    );
  }
  return false;
}

export function jsonArgumentsEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    return a.every((value, index) => jsonArgumentsEqual(value, b[index]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const left = a;
  const right = b;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every(
    (key) => Object.hasOwn(right, key) && jsonArgumentsEqual(left[key], right[key])
  );
}

function assertLoopbackUrl(url: string): void {
  const parsed = new URL(url);
  if (parsed.username || parsed.password) {
    throw new LiveMcpBrokerError("upstream_unreachable", "upstream URL must not embed credentials");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LiveMcpBrokerError("upstream_unreachable", "upstream must use HTTP or HTTPS");
  }
  if (!["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname)) {
    throw new LiveMcpBrokerError("upstream_unreachable", "upstream must be loopback");
  }
}

function collectForbiddenOverrides(value: unknown, path: string[] = []): string[] {
  if (value === null || typeof value !== "object") return [];
  const hits: string[] = [];
  if (Array.isArray(value)) {
    for (const [index, child] of value.entries()) {
      hits.push(...collectForbiddenOverrides(child, [...path, String(index)]));
    }
    return hits;
  }
  if (!isPlainObject(value)) return hits;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PARAM_KEYS.has(key.toLowerCase())) {
      hits.push(path.length ? `${path.join(".")}.${key}` : key);
    }
    hits.push(...collectForbiddenOverrides(value[key], [...path, key]));
  }
  return hits;
}

export class LiveMcpHttpBroker {
  readonly #routes = new Map<string, RouteState>();
  readonly #approvalIndex = new Map<string, string>();
  #server: Server | null = null;
  #shutdown = new AbortController();
  #port = 0;
  readonly #closedSessions = new Set<string>();
  readonly #cancelledTurns = new Set<string>();
  readonly #maxBodyBytes: number;
  readonly #upstreamTimeoutMs: number;
  readonly #approvalTtlMs: number;
  readonly #maxRetiredRoutes: number;
  #upstreamFetch: typeof globalThis.fetch = globalThis.fetch.bind(globalThis);
  /** @internal harness only */
  pauseAfterBodyMs = 0;

  constructor(options: LiveMcpHttpBrokerOptions = {}) {
    this.#maxBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.#upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    this.#approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.#maxRetiredRoutes = options.maxRetiredRoutes ?? DEFAULT_MAX_RETIRED_ROUTES;
  }

  setUpstreamFetch(fetchImpl: typeof globalThis.fetch): void {
    this.#upstreamFetch = fetchImpl;
  }

  async listen(port = 0): Promise<{ port: number; baseUrl: string }> {
    if (this.#server) {
      return { port: this.#port, baseUrl: `http://127.0.0.1:${this.#port}` };
    }
    this.#shutdown = new AbortController();
    const signal = this.#shutdown.signal;
    this.#server = createServer((req, res) => {
      void this.#handle(req, res, signal);
    });
    await new Promise<void>((resolve, reject) => {
      this.#server!.once("error", reject);
      this.#server!.listen(port, "127.0.0.1", () => resolve());
    });
    const addr = this.#server.address() as AddressInfo;
    this.#port = addr.port;
    return { port: this.#port, baseUrl: `http://127.0.0.1:${this.#port}` };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      if (!this.#server) {
        resolve();
        return;
      }
      this.#shutdown.abort();
      this.#server.close((err) => (err ? reject(err) : resolve()));
      this.#server.closeAllConnections();
    });
    this.#server = null;
    this.#routes.clear();
    this.#approvalIndex.clear();
    this.#closedSessions.clear();
    this.#cancelledTurns.clear();
  }

  registerTurnRoute(binding: LiveMcpBrokerUpstreamBinding): LiveMcpBrokerRoute {
    if (!this.#server || this.#port <= 0) {
      throw new LiveMcpBrokerError("route_not_found", "broker must listen before registering routes");
    }
    assertLoopbackUrl(binding.upstreamUrl);
    this.#pruneRetiredRoutes();
    const token = crypto.randomBytes(16).toString("hex");
    const localPath = `/mcp/${token}`;
    const routeId = crypto.randomUUID();
    const transportId = crypto.randomUUID();
    const localMcpSessionId = crypto.randomUUID();
    const route: LiveMcpBrokerRoute = {
      routeId,
      localPath,
      localUrl: `http://127.0.0.1:${this.#port}${localPath}`,
      transportId,
      mcpSessionId: localMcpSessionId,
      binding,
      active: true,
    };
    this.#routes.set(localPath, {
      route,
      active: true,
      approvals: [],
      seenRequestIds: new Set(),
      localMcpSessionId,
      tools: new Set(),
    });
    return route;
  }

  rotateRoute(previousPath: string, binding: LiveMcpBrokerUpstreamBinding): LiveMcpBrokerRoute {
    this.deactivateRoute(previousPath);
    return this.registerTurnRoute(binding);
  }

  deactivateRoute(localPath: string): void {
    const state = this.#routes.get(localPath);
    if (!state) return;
    state.active = false;
    state.route.active = false;
    for (const ticket of state.approvals) {
      if (!ticket.consumed) ticket.revoked = true;
    }
    state.approvals = [];
    state.seenRequestIds.clear();
    state.upstreamMcpSessionId = undefined;
    for (const [approvalId, path] of this.#approvalIndex.entries()) {
      if (path === localPath) this.#approvalIndex.delete(approvalId);
    }
  }

  issueApproval(localPath: string, grant: LiveMcpBrokerApprovalGrant): string {
    const state = this.#requireActiveRoute(localPath);
    this.#purgeExpiredApprovals(state);
    if (grant.sessionId !== state.route.binding.sessionId) {
      throw new LiveMcpBrokerError("approval_mismatch", "approval session mismatch");
    }
    if (grant.turnId !== state.route.binding.turnId) {
      throw new LiveMcpBrokerError("approval_mismatch", "approval turn mismatch");
    }
    if (grant.serverName !== state.route.binding.serverName) {
      throw new LiveMcpBrokerError("approval_mismatch", "approval server mismatch");
    }
    if (!isFiniteJsonValue(grant.arguments)) {
      throw new LiveMcpBrokerError("invalid_jsonrpc", "approval arguments must be finite JSON");
    }
    const approvalId = crypto.randomUUID();
    state.approvals.push({
      ...grant,
      arguments: structuredClone(grant.arguments),
      approvalId,
      consumed: false,
      expiresAt: Date.now() + this.#approvalTtlMs,
      revoked: false,
    });
    this.#approvalIndex.set(approvalId, localPath);
    return approvalId;
  }

  revokeApproval(approvalId: string): boolean {
    const localPath = this.#approvalIndex.get(approvalId);
    if (!localPath) return false;
    const state = this.#routes.get(localPath);
    const ticket = state?.approvals.find((entry) => entry.approvalId === approvalId);
    if (!ticket || ticket.consumed) return false;
    ticket.revoked = true;
    ticket.consumed = true;
    this.#approvalIndex.delete(approvalId);
    return true;
  }

  closeSession(sessionId: string): void {
    this.#closedSessions.add(sessionId);
    for (const state of this.#routes.values()) {
      if (state.route.binding.sessionId !== sessionId) continue;
      for (const ticket of state.approvals) {
        if (!ticket.consumed) ticket.revoked = true;
      }
      state.approvals = [];
    }
  }

  cancelTurn(turnId: string): void {
    this.#cancelledTurns.add(turnId);
    for (const state of this.#routes.values()) {
      if (state.route.binding.turnId !== turnId) continue;
      for (const ticket of state.approvals) {
        if (!ticket.consumed) ticket.revoked = true;
      }
      state.approvals = [];
    }
  }

  pendingApprovalCount(localPath: string): number {
    const state = this.#routes.get(localPath);
    if (!state) return 0;
    this.#purgeExpiredApprovals(state);
    return state.approvals.filter((ticket) => !ticket.consumed && !ticket.revoked).length;
  }

  getRoute(localPath: string): LiveMcpBrokerRoute | undefined {
    return this.#routes.get(localPath)?.route;
  }

  hasTool(localPath: string, tool: string): boolean {
    const state = this.#routes.get(localPath);
    return state?.active === true && state.tools.has(tool);
  }

  async #handle(req: IncomingMessage, res: ServerResponse, shutdown: AbortSignal): Promise<void> {
    let hubResponseStarted = false;
    try {
      if (req.headers.origin !== undefined) {
        this.#writeJson(res, 403, { error: "origin_not_allowed" });
        return;
      }
      if (req.method !== "POST") {
        this.#writeJson(res, 405, { error: "method_not_allowed" });
        return;
      }
      const path = (req.url ?? "").split("?")[0] ?? "";
      const state = this.#routes.get(path);
      if (!state) {
        this.#writeJson(res, 404, { error: "route_not_found" });
        return;
      }
      if (!state.active) {
        this.#writeJson(res, 404, { error: "route_inactive" });
        return;
      }
      this.#assertRouteUsable(state);

      const body = await readBody(req, this.#maxBodyBytes);
      shutdown.throwIfAborted();
      if (this.pauseAfterBodyMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.pauseAfterBodyMs));
      }
      this.#assertRouteUsable(state);

      const request = parseJsonRpc(body);
      if (request.kind === "request" && request.params) {
        // This POST-only broker supports neither elicitation nor discovery extensions.
        // Do not advertise these upstream or relay provider-specific discovery metadata.
        if (request.method === "server/discover") delete request.params._meta;
        if (request.method === "initialize" && isPlainObject(request.params.capabilities)) {
          delete request.params.capabilities.elicitation;
        }
      }
      const isToolRequest = request.kind === "request" && request.method === "tools/call";
      const params = request.params ?? {};
      const { arguments: _toolInput, ...toolEnvelope } = isToolRequest ? params : {};
      const overrides = collectForbiddenOverrides(isToolRequest ? toolEnvelope : params);
      if (overrides.length > 0) {
        throw new LiveMcpBrokerError(
          "forbidden_target_override",
          "request params must not override upstream target"
        );
      }
      if (!MCP_BROKER_ALLOWED_METHODS.has(request.method)) {
        throw new LiveMcpBrokerError("method_not_allowed", "method not allowed on broker route");
      }
      if (request.method === "tools/call" && request.kind === "notification") {
        throw new LiveMcpBrokerError(
          "invalid_jsonrpc",
          "tools/call requires a JSON-RPC request id",
          400
        );
      }
      if (
        request.kind === "notification" &&
        !MCP_BROKER_NOTIFICATION_METHODS.has(request.method)
      ) {
        throw new LiveMcpBrokerError(
          "method_not_allowed",
          "notification method not allowed on broker route"
        );
      }
      this.#validateHubSessionHeader(req, state, request);
      if (request.kind === "request") {
        if (state.seenRequestIds.has(request.id)) {
          throw new LiveMcpBrokerError("duplicate_request_id", "duplicate JSON-RPC id in transport");
        }
        state.seenRequestIds.add(request.id);
      }

      this.#assertRouteUsable(state);
      let upstreamParams = params;
      if (isToolRequest) {
        const ticket = this.#consumeApproval(state, request);
        // Tool data comes from the consumed approval, not from the transport request.
        upstreamParams = { ...toolEnvelope, name: ticket.toolName, arguments: ticket.arguments };
      }

      const upstreamBody =
        request.kind === "notification"
          ? JSON.stringify({
              jsonrpc: "2.0",
              method: request.method,
              params: upstreamParams,
            })
          : JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              method: request.method,
              params: upstreamParams,
            });

      const headers: Record<string, string> = {
        ...Object.fromEntries(new Headers(state.route.binding.upstreamHeaders)),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      };
      delete headers["mcp-session-id"];
      if (request.method !== "initialize" && state.upstreamMcpSessionId) {
        headers["mcp-session-id"] = state.upstreamMcpSessionId;
      }
      for (const name of FORWARDABLE_CLIENT_HEADERS) {
        const value = req.headers[name];
        if (typeof value === "string" && value.trim() !== "") {
          headers[name] = value;
        }
      }

      this.#assertRouteUsable(state);
      const upstream = await this.#upstreamFetch(state.route.binding.upstreamUrl, {
        method: "POST",
        headers,
        body: upstreamBody,
        redirect: "manual",
        signal: AbortSignal.any([shutdown, AbortSignal.timeout(this.#upstreamTimeoutMs)]),
      });
      if (upstream.status >= 300 && upstream.status < 400) {
        throw new LiveMcpBrokerError("upstream_redirect", "upstream redirect blocked", 502);
      }

      if (request.method === "initialize" && upstream.ok) {
        state.upstreamMcpSessionId = upstream.headers.get("mcp-session-id")?.trim() || undefined;
      }

      const hubSessionHeader = { "mcp-session-id": state.localMcpSessionId };

      if (request.kind === "notification" && upstream.status === 202) {
        res.writeHead(202, hubSessionHeader);
        hubResponseStarted = true;
        res.end();
        return;
      }

      const contentType = upstream.headers.get("content-type") ?? "application/json";
      const catalogId = upstream.ok && request.kind === "request" && request.method === "tools/list"
        ? request.id : undefined;
      if (contentType.includes("text/event-stream") && upstream.body) {
        res.writeHead(upstream.status, { "content-type": contentType, ...hubSessionHeader });
        hubResponseStarted = true;
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let catalogBuffer: string | undefined = catalogId === undefined ? undefined : "";
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (catalogBuffer !== undefined && catalogId !== undefined) {
              const events = (catalogBuffer + decoder.decode(chunk.value, { stream: true })).split(/\r?\n\r?\n/);
              catalogBuffer = events.pop() ?? "";
              if (catalogBuffer.length > this.#maxBodyBytes) catalogBuffer = undefined;
              for (const event of events) {
                if (event.length > this.#maxBodyBytes) continue;
                const data = event.split(/\r?\n/)
                  .filter((line) => line.startsWith("data:"))
                  .map((line) => line.slice(5).replace(/^ /, ""));
                recordToolCatalog(state, catalogId, data.join("\n"));
              }
            }
            res.write(Buffer.from(chunk.value));
          }
        } catch (streamError) {
          if (!res.writableEnded) res.end();
          throw streamError;
        } finally {
          reader.releaseLock();
        }
        if (!res.writableEnded) res.end();
        return;
      }

      const responseBytes = Buffer.from(await upstream.arrayBuffer());
      if (catalogId !== undefined && responseBytes.length <= this.#maxBodyBytes) {
        recordToolCatalog(state, catalogId, responseBytes.toString("utf8"));
      }
      res.writeHead(upstream.status, {
        "content-type": contentType,
        "content-length": String(responseBytes.length),
        ...hubSessionHeader,
      });
      hubResponseStarted = true;
      res.end(responseBytes);
    } catch (error) {
      if (shutdown.aborted || res.destroyed) return;
      if (hubResponseStarted || res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (error instanceof DOMException && error.name === "TimeoutError") {
        this.#writeJson(res, 504, { error: "upstream_timeout", message: "upstream timed out" });
        return;
      }
      const broker =
        error instanceof LiveMcpBrokerError
          ? error
          : new LiveMcpBrokerError("upstream_unreachable", "broker request failed", 502);
      this.#writeJson(res, broker.httpStatus, { error: broker.code, message: broker.message });
    }
  }

  #validateHubSessionHeader(
    req: IncomingMessage,
    state: RouteState,
    request: ParsedInbound
  ): void {
    const incoming = headerValue(req, "mcp-session-id");
    if (request.kind === "request" && (request.method === "initialize" || request.method === "server/discover")) {
      if (incoming && incoming !== state.localMcpSessionId) {
        throw new LiveMcpBrokerError("invalid_jsonrpc", "mcp-session-id mismatch during discovery or initialization");
      }
      return;
    }
    if (!incoming || incoming !== state.localMcpSessionId) {
      throw new LiveMcpBrokerError("invalid_jsonrpc", "mcp-session-id mismatch");
    }
  }

  #consumeApproval(state: RouteState, request: JsonRpcRequest): ApprovalTicket {
    this.#purgeExpiredApprovals(state);
    const params = request.params ?? {};
    const toolName = typeof params.name === "string" ? params.name : "";
    const args = params.arguments;
    if (!isFiniteJsonValue(args)) {
      throw new LiveMcpBrokerError("invalid_jsonrpc", "tools/call arguments must be finite JSON");
    }
    const now = Date.now();
    const pending = state.approvals.filter(
      (ticket) => !ticket.consumed && !ticket.revoked && ticket.expiresAt > now
    );
    if (pending.length === 0) {
      throw new LiveMcpBrokerError("approval_required", "tools/call requires a pending approval");
    }
    const match = pending.find(
      (ticket) => ticket.toolName === toolName && jsonArgumentsEqual(ticket.arguments, args)
    );
    if (!match) {
      throw new LiveMcpBrokerError(
        "approval_mismatch",
        "tools/call does not match any pending approval"
      );
    }
    match.consumed = true;
    this.#approvalIndex.delete(match.approvalId);
    return match;
  }

  #assertRouteUsable(state: RouteState): void {
    if (!state.active) {
      throw new LiveMcpBrokerError("route_inactive", "broker route is inactive", 404);
    }
    const binding = state.route.binding;
    if (this.#closedSessions.has(binding.sessionId)) {
      throw new LiveMcpBrokerError("session_closed", "session is closed");
    }
    if (this.#cancelledTurns.has(binding.turnId)) {
      throw new LiveMcpBrokerError("turn_cancelled", "turn is cancelled");
    }
  }

  #purgeExpiredApprovals(state: RouteState): void {
    const now = Date.now();
    state.approvals = state.approvals.filter((ticket) => {
      if (ticket.expiresAt <= now && !ticket.consumed) ticket.revoked = true;
      if (ticket.consumed || ticket.revoked) {
        this.#approvalIndex.delete(ticket.approvalId);
        return false;
      }
      return true;
    });
  }

  #pruneRetiredRoutes(): void {
    const retired: string[] = [];
    for (const [path, state] of this.#routes.entries()) {
      if (!state.active) retired.push(path);
    }
    while (retired.length > this.#maxRetiredRoutes) {
      const path = retired.shift();
      if (!path) break;
      this.#routes.delete(path);
    }
  }

  #requireActiveRoute(localPath: string): RouteState {
    const state = this.#routes.get(localPath);
    if (!state) {
      throw new LiveMcpBrokerError("route_not_found", "unknown broker route", 404);
    }
    if (!state.active) {
      throw new LiveMcpBrokerError("route_inactive", "broker route is inactive", 404);
    }
    return state;
  }

  #writeJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  }
}

function parseJsonRpc(body: string): ParsedInbound {
  let value: unknown;
  try {
    value = parseUniqueJson(body);
  } catch {
    throw new LiveMcpBrokerError("invalid_jsonrpc", "invalid JSON body", 400);
  }
  if (!isPlainObject(value)) {
    throw new LiveMcpBrokerError("invalid_jsonrpc", "expected JSON object", 400);
  }
  const msg = value;
  const method = msg.method;
  if (msg.jsonrpc !== "2.0" || typeof method !== "string") {
    throw new LiveMcpBrokerError("invalid_jsonrpc", "invalid JSON-RPC envelope", 400);
  }
  const params = msg.params;
  if (params !== undefined) {
    if (!isPlainObject(params)) {
      throw new LiveMcpBrokerError("invalid_jsonrpc", "params must be a finite JSON object", 400);
    }
    if (!isFiniteJsonValue(params)) {
      throw new LiveMcpBrokerError("invalid_jsonrpc", "params must be finite JSON", 400);
    }
  }
  if (!Object.hasOwn(msg, "id")) {
    return { kind: "notification", method, params };
  }
  const id = msg.id;
  if (typeof id !== "string" && typeof id !== "number") {
    throw new LiveMcpBrokerError("invalid_jsonrpc", "invalid JSON-RPC id", 400);
  }
  return { kind: "request", id, method, params };
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name];
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  if (Array.isArray(raw) && typeof raw[0] === "string" && raw[0].trim() !== "") {
    return raw[0].trim();
  }
  return undefined;
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        reject(new LiveMcpBrokerError("request_body_too_large", "request body too large", 413));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
