import type { CascadeStateUpdate } from "../protocol/messages.js";

export interface StartCascadeHubRequest {
  proposedCascadeId?: string;
  workspaceUris?: string[];
  requestedModel?: string;
  mcpTag?: string;
}

export interface StartCascadeHubResult {
  conversationId: string;
}

export interface SendCascadeMessageRequest {
  conversationId: string;
  text: string;
  turnId?: string;
}

export interface HubStreamSubscription {
  streamId: string;
  conversationId: string;
  subscriberId: string;
}

export interface SyntheticPermissionRequest {
  turnId: string;
  requestId: string;
}

export type HubStateUpdate = CascadeStateUpdate & {
  syntheticTurnId?: string;
  syntheticPermission?: SyntheticPermissionRequest;
};

export type HubUpdateHandler = (
  conversationId: string,
  update: HubStateUpdate,
  meta: { streamId: string }
) => void;

export type HubDisconnectHandler = () => void;

export interface HubBackend {
  readonly mode: "synthetic" | "live";
  connect(): Promise<void>;
  reconnect(): Promise<void>;
  close(): Promise<void>;
  onUpdate(handler: HubUpdateHandler): () => void;
  onDisconnect(handler: HubDisconnectHandler): () => void;
  startCascade(req: StartCascadeHubRequest): Promise<StartCascadeHubResult>;
  sendUserMessage(req: SendCascadeMessageRequest): Promise<void>;
  subscribeUpdates(req: {
    conversationId: string;
    subscriberId: string;
  }): Promise<HubStreamSubscription>;
  cancelStream(streamId: string): Promise<void>;
  resolveSyntheticPermission(
    conversationId: string,
    request: SyntheticPermissionRequest,
    allowed: boolean
  ): Promise<void>;
  cancelCascadeTurn(conversationId: string): Promise<void>;
  /** Harness: force WS drop without full adapter teardown. */
  forceDisconnect(): Promise<void>;
}