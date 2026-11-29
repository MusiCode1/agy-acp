import type {
  CreateProjectHubRequest,
  DeleteProjectHubRequest,
  HubBackend,
  HubDisconnectHandler,
  HubLocalProject,
  LiveMcpPermissionResponse,
  HubStreamSubscription,
  HubUpdateHandler,
  SyntheticPermissionRequest,
  SendCascadeMessageRequest,
  StartCascadeHubRequest,
  StartCascadeHubResult,
  UpdateProjectHubRequest,
} from "./types.js";
import { SharedHubWebSocketClient } from "./SharedHubWebSocketClient.js";

export function hubWebSocketUrl(host: string, port: number, path = "/connect-websocket"): string {
  return `ws://${host}:${port}${path}`;
}

/** HubBackend over real WebSocket — requires a local synthetic fixture. */
export class WebSocketHubBackend implements HubBackend {
  readonly mode: "live" | "synthetic";
  readonly #client: SharedHubWebSocketClient;

  constructor(options: {
    url: string;
    mode: "live" | "synthetic";
    liveTextProbe?: boolean;
  }) {
    this.mode = options.mode;
    this.#client = new SharedHubWebSocketClient(options);
  }

  get client(): SharedHubWebSocketClient {
    return this.#client;
  }

  onUpdate(handler: HubUpdateHandler): () => void {
    return this.#client.onUpdate(handler);
  }

  onDisconnect(handler: HubDisconnectHandler): () => void {
    return this.#client.onDisconnect(handler);
  }

  async connect(): Promise<void> {
    await this.#client.connect();
  }

  async reconnect(): Promise<void> {
    await this.#client.reconnect();
  }

  async close(): Promise<void> {
    await this.#client.close();
  }

  async forceDisconnect(): Promise<void> {
    await this.#client.forceDisconnect();
  }

  async startCascade(req: StartCascadeHubRequest): Promise<StartCascadeHubResult> {
    return this.#client.startCascade(req);
  }

  async getCascadeTrajectory(conversationId: string): Promise<unknown> {
    return this.#client.getCascadeTrajectory(conversationId);
  }

  async resolveLiveMcpPermission(response: LiveMcpPermissionResponse): Promise<void> {
    await this.#client.resolveLiveMcpPermission(response);
  }

  async sendUserMessage(req: SendCascadeMessageRequest): Promise<void> {
    return this.#client.sendUserMessage(req);
  }

  async subscribeUpdates(req: {
    conversationId: string;
    subscriberId: string;
  }): Promise<HubStreamSubscription> {
    return this.#client.subscribeUpdates(req);
  }

  async cancelStream(streamId: string): Promise<void> {
    return this.#client.cancelStream(streamId);
  }

  async resolveSyntheticPermission(
    conversationId: string,
    request: SyntheticPermissionRequest,
    allowed: boolean
  ): Promise<void> {
    return this.#client.resolveSyntheticPermission(conversationId, request, allowed);
  }

  async cancelCascadeTurn(conversationId: string): Promise<void> {
    return this.#client.cancelCascadeTurn(conversationId);
  }

  async createProject(req: CreateProjectHubRequest): Promise<{ project?: HubLocalProject }> {
    return this.#client.createProject(req);
  }

  async readProject(id: string): Promise<{ project?: HubLocalProject }> {
    return this.#client.readProject(id);
  }

  async updateProject(req: UpdateProjectHubRequest): Promise<{ project?: HubLocalProject }> {
    return this.#client.updateProject(req);
  }

  async deleteProject(req: DeleteProjectHubRequest): Promise<unknown> {
    return this.#client.deleteProject(req);
  }
}