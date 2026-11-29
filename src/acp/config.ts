import { hubWebSocketUrl } from "../hub/WebSocketHubBackend.js";

export type SharedHubMode = "synthetic" | "live";

export interface SharedHubServerConfig {
  hubMode: SharedHubMode;
  experimentalSharedHub: boolean;
  /** Explicit synthetic opt-in (--synthetic-hub or env). */
  syntheticExplicit: boolean;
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

  const hubMode: SharedHubMode = requestedLive ? "live" : "synthetic";

  return {
    hubMode,
    experimentalSharedHub,
    syntheticExplicit,
    hubPort,
    hubHost,
    hubWsUrl,
  };
}

export function assertHubModeAllowed(config: SharedHubServerConfig): void {
  if (config.hubMode === "live") {
    throw new Error(
      "live shared hub remains blocked until independent runtime verification; " +
        "experimental flag does not enable live sharing"
    );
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