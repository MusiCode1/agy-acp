import { isAbsolute, relative, sep } from "node:path";
import { realpath, stat } from "node:fs/promises";
import { hubWebSocketUrl } from "../hub/WebSocketHubBackend.js";
import { requireLiveCsrfToken } from "../hub/liveWire.js";

export type SharedHubMode = "synthetic" | "live";

export interface SharedHubServerConfig {
  hubMode: SharedHubMode;
  experimentalSharedHub: boolean;
  /** Explicit synthetic opt-in (--synthetic-hub or env). */
  syntheticExplicit: boolean;
  /** Operator opt-in for loopback live text probe only (not general live sharing). */
  liveTextProbe: boolean;
  liveMcpProbe: boolean;
  hubPort?: number;
  hubHost?: string;
  hubWsUrl?: string;
}

const TRUTHY = new Set(["1", "true", "yes", "on"]);

export function envFlag(name: string): boolean {
  const v = process.env[name];
  if (v === undefined) return false;
  return TRUTHY.has(v.trim().toLowerCase());
}

export function parseSharedHubArgv(argv: string[]): SharedHubServerConfig {
  const experimentalSharedHub =
    argv.includes("--experimental-shared-hub") || envFlag("AGY_ACP_EXPERIMENTAL_SHARED_HUB");

  const syntheticExplicit =
    argv.includes("--synthetic-hub") || envFlag("AGY_ACP_SYNTHETIC_HUB");

  const liveTextProbe =
    argv.includes("--live-text-probe") || envFlag("AGY_ACP_LIVE_TEXT_PROBE");

  const liveMcpProbe = argv.includes("--live-mcp-probe");

  let hubPort: number | undefined;
  const portArg = argv.find((a) => a.startsWith("--hub-port="));
  if (portArg) {
    hubPort = Number(portArg.split("=")[1]);
  }

  const urlArg = argv.find((a) => a.startsWith("--hub-ws-url="));
  const hubWsUrl = urlArg?.slice("--hub-ws-url=".length);

  const hubHostArg = argv.find((a) => a.startsWith("--hub-host="));
  const hubHost = hubHostArg?.split("=")[1];

  const requestedLive =
    experimentalSharedHub && syntheticExplicit === false && hubPort !== undefined;

  const hubMode: SharedHubMode =
    liveTextProbe || liveMcpProbe || requestedLive ? "live" : "synthetic";

  return {
    hubMode,
    experimentalSharedHub,
    syntheticExplicit,
    liveTextProbe,
    liveMcpProbe,
    hubPort,
    hubHost,
    hubWsUrl,
  };
}

export function assertHubModeAllowed(config: SharedHubServerConfig): void {
  if (config.hubMode === "live" && !config.liveTextProbe && !config.liveMcpProbe) {
    throw new Error(
      "live shared hub remains blocked until independent runtime verification; " +
        "use --live-text-probe with operator-supplied env for loopback text probe only"
    );
  }
  if (config.liveTextProbe && config.liveMcpProbe) {
    throw new Error("select one live probe mode");
  }
  if (config.liveTextProbe || config.liveMcpProbe) {
    if (config.syntheticExplicit) {
      throw new Error("live text probe cannot be combined with --synthetic-hub");
    }
    requireLiveCsrfToken();
  }
}

/** Resolves fixture WebSocket URL; refuses implicit hub without synthetic mode. */
export function resolveSyntheticHubWsUrl(config: SharedHubServerConfig): string {
  if (!config.syntheticExplicit) {
    throw new Error(
      "shared hub requires explicit synthetic mode: --synthetic-hub or AGY_ACP_SYNTHETIC_HUB=1"
    );
  }
  if (config.hubWsUrl && config.hubWsUrl.length > 0) {
    return config.hubWsUrl;
  }
  const fromEnv = process.env.AGY_ACP_SYNTHETIC_HUB_WS_URL;
  if (fromEnv && fromEnv.length > 0) {
    return fromEnv;
  }
  if (config.hubPort !== undefined && !Number.isNaN(config.hubPort)) {
    return hubWebSocketUrl(config.hubHost ?? "127.0.0.1", config.hubPort);
  }
  throw new Error(
    "synthetic hub requires loopback fixture: --hub-ws-url=ws://127.0.0.1:<port>/connect-websocket or --hub-port="
  );
}

/** Resolves operator-owned live hub URL (loopback only). */
export function resolveLiveHubWsUrl(config: SharedHubServerConfig): string {
  if (!config.liveTextProbe && !config.liveMcpProbe) {
    throw new Error("resolveLiveHubWsUrl requires explicit live probe mode");
  }
  if (config.hubWsUrl && config.hubWsUrl.length > 0) {
    return assertLoopbackHubUrl(config.hubWsUrl);
  }
  const fromEnv = process.env.AGY_ACP_LIVE_HUB_WS_URL?.trim();
  if (fromEnv) return assertLoopbackHubUrl(fromEnv);
  if (config.hubPort !== undefined && !Number.isNaN(config.hubPort)) {
    return hubWebSocketUrl(config.hubHost ?? "127.0.0.1", config.hubPort);
  }
  throw new Error(
    "live text probe requires loopback hub: --hub-port= or AGY_ACP_LIVE_HUB_WS_URL"
  );
}

function assertLoopbackHubUrl(href: string): string {
  const url = new URL(href);
  if (
    url.protocol !== "ws:" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/connect-websocket"
  ) {
    throw new Error("live text probe requires ws://127.0.0.1:<port>/connect-websocket");
  }
  return url.href;
}

/** Authorize only existing child directories in an operator-owned probe root. */
export async function createLiveWorkspaceGuard(): Promise<(cwd: string) => Promise<string>> {
  const root = process.env.AGY_ACP_LIVE_WORKSPACE_ROOT;
  if (!root || !isAbsolute(root)) {
    throw new Error("live text probe requires an absolute AGY_ACP_LIVE_WORKSPACE_ROOT");
  }
  const canonicalRoot = await realpath(root);
  if (!(await stat(canonicalRoot)).isDirectory()) {
    throw new Error("live text probe root must be a directory");
  }
  return async (cwd) => {
    if (!isAbsolute(cwd)) throw new Error("workspace path must be absolute");
    const canonicalCwd = await realpath(cwd);
    const child = relative(canonicalRoot, canonicalCwd);
    if (
      !child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child) ||
      !(await stat(canonicalCwd)).isDirectory()
    ) {
      throw new Error("workspace is outside the probe root");
    }
    return canonicalCwd;
  };
}


export async function resolveLiveMcpConfigRoot(): Promise<string> {
  const root = process.env.AGY_ACP_LIVE_MCP_CONFIG_ROOT;
  if (!root || !isAbsolute(root)) {
    throw new Error("MCP probe requires an absolute AGY_ACP_LIVE_MCP_CONFIG_ROOT");
  }
  const resolved = await realpath(root);
  const metadata = await stat(resolved);
  if (!metadata.isDirectory() || (metadata.mode & 0o077) !== 0 ||
      (process.getuid && metadata.uid !== process.getuid())) {
    throw new Error("MCP probe requires a private configuration directory owned by the operator");
  }
  return resolved;
}
