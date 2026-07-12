import type { ProviderCapabilities } from "../contract.js";

/**
 * MVP capabilities — permission/resume/list/delete/images/mcp/setConfigOption
 * לא בסקופ ה-slice הזה (ר' brief §2). כל השאר false; close=true (transport
 * spawn-based, stop() תמיד יכול להרוג את התהליך).
 */
export const AGY_CAPABILITIES: ProviderCapabilities = {
  resume: false,
  list: false,
  delete: false,
  close: true,
  permissions: false,
  images: false,
  tools: false,
  diff: false,
  revert: false,
  fs: false,
  terminal: false,
  mcpExternal: false,
  mcpEmbedded: false,
  setConfigOption: false,
};
