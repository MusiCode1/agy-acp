import type { CascadeStateUpdate } from "../protocol/messages.js";

export const HUB_PROJECT_BACKEND_LOCAL = "BACKEND_TYPE_LOCAL" as const;

export interface ProjectEnvironmentConfig {
  projectId: string;
  environmentId?: string;
  newEnvironmentArgs?: Record<string, unknown>;
  defaultProjectEnvironment?: Record<string, unknown>;
}

export interface HubProjectResource {
  folderUri: string;
}

export interface HubLocalProject {
  id: string;
  name: string;
  backendType: typeof HUB_PROJECT_BACKEND_LOCAL;
  projectResources: { resources: HubProjectResource[] };
}

export interface CreateProjectHubRequest {
  backend: typeof HUB_PROJECT_BACKEND_LOCAL;
  project: HubLocalProject;
}

export interface ReadProjectHubRequest {
  id: string;
}

export interface UpdateProjectHubRequest {
  project: HubLocalProject;
}

export interface DeleteProjectHubRequest {
  id: string;
  backend: typeof HUB_PROJECT_BACKEND_LOCAL;
}

export interface StartCascadeHubRequest {
  proposedCascadeId?: string;
  workspaceUris?: string[];
  projectEnvConfig?: ProjectEnvironmentConfig;
  requestedModel?: string;
  mcpTag?: string;
}

export interface StartCascadeHubResult {
  conversationId: string;
  proposedCascadeId: string;
}

export interface SendCascadeMessageRequest {
  conversationId: string;
  text: string;
  turnId?: string;
  requestMcpApproval?: boolean;
}

export interface HubStreamSubscription {
  streamId: string;
  conversationId: string;
  subscriberId: string;
}

export interface LiveMcpPermissionResponse {
  conversationId: string;
  trajectoryId: string;
  stepIndex: number;
  allow: boolean;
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

export interface HubProjectRpcClient {
  createProject(req: CreateProjectHubRequest): Promise<{ project?: HubLocalProject }>;
  readProject(id: string): Promise<{ project?: HubLocalProject }>;
  updateProject(req: UpdateProjectHubRequest): Promise<{ project?: HubLocalProject }>;
  deleteProject(req: DeleteProjectHubRequest): Promise<unknown>;
}

export interface HubBackend extends HubProjectRpcClient {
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
  getCascadeTrajectory?(conversationId: string): Promise<unknown>;
  resolveLiveMcpPermission?(response: LiveMcpPermissionResponse): Promise<void>;
  resolveSyntheticPermission(
    conversationId: string,
    request: SyntheticPermissionRequest,
    allowed: boolean
  ): Promise<void>;
  cancelCascadeTurn(conversationId: string): Promise<void>;
  /** Harness: force WS drop without full adapter teardown. */
  forceDisconnect(): Promise<void>;
}

export type LiveMcpProjectErrorCode =
  | "invalid_cwd"
  | "non_loopback_mcp_url"
  | "resource_order"
  | "config_write_failed"
  | "create_project_failed"
  | "read_project_mismatch"
  | "start_cascade_routing_conflict"
  | "delete_project_failed"
  | "update_project_failed"
  | "local_cleanup_failed"
  | "delete_after_start_forbidden"
  | "config_parent_inside_cwd"
  | "upstream_headers_forbidden";

export class LiveMcpProjectError extends Error {
  readonly code: LiveMcpProjectErrorCode;
  constructor(code: LiveMcpProjectErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LiveMcpProjectError";
    this.code = code;
  }
}