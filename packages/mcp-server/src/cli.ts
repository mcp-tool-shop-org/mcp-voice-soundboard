#!/usr/bin/env node
/**
 * CLI entrypoint — starts the MCP server over stdio or HTTP.
 *
 * Mode selection:
 * - PORT env var set → HTTP mode (for Fly.io / remote deployment)
 * - No PORT → STDIO mode (for local Claude Desktop / CLI usage)
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { defaultOutputRoot, type ArtifactMode } from "@mcptoolshop/voice-soundboard-core";
import { createServer, type ServerOptions } from "./server.js";
import { readBackendConfig, selectBackend, type Backend } from "./backend.js";
import {
  validateHttpBindConfig,
  validateInboundMcpRequest,
  type InboundHttpSecurityConfig,
} from "./httpSecurity.js";
import { runCompassCliArgs } from "./compass.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(__dirname, "..", "package.json"), "utf-8"));

const SERVER_NAME = "voice-soundboard-mcp";

function parseCliFlags(argv: string[]): {
  artifactMode?: ArtifactMode;
  outputRoot?: string;
  ambient?: boolean;
  maxConcurrent?: number;
  requestTimeoutMs?: number;
  retentionMinutes?: number;
  host?: string;
} {
  let artifactMode: ArtifactMode | undefined;
  let outputRoot: string | undefined;
  let ambient: boolean | undefined;
  let maxConcurrent: number | undefined;
  let requestTimeoutMs: number | undefined;
  let retentionMinutes: number | undefined;
  let host: string | undefined;

  for (const arg of argv) {
    if (arg.startsWith("--artifact=")) {
      const val = arg.slice("--artifact=".length);
      if (val === "path" || val === "base64") {
        artifactMode = val;
      }
    }
    if (arg.startsWith("--output-dir=")) {
      outputRoot = arg.slice("--output-dir=".length);
    }
    if (arg === "--ambient") {
      ambient = true;
    }
    if (arg.startsWith("--max-concurrent=")) {
      const val = parseInt(arg.slice("--max-concurrent=".length), 10);
      if (val > 0) maxConcurrent = val;
    }
    if (arg.startsWith("--timeout=")) {
      const val = parseInt(arg.slice("--timeout=".length), 10);
      if (val > 0) requestTimeoutMs = val;
    }
    if (arg.startsWith("--retention-minutes=")) {
      const val = parseInt(arg.slice("--retention-minutes=".length), 10);
      if (val >= 0) retentionMinutes = val;
    }
    if (arg.startsWith("--host=")) {
      const val = arg.slice("--host=".length).trim();
      if (val) host = val;
    }
  }

  return { artifactMode, outputRoot, ambient, maxConcurrent, requestTimeoutMs, retentionMinutes, host };
}

function buildServerOptions(backend: Backend, flags: ReturnType<typeof parseCliFlags>): ServerOptions {
  return {
    backend,
    defaultArtifactMode: flags.artifactMode,
    outputRoot: flags.outputRoot ?? defaultOutputRoot(),
    ambient: flags.ambient,
    maxConcurrent: flags.maxConcurrent,
    requestTimeoutMs: flags.requestTimeoutMs,
    retentionMinutes: flags.retentionMinutes,
  };
}

async function startHttpServer(backend: Backend, flags: ReturnType<typeof parseCliFlags>, port: number): Promise<void> {
  const bindHost = flags.host ?? process.env.VOICE_SOUNDBOARD_HOST ?? "127.0.0.1";
  const allowedOrigins = (process.env.VOICE_SOUNDBOARD_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const authToken = process.env.VOICE_SOUNDBOARD_MCP_AUTH_TOKEN?.trim() || undefined;
  const allowUnauthenticatedRemote = process.env.VOICE_SOUNDBOARD_ALLOW_UNAUTHENTICATED_REMOTE === "true";

  const securityConfig: InboundHttpSecurityConfig = {
    bindHost,
    allowedOrigins,
    authToken,
    allowUnauthenticatedRemote,
  };

  const bindCheck = validateHttpBindConfig(securityConfig);
  if (!bindCheck.ok) {
    throw new Error(bindCheck.reason);
  }

  const { default: express } = await import("express");

  const app = express();
  app.use(express.json());

  // Scoped CORS + DNS-rebinding + Bearer auth guard (never emits wildcard '*')
  app.use((req, res, next) => {
    if (req.path === "/health") {
      next();
      return;
    }

    const validation = validateInboundMcpRequest(
      {
        host: req.headers.host,
        origin: req.headers.origin,
        authorization: req.headers.authorization,
      },
      securityConfig,
    );

    if (validation.corsOrigin) {
      res.setHeader("Access-Control-Allow-Origin", validation.corsOrigin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, mcp-session-id");
      res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");
    }

    if (req.method === "OPTIONS") {
      if (req.headers.origin && !validation.corsOrigin) {
        res.status(403).json({ error: "Origin not allowed" });
        return;
      }
      res.status(204).end();
      return;
    }

    if (!validation.allowed) {
      res.status(validation.statusCode ?? 403).json({ error: validation.error ?? "Forbidden" });
      return;
    }

    next();
  });

  // Health check for Fly.io / load balancers
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", server: SERVER_NAME, version: pkg.version });
  });

  // Session management
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  app.post("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let transport: StreamableHTTPServerTransport;

    if (sessionId && sessions.has(sessionId)) {
      transport = sessions.get(sessionId)!;
    } else if (!sessionId) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, transport);
          console.error(`[${SERVER_NAME}] Session created: ${id}`);
        },
      });
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid) {
          sessions.delete(sid);
          console.error(`[${SERVER_NAME}] Session closed: ${sid}`);
        }
      };
      const server = createServer(buildServerOptions(backend, flags));
      await server.connect(transport);
    } else {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  });

  app.get("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (!sessionId || !sessions.has(sessionId)) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    await sessions.get(sessionId)!.handleRequest(req, res);
  });

  app.delete("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (!sessionId || !sessions.has(sessionId)) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    await sessions.get(sessionId)!.handleRequest(req, res);
  });

  app.listen(port, bindHost, () => {
    console.error(`[${SERVER_NAME}] Transport: HTTP (Streamable)`);
    console.error(`[${SERVER_NAME}] Listening on http://${bindHost}:${port}/mcp`);
    console.error(`[${SERVER_NAME}] Health check: http://${bindHost}:${port}/health`);
  });
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  if (argv[0] === "compass") {
    const result = runCompassCliArgs(argv.slice(1));
    if (result.action === "error") {
      console.error(result.message);
    } else {
      console.log(result.message);
    }
    process.exit(result.exitCode);
  }

  if (argv.includes("--version") || argv.includes("-V")) {
    console.log(`voice-soundboard-mcp ${pkg.version}`);
    process.exit(0);
  }

  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(`voice-soundboard-mcp ${pkg.version} — MCP server for text-to-speech

Usage:
  voice-soundboard-mcp [options]         Start MCP server (stdio)
  PORT=8080 voice-soundboard-mcp         Start MCP server (HTTP)
  voice-soundboard-mcp compass [options] Generate Tool Compass (v2.6.0+) gateway or client config

Options:
  --version, -V                  Print version and exit
  --help, -h                     Show this help
  --backend=<type>               Backend: http | python | mock | none
                                 (default: http if VOICE_SOUNDBOARD_TTS_URL is set,
                                 else python if available, else mock)
  --artifact=<mode>              Delivery: path | base64 (default: path)
  --output-dir=<path>            Audio output directory (default: <tmpdir>/voice-soundboard)
  --ambient                      Enable inner monologue system
  --max-concurrent=<n>           Max concurrent synthesis (default: 1)
  --timeout=<ms>                 Request timeout in ms (default: 20000)
  --retention-minutes=<n>        Audio file retention (default: 240; 0 = keep forever)
  --host=<addr>                  HTTP bind interface when PORT is set (default: 127.0.0.1)
  --redact-outbound              Redact secrets/PII before sending text to HTTP TTS backend

Environment variables:
  PORT                              Set to enable HTTP mode
  VOICE_SOUNDBOARD_HOST             HTTP bind host (default: 127.0.0.1)
  VOICE_SOUNDBOARD_ALLOWED_ORIGINS  Comma-separated CORS Origin allowlist for HTTP mode
  VOICE_SOUNDBOARD_MCP_AUTH_TOKEN   Bearer token required on /mcp (mandatory on non-loopback binds)
  VOICE_SOUNDBOARD_TTS_URL          HTTP backend URL (selects the HTTP backend)
  VOICE_SOUNDBOARD_TTS_TOKEN        Bearer token for the HTTP backend (requires https:// off-loopback)
  VOICE_SOUNDBOARD_REDACT_OUTBOUND  1 to redact secrets/PII before outbound HTTP TTS calls
  VOICE_SOUNDBOARD_HTTP_TIMEOUT     HTTP backend timeout in ms
  VOICE_SOUNDBOARD_PYTHON           Python command for the bridge
  VOICE_SOUNDBOARD_PYTHON_MODULE    Python bridge module
  VOICE_SOUNDBOARD_OUTPUT_DIR       Output directory for the Python bridge
  VOICE_SOUNDBOARD_AMBIENT_ENABLED  1 to enable ambient mode`);
    process.exit(0);
  }

  const backendConfig = readBackendConfig(argv);
  const flags = parseCliFlags(argv);

  const backend = await selectBackend(backendConfig);
  console.error(`[${SERVER_NAME}] Backend: ${backend.type} (ready: ${backend.ready})`);

  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : undefined;

  if (port) {
    await startHttpServer(backend, flags, port);
  } else {
    const server = createServer(buildServerOptions(backend, flags));
    const transport = new StdioServerTransport();
    console.error(`[${SERVER_NAME}] Transport: stdio`);
    await server.connect(transport);
  }
}

main().catch((error) => {
  console.error("voice-soundboard-mcp fatal:", error);
  process.exit(1);
});
