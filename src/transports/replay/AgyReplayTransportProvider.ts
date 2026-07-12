import type { ProtocolTransport } from "../ProtocolTransport.js";
import type { TransportProvider } from "../TransportProvider.js";
import { AgyReplayTransport, type AgyReplayTransportOptions } from "./AgyReplayTransport.js";

export class AgyReplayTransportProvider implements TransportProvider {
  readonly kind = "replay";
  private readonly options: AgyReplayTransportOptions;

  constructor(options: AgyReplayTransportOptions) {
    this.options = options;
  }

  createTransport(): ProtocolTransport {
    return new AgyReplayTransport(this.options);
  }
}
