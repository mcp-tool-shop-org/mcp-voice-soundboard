// @mcptoolshop/voice-soundboard-mcp
// Universal MCP server for voice soundboard

export { createServer, type ServerOptions } from "./server.js";
export {
  isLoopbackAddress,
  isLoopbackUrl,
  validateOutboundTtsEndpoint,
  validateHttpBindConfig,
  validateInboundMcpRequest,
  type InboundHttpSecurityConfig,
  type InboundHttpValidationResult,
} from "./httpSecurity.js";
export {
  type Backend,
  type BackendType,
  type BackendConfig,
  type BackendHealth,
  type SynthesisResult,
  MockBackend,
  NoneBackend,
  readBackendConfig,
  selectBackend,
} from "./backend.js";

// Smithery sandbox export — allows tool scanning without real backend
import { createServer } from "./server.js";
import { MockBackend } from "./backend.js";

export function createSandboxServer() {
  return createServer({ backend: new MockBackend() });
}
