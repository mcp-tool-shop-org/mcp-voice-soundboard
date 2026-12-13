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
export {
  COMPASS_MODES,
  COMPASS_EMBEDDERS,
  COMPASS_CLIENTS,
  COMPASS_RUNNERS,
  STUDIO_SERVER_IDS,
  VOICE_BACKEND_TYPES,
  COMPASS_PRESET_SERVERS,
  VOICE_COMPASS_KEYWORDS,
  VOICE_COMPASS_BACKEND,
  COMPASS_HELP_TEXT,
  CompassOptionError,
  buildCompassConfig,
  buildCompassClientConfig,
  writeCompassConfigFile,
  parseCompassCliArgs,
  runCompassCliArgs,
  type CompassMode,
  type CompassEmbedder,
  type CompassClient,
  type CompassRunner,
  type StudioServerId,
  type CompassStdioBackend,
  type CompassGatewayConfig,
  type BuildCompassConfigOptions,
  type BuildCompassClientConfigOptions,
  type ParsedCompassCliArgs,
} from "./compass.js";

// Smithery sandbox export — allows tool scanning without real backend
import { createServer } from "./server.js";
import { MockBackend } from "./backend.js";

export function createSandboxServer() {
  return createServer({ backend: new MockBackend() });
}
