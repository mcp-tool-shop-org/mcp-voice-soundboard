#!/usr/bin/env node
/**
 * CLI entrypoint — starts the MCP server over stdio or HTTP.
 *
 * Mode selection:
 * - PORT env var set → HTTP mode (for Fly.io / remote deployment)
 * - No PORT → STDIO mode (for local Claude Desktop / CLI usage)
 */

import { readFileSync, realpathSync } from "node:fs";
import type { Server as HttpServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { defaultOutputRoot, type ArtifactMode } from "@mcptoolshop/voice-soundboard-core";
import { createServer, type ServerOptions } from "./server.js";
import {
  BackendConfigError,
  VALID_BACKEND_TYPES,
  isBackendType,
  readBackendConfig,
  selectBackend,
  type Backend,
  type BackendType,
} from "./backend.js";
import {
  validateHttpBindConfig,
  validateInboundMcpRequest,
  type InboundHttpSecurityConfig,
} from "./httpSecurity.js";
import { runCompassCliArgs } from "./compass.js";
import {
  DEFAULT_RETENTION_MINUTES,
  startRetentionTimer,
  type RetentionHandle,
} from "./retention.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(__dirname, "..", "package.json"), "utf-8"));

const SERVER_NAME = "voice-soundboard-mcp";
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 4_000;
export const DEFAULT_MAX_HTTP_SESSIONS = 64;
export const DEFAULT_HTTP_SESSION_TTL_MS = 30 * 60_000;

/** CLI usage / option validation error mapped to exit code 2. */
export class CliUsageError extends Error {
  readonly exitCode = 2;

  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export interface ParsedCliFlags {
  backend?: BackendType;
  artifactMode?: ArtifactMode;
  outputRoot?: string;
  ambient?: boolean;
  maxConcurrent?: number;
  requestTimeoutMs?: number;
  retentionMinutes?: number;
  host?: string;
  redactOutbound?: boolean;
}

export type ParsedCliCommand =
  | { readonly action: "help" }
  | { readonly action: "version" }
  | { readonly action: "run"; readonly flags: ParsedCliFlags };

export const CLI_HELP_TEXT = `voice-soundboard-mcp ${pkg.version} — MCP server for text-to-speech

Usage:
  voice-soundboard-mcp [options]         Start MCP server (stdio)
  PORT=8080 voice-soundboard-mcp         Start MCP server (HTTP)
  voice-soundboard-mcp compass [options] Generate Tool Compass (v2.6.0+) gateway or client config

Options:
  --version, -V, -v              Print version and exit
  --help, -h                     Show this help
  --backend=<type>               Backend: http | python | mock | none
                                 (default: VOICE_SOUNDBOARD_BACKEND, else http if
                                 VOICE_SOUNDBOARD_TTS_URL is set, else python if available, else mock)
  --artifact=<mode>              Delivery: path | base64 (default: path)
  --output-dir=<path>            Audio output directory (default: <tmpdir>/voice-soundboard)
  --ambient                      Enable inner monologue system
  --max-concurrent=<n>           Max concurrent synthesis (default: 1)
  --timeout=<ms>                 Request timeout in ms (default: 20000)
  --retention-minutes=<n>        Audio file retention (default: 240; 0 = keep forever)
  --host=<addr>                  HTTP bind interface when PORT is set (default: 127.0.0.1)
  --redact-outbound              Redact secrets/PII before sending text to HTTP TTS backend

Environment variables:
  PORT                              Set to enable HTTP mode (1-65535)
  VOICE_SOUNDBOARD_BACKEND          Default backend when --backend is not set (http | python | mock | none)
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
  VOICE_SOUNDBOARD_AMBIENT_ENABLED  1 to enable ambient mode`;

function parseStrictInt(raw: string, flagName: string, min: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliUsageError(`Invalid ${flagName} value "${raw}". Expected an integer >= ${min}.`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new CliUsageError(`Invalid ${flagName} value "${raw}". Expected an integer >= ${min}.`);
  }
  return value;
}

/**
 * Strictly parse CLI flags using Node's built-in `parseArgs`.
 * Accepts both `--flag=value` and `--flag value` syntax, plus `-v`, `-V`, `--version`, `-h`, `--help`.
 * Throws `CliUsageError` (exit code 2) on unknown flags, positionals, or invalid values.
 */
export function parseCliArgs(argv: string[]): ParsedCliCommand {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      tokens: true,
      options: {
        version: { type: "boolean", short: "V" },
        v: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
        backend: { type: "string" },
        artifact: { type: "string" },
        "output-dir": { type: "string" },
        ambient: { type: "boolean" },
        "max-concurrent": { type: "string" },
        timeout: { type: "string" },
        "retention-minutes": { type: "string" },
        host: { type: "string" },
        "redact-outbound": { type: "boolean" },
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new CliUsageError(msg);
  }

  for (const token of parsed.tokens ?? []) {
    if (token.kind === "option" && token.rawName === "--v") {
      throw new CliUsageError("Unknown option '--v'. Use '-v', '-V', or '--version'.");
    }
  }

  const values = parsed.values as Record<string, string | boolean | undefined>;

  if (values.help === true) {
    return { action: "help" };
  }
  if (values.version === true || values.v === true) {
    return { action: "version" };
  }

  const flags: ParsedCliFlags = {};

  if (typeof values.backend === "string") {
    const raw = values.backend.trim();
    if (!isBackendType(raw)) {
      throw new CliUsageError(
        `Invalid --backend value "${values.backend}". Expected one of: ${VALID_BACKEND_TYPES.join(", ")}.`,
      );
    }
    flags.backend = raw;
  }

  if (typeof values.artifact === "string") {
    const raw = values.artifact.trim();
    if (raw !== "path" && raw !== "base64") {
      throw new CliUsageError(
        `Invalid --artifact value "${values.artifact}". Expected "path" or "base64".`,
      );
    }
    flags.artifactMode = raw;
  }

  if (typeof values["output-dir"] === "string") {
    const raw = values["output-dir"].trim();
    if (!raw) {
      throw new CliUsageError("Invalid --output-dir value: path must not be empty.");
    }
    flags.outputRoot = raw;
  }

  if (values.ambient === true) {
    flags.ambient = true;
  }

  if (typeof values["max-concurrent"] === "string") {
    flags.maxConcurrent = parseStrictInt(values["max-concurrent"], "--max-concurrent", 1);
  }

  if (typeof values.timeout === "string") {
    flags.requestTimeoutMs = parseStrictInt(values.timeout, "--timeout", 1);
  }

  if (typeof values["retention-minutes"] === "string") {
    flags.retentionMinutes = parseStrictInt(values["retention-minutes"], "--retention-minutes", 0);
  }

  if (typeof values.host === "string") {
    const raw = values.host.trim();
    if (!raw) {
      throw new CliUsageError("Invalid --host value: host must not be empty.");
    }
    flags.host = raw;
  }

  if (values["redact-outbound"] === true) {
    flags.redactOutbound = true;
  }

  return { action: "run", flags };
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Validate `PORT` environment variable as an integer in 1..65535 when set. */
export function parsePortEnv(rawPort: string | undefined): number | undefined {
  if (rawPort === undefined || rawPort.trim() === "") {
    return undefined;
  }
  const trimmed = rawPort.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliUsageError(
      `Invalid PORT "${rawPort}". Expected an integer between 1 and 65535.`,
    );
  }
  const port = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new CliUsageError(
      `Invalid PORT "${rawPort}". Expected an integer between 1 and 65535.`,
    );
  }
  return port;
}

export function buildServerOptions(backend: Backend, flags: ParsedCliFlags): ServerOptions {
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

// ── Idempotent Stdio Lifecycle Teardown ──

export interface StdioLifecycleTarget {
  readonly stdin: NodeJS.EventEmitter;
  readonly processEvents: NodeJS.EventEmitter;
  readonly transport: { onclose?: () => void };
  readonly onTeardown: (reason: string) => Promise<void> | void;
  readonly exit?: (code: number) => void;
  readonly exitOnTeardown?: boolean;
  readonly hardExitTimeoutMs?: number;
}

export interface StdioLifecycleHandle {
  /** Trigger idempotent teardown programmatically. */
  teardown(reason: string): Promise<void>;
  /** Detach all stdin, transport, and signal listeners without running teardown. */
  dispose(): void;
}

/**
 * Attach uniform, idempotent stdio teardown across `transport.onclose`,
 * `process.stdin` `end` and `close`, `SIGINT`, and `SIGTERM`.
 *
 * Guarded against re-entrancy with a bounded `.unref()` hard-exit safety timer
 * when `exitOnTeardown` is true. Never writes diagnostics to `process.stdout`.
 */
export function attachStdioLifecycle(target: StdioLifecycleTarget): StdioLifecycleHandle {
  let teardownPromise: Promise<void> | null = null;
  let disposed = false;

  const hardTimeoutMs = target.hardExitTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const exitFn = target.exit ?? ((code: number) => process.exit(code));
  const shouldExit = target.exitOnTeardown ?? false;

  const prevOnClose = target.transport.onclose;

  const onStdinEnd = (): void => {
    void teardown("stdin-end");
  };
  const onStdinClose = (): void => {
    void teardown("stdin-close");
  };
  const onSigInt = (): void => {
    void teardown("SIGINT");
  };
  const onSigTerm = (): void => {
    void teardown("SIGTERM");
  };
  const wrappedOnClose = (): void => {
    prevOnClose?.();
    void teardown("transport-close");
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    target.stdin.off("end", onStdinEnd);
    target.stdin.off("close", onStdinClose);
    target.processEvents.off("SIGINT", onSigInt);
    target.processEvents.off("SIGTERM", onSigTerm);
    if (target.transport.onclose === wrappedOnClose) {
      target.transport.onclose = prevOnClose;
    }
  };

  const teardown = (reason: string): Promise<void> => {
    if (teardownPromise) return teardownPromise;

    dispose();

    let exited = false;
    const finishExit = (code: number): void => {
      if (!shouldExit || exited) return;
      exited = true;
      exitFn(code);
    };

    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    if (shouldExit && hardTimeoutMs > 0) {
      safetyTimer = setTimeout(() => {
        console.error(
          `[${SERVER_NAME}] Teardown timed out after ${hardTimeoutMs}ms (${reason}); forcing exit`,
        );
        finishExit(1);
      }, hardTimeoutMs);
      safetyTimer.unref();
    }

    teardownPromise = Promise.resolve()
      .then(() => target.onTeardown(reason))
      .then(
        () => {
          if (safetyTimer) clearTimeout(safetyTimer);
          finishExit(0);
        },
        (err) => {
          if (safetyTimer) clearTimeout(safetyTimer);
          console.error(`[${SERVER_NAME}] Teardown error (${reason}):`, err);
          finishExit(1);
        },
      );

    return teardownPromise;
  };

  target.transport.onclose = wrappedOnClose;
  target.stdin.on("end", onStdinEnd);
  target.stdin.on("close", onStdinClose);
  target.processEvents.on("SIGINT", onSigInt);
  target.processEvents.on("SIGTERM", onSigTerm);

  const readableStdin = target.stdin as NodeJS.EventEmitter & {
    readableEnded?: boolean;
    destroyed?: boolean;
  };
  if (readableStdin.readableEnded || readableStdin.destroyed) {
    void teardown("stdin-ended");
  }

  return { teardown, dispose };
}

// ── Streamable HTTP Server ──

export interface StartHttpServerOptions {
  /** Override inbound HTTP security config (defaults to env vars). */
  readonly securityConfig?: Partial<InboundHttpSecurityConfig>;
  /** Register SIGINT/SIGTERM shutdown hooks (default: true). */
  readonly registerSignalHandlers?: boolean;
  /** Event emitter for signals (default: `process`). */
  readonly signalTarget?: NodeJS.EventEmitter;
  /** Whether SIGINT/SIGTERM should call `exit` after shutdown (default: false). */
  readonly exitOnSignal?: boolean;
  /** Exit callback used when `exitOnSignal` is true (default: `process.exit`). */
  readonly exit?: (code: number) => void;
  /** Bounded hard-exit timeout in ms for signal shutdown (default: 4000). */
  readonly hardExitTimeoutMs?: number;
  /** Maximum concurrent Streamable HTTP sessions (default: 64 or VOICE_SOUNDBOARD_MAX_HTTP_SESSIONS). */
  readonly maxSessions?: number;
  /** Idle TTL in ms before abandoned Streamable HTTP sessions are evicted (default: 30m or VOICE_SOUNDBOARD_HTTP_SESSION_TTL_MS). */
  readonly sessionIdleTtlMs?: number;
  /** Optional sweep interval override in ms for tests (default: clamped to [100ms, 30_000ms]). */
  readonly sessionSweepIntervalMs?: number;
}

export interface RunningHttpServer {
  readonly httpServer: HttpServer;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  /** Number of currently active Streamable HTTP MCP sessions. */
  activeSessionCount(): number;
  /** True while the process-level retention cleanup timer is active. */
  isRetentionTimerActive(): boolean;
  /** Idempotently close active sessions, stop retention timers, close HTTP listener, and close backend. */
  close(): Promise<void>;
}

interface ActiveHttpSession {
  readonly transport: StreamableHTTPServerTransport;
  readonly server: ReturnType<typeof createServer>;
  lastActivityMs: number;
}

function jsonRpcError(code: number, message: string): {
  readonly jsonrpc: "2.0";
  readonly error: { readonly code: number; readonly message: string };
  readonly id: null;
} {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

function isInitializeBody(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  if (Array.isArray(body)) {
    return body.some((item) => isInitializeBody(item));
  }
  const msg = body as Record<string, unknown>;
  return msg.jsonrpc === "2.0" && msg.method === "initialize";
}

export async function startHttpServer(
  backend: Backend,
  flags: ParsedCliFlags,
  port: number,
  options: StartHttpServerOptions = {},
): Promise<RunningHttpServer> {
  const bindHost =
    options.securityConfig?.bindHost ??
    flags.host ??
    process.env.VOICE_SOUNDBOARD_HOST ??
    "127.0.0.1";
  const allowedOrigins =
    options.securityConfig?.allowedOrigins ??
    (process.env.VOICE_SOUNDBOARD_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const authToken =
    options.securityConfig && "authToken" in options.securityConfig
      ? options.securityConfig.authToken
      : process.env.VOICE_SOUNDBOARD_MCP_AUTH_TOKEN?.trim() || undefined;
  const allowUnauthenticatedRemote =
    options.securityConfig?.allowUnauthenticatedRemote ??
    process.env.VOICE_SOUNDBOARD_ALLOW_UNAUTHENTICATED_REMOTE === "true";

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

  // Scoped CORS + DNS-rebinding + Bearer auth guard BEFORE body parsing (never emits wildcard '*')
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
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Accept, Authorization, mcp-session-id, mcp-protocol-version, last-event-id",
      );
      res.setHeader(
        "Access-Control-Expose-Headers",
        "mcp-session-id, mcp-protocol-version",
      );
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

  app.use(express.json());
  app.use((err: unknown, _req: import("express").Request, res: import("express").Response, next: import("express").NextFunction) => {
    const httpErr = err as { type?: string; status?: number; statusCode?: number } | null;
    const status = httpErr?.status ?? httpErr?.statusCode;
    if (httpErr?.type === "entity.too.large" || status === 413) {
      res.status(413).json(jsonRpcError(-32600, "Payload too large"));
      return;
    }
    if (httpErr?.type === "entity.parse.failed" || (err instanceof SyntaxError && status === 400)) {
      res.status(400).json(jsonRpcError(-32700, "Parse error: invalid JSON"));
      return;
    }
    next(err);
  });

  // Health check for Fly.io / load balancers
  app.get("/health", (_req, res) => {
    res.json({ status: "ok", server: SERVER_NAME, version: pkg.version });
  });

  // Single process-level retention cleanup timer shared across HTTP sessions
  const outputRoot = flags.outputRoot ?? defaultOutputRoot();
  const retentionMinutes = flags.retentionMinutes ?? DEFAULT_RETENTION_MINUTES;
  let retentionHandle: RetentionHandle | undefined;
  if (outputRoot && retentionMinutes > 0) {
    retentionHandle = startRetentionTimer(outputRoot, retentionMinutes);
  }

  // Session management with bounded capacity and idle TTL eviction
  const envMaxSessions = parsePositiveIntEnv(
    process.env.VOICE_SOUNDBOARD_MAX_HTTP_SESSIONS,
    DEFAULT_MAX_HTTP_SESSIONS,
  );
  const envSessionTtlMs = parsePositiveIntEnv(
    process.env.VOICE_SOUNDBOARD_HTTP_SESSION_TTL_MS,
    DEFAULT_HTTP_SESSION_TTL_MS,
  );
  const maxSessions = Math.max(1, Math.floor(options.maxSessions ?? envMaxSessions));
  const sessionIdleTtlMs = Math.max(1, Math.floor(options.sessionIdleTtlMs ?? envSessionTtlMs));
  const sessionSweepIntervalMs = Math.min(
    30_000,
    Math.max(
      50,
      Math.floor(options.sessionSweepIntervalMs ?? Math.floor(sessionIdleTtlMs / 2)),
    ),
  );

  const sessions = new Map<string, ActiveHttpSession>();

  const closeSessionEntry = async (id: string, entry: ActiveHttpSession, reason: string): Promise<void> => {
    sessions.delete(id);
    await entry.transport.close().catch(() => {});
    await entry.server.close().catch(() => {});
    console.error(`[${SERVER_NAME}] Session evicted (${reason}): ${id}`);
  };

  const evictExpiredSessions = (now: number = Date.now()): void => {
    for (const [id, entry] of sessions.entries()) {
      if (now - entry.lastActivityMs >= sessionIdleTtlMs) {
        void closeSessionEntry(id, entry, "idle-ttl");
      }
    }
  };

  let sessionSweepTimer: ReturnType<typeof setInterval> | undefined = setInterval(() => {
    evictExpiredSessions();
  }, sessionSweepIntervalMs);
  sessionSweepTimer.unref();

  app.post("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let transport: StreamableHTTPServerTransport;
    let createdServer: ReturnType<typeof createServer> | undefined;

    if (sessionId && sessions.has(sessionId)) {
      const entry = sessions.get(sessionId)!;
      entry.lastActivityMs = Date.now();
      transport = entry.transport;
    } else if (!sessionId) {
      if (!isInitializeBody(req.body)) {
        res.status(400).json(jsonRpcError(-32000, "Bad Request: No valid session ID provided"));
        return;
      }

      evictExpiredSessions();
      if (sessions.size >= maxSessions) {
        res.status(503).json({ error: "Too many active MCP sessions" });
        return;
      }

      const server = createServer({
        ...buildServerOptions(backend, flags),
        outputRoot,
        // Process-level retention timer handles cleanup; avoid leaking per-session intervals
        retentionMinutes: 0,
      });
      createdServer = server;

      let sessionClosed = false;
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, { transport, server, lastActivityMs: Date.now() });
          console.error(`[${SERVER_NAME}] Session created: ${id}`);
        },
      });
      await server.connect(transport);
      const prevOnClose = transport.onclose;
      transport.onclose = () => {
        prevOnClose?.();
        if (sessionClosed) return;
        sessionClosed = true;
        const sid = transport.sessionId;
        if (sid) {
          sessions.delete(sid);
          console.error(`[${SERVER_NAME}] Session closed: ${sid}`);
        }
        server.stopRetention();
      };
    } else {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    await transport.handleRequest(req, res, req.body);

    if (createdServer && !transport.sessionId) {
      await transport.close().catch(() => {});
      await createdServer.close().catch(() => {});
    }
  });

  app.get("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (!sessionId) {
      res.status(400).json(jsonRpcError(-32000, "Bad Request: Missing mcp-session-id header"));
      return;
    }
    if (!sessions.has(sessionId)) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const entry = sessions.get(sessionId)!;
    entry.lastActivityMs = Date.now();
    await entry.transport.handleRequest(req, res);
  });

  app.delete("/mcp", async (req, res) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (!sessionId) {
      res.status(400).json(jsonRpcError(-32000, "Bad Request: Missing mcp-session-id header"));
      return;
    }
    if (!sessions.has(sessionId)) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const entry = sessions.get(sessionId)!;
    entry.lastActivityMs = Date.now();
    await entry.transport.handleRequest(req, res);
  });

  const httpServer = await new Promise<HttpServer>((resolveListen, rejectListen) => {
    const srv = app.listen(port, bindHost, () => {
      resolveListen(srv);
    });
    srv.once("error", (err) => {
      if (sessionSweepTimer) {
        clearInterval(sessionSweepTimer);
        sessionSweepTimer = undefined;
      }
      if (retentionHandle) {
        retentionHandle.stop();
        retentionHandle = undefined;
      }
      rejectListen(err);
    });
  });

  const address = httpServer.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const hostForUrl = bindHost.includes(":") ? `[${bindHost}]` : bindHost;
  const baseUrl = `http://${hostForUrl}:${actualPort}`;

  console.error(`[${SERVER_NAME}] Transport: HTTP (Streamable)`);
  console.error(`[${SERVER_NAME}] Listening on ${baseUrl}/mcp`);
  console.error(`[${SERVER_NAME}] Health check: ${baseUrl}/health`);

  const registerSignals = options.registerSignalHandlers ?? true;
  const signalTarget = options.signalTarget ?? process;
  const exitOnSignal = options.exitOnSignal ?? false;
  const exitFn = options.exit ?? ((code: number) => process.exit(code));
  const hardTimeoutMs = options.hardExitTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

  let closePromise: Promise<void> | null = null;

  const detachSignals = (): void => {
    if (!registerSignals) return;
    signalTarget.off("SIGINT", onSignal);
    signalTarget.off("SIGTERM", onSignal);
  };

  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    detachSignals();

    closePromise = (async () => {
      if (sessionSweepTimer) {
        clearInterval(sessionSweepTimer);
        sessionSweepTimer = undefined;
      }
      if (retentionHandle) {
        retentionHandle.stop();
        retentionHandle = undefined;
      }

      const activeEntries = [...sessions.entries()];
      sessions.clear();
      await Promise.allSettled(
        activeEntries.map(async ([, entry]) => {
          try {
            await entry.transport.close();
          } finally {
            await entry.server.close();
          }
        }),
      );

      await new Promise<void>((resolveClose) => {
        httpServer.close(() => resolveClose());
        if (typeof httpServer.closeAllConnections === "function") {
          httpServer.closeAllConnections();
        }
      });

      await backend.close?.();
    })();

    return closePromise;
  };

  let signalHandled = false;
  const onSignal = (): void => {
    if (signalHandled) return;
    signalHandled = true;

    let exited = false;
    const finishExit = (code: number): void => {
      if (!exitOnSignal || exited) return;
      exited = true;
      exitFn(code);
    };

    let safetyTimer: ReturnType<typeof setTimeout> | undefined;
    if (exitOnSignal && hardTimeoutMs > 0) {
      safetyTimer = setTimeout(() => {
        console.error(`[${SERVER_NAME}] HTTP shutdown timed out after ${hardTimeoutMs}ms; forcing exit`);
        finishExit(1);
      }, hardTimeoutMs);
      safetyTimer.unref();
    }

    close().then(
      () => {
        if (safetyTimer) clearTimeout(safetyTimer);
        finishExit(0);
      },
      (err) => {
        if (safetyTimer) clearTimeout(safetyTimer);
        console.error(`[${SERVER_NAME}] HTTP shutdown error:`, err);
        finishExit(1);
      },
    );
  };

  if (registerSignals) {
    signalTarget.on("SIGINT", onSignal);
    signalTarget.on("SIGTERM", onSignal);
  }

  return {
    httpServer,
    host: bindHost,
    port: actualPort,
    baseUrl,
    activeSessionCount: () => sessions.size,
    isRetentionTimerActive: () => retentionHandle !== undefined,
    close,
  };
}

/** Determine whether this CLI module was executed directly rather than imported. */
export function isDirectExecution(
  metaUrl: string = import.meta.url,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (!argv1) return false;
  try {
    const scriptPath = realpathSync(fileURLToPath(metaUrl));
    const entryPath = realpathSync(resolve(argv1));
    if (process.platform === "win32") {
      return scriptPath.toLowerCase() === entryPath.toLowerCase();
    }
    return scriptPath === entryPath;
  } catch {
    return false;
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv[0] === "compass") {
    const result = runCompassCliArgs(argv.slice(1));
    if (result.action === "error") {
      console.error(result.message);
    } else {
      console.log(result.message);
    }
    process.exit(result.exitCode);
  }

  let command: ParsedCliCommand;
  let port: number | undefined;
  let backendConfig;

  try {
    command = parseCliArgs(argv);

    if (command.action === "version") {
      console.log(`voice-soundboard-mcp ${pkg.version}`);
      process.exit(0);
    }

    if (command.action === "help") {
      console.log(CLI_HELP_TEXT);
      process.exit(0);
    }

    port = parsePortEnv(process.env.PORT);
    backendConfig = readBackendConfig(argv);
  } catch (err) {
    if (err instanceof CliUsageError || err instanceof BackendConfigError) {
      console.error(`${SERVER_NAME}: ${err.message}`);
      console.error(`Run "${SERVER_NAME} --help" for usage.`);
      process.exit(2);
    }
    throw err;
  }

  const backend = await selectBackend(backendConfig);
  console.error(`[${SERVER_NAME}] Backend: ${backend.type} (ready: ${backend.ready})`);

  if (port !== undefined) {
    await startHttpServer(backend, command.flags, port, {
      registerSignalHandlers: true,
      exitOnSignal: true,
    });
  } else {
    const server = createServer(buildServerOptions(backend, command.flags));
    const transport = new StdioServerTransport();

    console.error(`[${SERVER_NAME}] Transport: stdio`);
    await server.connect(transport);

    const onStdoutError = (err: NodeJS.ErrnoException): void => {
      if (err.code === "EPIPE") {
        void lifecycle.teardown("stdout-epipe");
      }
    };

    const lifecycle = attachStdioLifecycle({
      stdin: process.stdin,
      processEvents: process,
      transport,
      exitOnTeardown: true,
      onTeardown: async () => {
        process.stdout.off("error", onStdoutError);
        const errors: unknown[] = [];
        try {
          server.stopRetention();
        } catch (e) {
          errors.push(e);
        }
        try {
          await backend.close?.();
        } catch (e) {
          errors.push(e);
        }
        try {
          await server.close();
        } catch (e) {
          errors.push(e);
        }
        if (errors.length > 0) {
          throw errors[0];
        }
      },
    });

    process.stdout.on("error", onStdoutError);
  }
}

if (isDirectExecution()) {
  main().catch((error) => {
    console.error("voice-soundboard-mcp fatal:", error);
    process.exit(1);
  });
}
