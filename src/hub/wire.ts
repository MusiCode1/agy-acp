export const SYNTHETIC_HUB_PROTOCOL = "agy-acp-fixture-v1";
export const SYNTHETIC_HUB_HEADER = "x-agy-acp-fixture";

/** Measured hub WebSocket framing (plan agent-runtime-shared-processes §תצפית). */

export const HUB_SERVICE = "exa.language_server_pb.LanguageServerService";

export type HubWireHeaders = Record<string, string | string[]>;

export type HubWireStart = {
  type: "start";
  streamId: string;
  procedure: string;
  stream?: boolean;
  headers?: HubWireHeaders;
  payload: unknown;
};

export type HubWireData = {
  type: "data";
  streamId: string;
  payload: unknown;
};

export type HubWireEnd = {
  type: "end" | "error";
  streamId: string;
  status?: number;
  statusCode?: number;
  code?: string;
  error?: unknown;
  payload?: { error?: unknown };
};

export type HubWireCancel = {
  type: "cancel";
  streamId: string;
};

export type HubWireInbound = HubWireData | HubWireEnd;

export type HubWireOutbound = HubWireStart | HubWireCancel;

export function parseHubWireMessage(raw: string): HubWireInbound | HubWireStart | HubWireCancel | null {
  try {
    const msg = JSON.parse(raw) as { type?: string };
    if (msg.type === "data" || msg.type === "end" || msg.type === "error" || msg.type === "start" || msg.type === "cancel") {
      return msg as HubWireInbound | HubWireStart | HubWireCancel;
    }
  } catch {
    return null;
  }
  return null;
}