import type { ProtocolTransport } from "../ProtocolTransport.js";
import type { TransportProvider } from "../TransportProvider.js";
import { AgyHttpTransport, type AgyHttpTransportOptions } from "./AgyHttpTransport.js";

/** factory, זהה במבנה ל-StdioTransportProvider (claude-code). */
export class AgyTransportProvider implements TransportProvider {
  readonly kind = "http";

  private readonly options: AgyHttpTransportOptions;

  constructor(options: AgyHttpTransportOptions = {}) {
    this.options = options;
  }

  createTransport(): ProtocolTransport {
    return new AgyHttpTransport(this.options);
  }
}
