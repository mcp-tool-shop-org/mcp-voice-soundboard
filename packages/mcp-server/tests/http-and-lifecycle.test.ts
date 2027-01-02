/**
 * Integration & unit tests for:
 * - [P1] 25888ed3: Streamable HTTP routes in cli.ts (/health, CORS/Origin/Bearer auth,
 *   /mcp POST session creation, GET/DELETE on active sessions, 404 on unknown sessions,
 *   session cleanup & single retention timer).
 * - [P1] 4f43139e: Idempotent stdio disconnect teardown (transport.onclose, stdin end/close,
 *   SIGINT, SIGTERM, re-entrancy guard, bounded safety timeout, PythonBackend.close(),
 *   and zero retention timer leaks).
 * - [P2] e4112035: Strict CLI flag/PORT parsing, space-separated values, -v/-V/--version,
 *   --help, unknown flag exit code 2 without hanging, and direct-execution import guard.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  CliUsageError,
  attachStdioLifecycle,
  isDirectExecution,
  parseCliArgs,
  parsePortEnv,
  startHttpServer,
  type RunningHttpServer,
} from "../src/cli.js";
import { MockBackend, type Backend } from "../src/backend.js";
import { PythonBackend } from "../src/backends/pythonBackend.js";
import { createServer } from "../src/server.js";

const CLI_DIST = resolve(import.meta.dirname, "..", "dist", "cli.js");

const INIT_REQUEST = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "http-lifecycle-test", version: "1.0.0" },
  },
};

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

describe("Streamable HTTP routes, CORS/Origin guards, sessions & retention cleanup", () => {
  let running: RunningHttpServer | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (running) {
      await running.close();
      running = undefined;
    }
  });

  it("serves /health, enforces CORS/Origin & Bearer auth, manages /mcp sessions, and cleans up", async () => {
    const closeSpy = vi.fn();
    const backend: Backend = Object.assign(new MockBackend(), { close: closeSpy });
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
    const authToken = "http_mcp_" + "test_token_12345";

    running = await startHttpServer(
      backend,
      { retentionMinutes: 30 },
      0,
      {
        registerSignalHandlers: false,
        securityConfig: {
          bindHost: "127.0.0.1",
          allowedOrigins: ["https://allowed.studio.test"],
          authToken,
        },
      },
    );

    const retentionIntervalCalls = () =>
      setIntervalSpy.mock.calls.filter((call) => call[1] === 60_000).length;

    // Exactly one process-level 60s retention interval started
    expect(retentionIntervalCalls()).toBe(1);
    expect(running.isRetentionTimerActive()).toBe(true);

    // 1. /health works without auth
    const healthRes = await fetch(`${running.baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { status: string; server: string; version: string };
    expect(healthJson.status).toBe("ok");
    expect(healthJson.server).toBe("voice-soundboard-mcp");
    expect(typeof healthJson.version).toBe("string");

    // 2. CORS preflight: disallowed origin -> 403, allowed origin -> 204 with scoped ACAO
    const badPreflight = await fetch(`${running.baseUrl}/mcp`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.attacker.test" },
    });
    expect(badPreflight.status).toBe(403);

    const goodPreflight = await fetch(`${running.baseUrl}/mcp`, {
      method: "OPTIONS",
      headers: { Origin: "https://allowed.studio.test" },
    });
    expect(goodPreflight.status).toBe(204);
    expect(goodPreflight.headers.get("access-control-allow-origin")).toBe("https://allowed.studio.test");
    expect(goodPreflight.headers.get("vary")).toContain("Origin");
    const allowHeaders = (goodPreflight.headers.get("access-control-allow-headers") ?? "").toLowerCase();
    expect(allowHeaders).toContain("mcp-session-id");
    expect(allowHeaders).toContain("mcp-protocol-version");
    expect(allowHeaders).toContain("last-event-id");
    const exposeHeaders = (goodPreflight.headers.get("access-control-expose-headers") ?? "").toLowerCase();
    expect(exposeHeaders).toContain("mcp-session-id");
    expect(exposeHeaders).toContain("mcp-protocol-version");

    // 3. Disallowed origin on POST -> 403; missing auth -> 401
    const badOriginPost = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        ...MCP_HEADERS,
        Origin: "https://evil.attacker.test",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify(INIT_REQUEST),
    });
    expect(badOriginPost.status).toBe(403);

    const unauthPost = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(INIT_REQUEST),
    });
    expect(unauthPost.status).toBe(401);

    const authedHeaders = {
      ...MCP_HEADERS,
      Authorization: `Bearer ${authToken}`,
    };

    // 4. Unknown session IDs return 404 on POST, GET, and DELETE
    for (const method of ["POST", "GET", "DELETE"] as const) {
      const unknownRes = await fetch(`${running.baseUrl}/mcp`, {
        method,
        headers: {
          ...authedHeaders,
          "mcp-session-id": "does-not-exist-session",
        },
        ...(method === "POST" ? { body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) } : {}),
      });
      expect(unknownRes.status).toBe(404);
      const body = (await unknownRes.json()) as { error: string };
      expect(body.error).toBe("Session not found");
    }

    // 5. POST /mcp initializes session and returns mcp-session-id
    const initRes = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: authedHeaders,
      body: JSON.stringify(INIT_REQUEST),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    await initRes.text();
    expect(running.activeSessionCount()).toBe(1);

    // Send initialized notification & tools/list on the active session
    const notifyRes = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: { ...authedHeaders, "mcp-session-id": sessionId! },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notifyRes.status).toBe(202);

    const listRes = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: { ...authedHeaders, "mcp-session-id": sessionId! },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain("voice_speak");

    // 6. GET /mcp on active session opens SSE stream cleanly (abort immediately)
    const sseAbort = new AbortController();
    const getRes = await fetch(`${running.baseUrl}/mcp`, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        Authorization: `Bearer ${authToken}`,
        "mcp-session-id": sessionId!,
      },
      signal: sseAbort.signal,
    });
    expect(getRes.status).toBe(200);
    sseAbort.abort();
    await getRes.body?.cancel().catch(() => {});

    // 7. DELETE /mcp closes the active session and removes it from the session map
    const delRes = await fetch(`${running.baseUrl}/mcp`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${authToken}`,
        "mcp-session-id": sessionId!,
      },
    });
    expect([200, 204]).toContain(delRes.status);
    await vi.waitFor(() => {
      expect(running!.activeSessionCount()).toBe(0);
    });

    // Opening and closing a second session must NOT start additional retention timers
    const initRes2 = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: authedHeaders,
      body: JSON.stringify(INIT_REQUEST),
    });
    const sessionId2 = initRes2.headers.get("mcp-session-id")!;
    await initRes2.text();
    expect(running.activeSessionCount()).toBe(1);
    expect(retentionIntervalCalls()).toBe(1);

    await fetch(`${running.baseUrl}/mcp`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${authToken}`, "mcp-session-id": sessionId2 },
    });
    await vi.waitFor(() => {
      expect(running!.activeSessionCount()).toBe(0);
    });

    // Closing the HTTP server stops the retention timer and closes the backend
    const clearsBeforeClose = clearIntervalSpy.mock.calls.length;
    await running.close();
    expect(running.isRetentionTimerActive()).toBe(false);
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBeforeClose);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    running = undefined;
  });

  it("closes active HTTP sessions, stops retention timer, and calls backend.close() on SIGTERM", async () => {
    const closeSpy = vi.fn();
    const backend: Backend = Object.assign(new MockBackend(), { close: closeSpy });
    const signalTarget = new EventEmitter();
    const exitSpy = vi.fn();

    running = await startHttpServer(
      backend,
      { retentionMinutes: 15 },
      0,
      {
        registerSignalHandlers: true,
        signalTarget,
        exitOnSignal: true,
        exit: exitSpy,
      },
    );

    const initRes = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify(INIT_REQUEST),
    });
    expect(initRes.status).toBe(200);
    await initRes.text();
    expect(running.activeSessionCount()).toBe(1);
    expect(running.isRetentionTimerActive()).toBe(true);

    // Emit SIGTERM twice — teardown must be idempotent
    signalTarget.emit("SIGTERM");
    signalTarget.emit("SIGINT");

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    expect(running.activeSessionCount()).toBe(0);
    expect(running.isRetentionTimerActive()).toBe(false);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(signalTarget.listenerCount("SIGINT")).toBe(0);
    expect(signalTarget.listenerCount("SIGTERM")).toBe(0);
    running = undefined;
  });

  it("createServer() does not discard RetentionHandle and stops it via stopRetention() and close()", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    const server1 = createServer({
      backend: new MockBackend(),
      outputRoot: tmpdir(),
      retentionMinutes: 60,
    });
    const timer1 = setIntervalSpy.mock.results.at(-1)?.value;
    expect(timer1).toBeDefined();

    server1.stopRetention();
    server1.stopRetention(); // idempotent
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(clearIntervalSpy).toHaveBeenCalledWith(timer1);

    const server2 = createServer({
      backend: new MockBackend(),
      outputRoot: tmpdir(),
      retentionMinutes: 60,
    });
    const timer2 = setIntervalSpy.mock.results.at(-1)?.value;
    expect(timer2).toBeDefined();

    await server2.close();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(2);
    expect(clearIntervalSpy).toHaveBeenLastCalledWith(timer2);
  });

  it("enforces maxSessions cap (503) and evicts abandoned HTTP sessions after sessionIdleTtlMs", async () => {
    running = await startHttpServer(
      new MockBackend(),
      { retentionMinutes: 0 },
      0,
      {
        registerSignalHandlers: false,
        maxSessions: 2,
        sessionIdleTtlMs: 120,
        sessionSweepIntervalMs: 50,
      },
    );

    const openSession = async () => {
      const res = await fetch(`${running!.baseUrl}/mcp`, {
        method: "POST",
        headers: MCP_HEADERS,
        body: JSON.stringify(INIT_REQUEST),
      });
      const id = res.headers.get("mcp-session-id");
      const text = await res.text();
      return { status: res.status, id, text };
    };

    const s1 = await openSession();
    const s2 = await openSession();
    expect(s1.status).toBe(200);
    expect(s2.status).toBe(200);
    expect(running.activeSessionCount()).toBe(2);

    // Third concurrent session is rejected with 503 while 2 sessions are active
    const s3 = await openSession();
    expect(s3.status).toBe(503);
    expect(s3.text).toContain("Too many active MCP sessions");
    expect(running.activeSessionCount()).toBe(2);

    // After idle TTL elapses, sweep evicts abandoned sessions and frees capacity
    await vi.waitFor(
      () => {
        expect(running!.activeSessionCount()).toBe(0);
      },
      { timeout: 1_500, interval: 25 },
    );

    // Evicted session returns 404, and new sessions succeed again
    const staleRes = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: { ...MCP_HEADERS, "mcp-session-id": s1.id! },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(staleRes.status).toBe(404);

    const s4 = await openSession();
    expect(s4.status).toBe(200);
    expect(running.activeSessionCount()).toBe(1);
  });

  it("parses VOICE_SOUNDBOARD_MAX_HTTP_SESSIONS and VOICE_SOUNDBOARD_HTTP_SESSION_TTL_MS env overrides with safe fallback", async () => {
    const prevMax = process.env.VOICE_SOUNDBOARD_MAX_HTTP_SESSIONS;
    const prevTtl = process.env.VOICE_SOUNDBOARD_HTTP_SESSION_TTL_MS;
    try {
      process.env.VOICE_SOUNDBOARD_MAX_HTTP_SESSIONS = "1";
      process.env.VOICE_SOUNDBOARD_HTTP_SESSION_TTL_MS = "not-a-number";
      running = await startHttpServer(new MockBackend(), { retentionMinutes: 0 }, 0, {
        registerSignalHandlers: false,
      });

      const first = await fetch(`${running.baseUrl}/mcp`, {
        method: "POST",
        headers: MCP_HEADERS,
        body: JSON.stringify(INIT_REQUEST),
      });
      expect(first.status).toBe(200);
      await first.text();

      const second = await fetch(`${running.baseUrl}/mcp`, {
        method: "POST",
        headers: MCP_HEADERS,
        body: JSON.stringify(INIT_REQUEST),
      });
      expect(second.status).toBe(503);
      await second.text();
    } finally {
      if (prevMax === undefined) delete process.env.VOICE_SOUNDBOARD_MAX_HTTP_SESSIONS;
      else process.env.VOICE_SOUNDBOARD_MAX_HTTP_SESSIONS = prevMax;
      if (prevTtl === undefined) delete process.env.VOICE_SOUNDBOARD_HTTP_SESSION_TTL_MS;
      else process.env.VOICE_SOUNDBOARD_HTTP_SESSION_TTL_MS = prevTtl;
    }
  });

  it("enforces auth before JSON parsing, frames malformed/oversized JSON as JSON-RPC, rejects sessionless non-init POST, and returns 400 JSON-RPC for missing session headers", async () => {
    const authToken = "http_mcp_" + "framing_token_99";
    running = await startHttpServer(
      new MockBackend(),
      { retentionMinutes: 0 },
      0,
      {
        registerSignalHandlers: false,
        securityConfig: {
          bindHost: "127.0.0.1",
          allowedOrigins: ["https://allowed.studio.test"],
          authToken,
        },
      },
    );

    const authedHeaders = {
      ...MCP_HEADERS,
      Authorization: `Bearer ${authToken}`,
    };

    // 1. Auth runs BEFORE express.json(): unauthenticated malformed & oversized payloads get 401, not 400/413
    const unauthMalformed = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: "{not valid json",
    });
    expect(unauthMalformed.status).toBe(401);

    const unauthOversized = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({ pad: "x".repeat(150_000) }),
    });
    expect(unauthOversized.status).toBe(401);

    // 2. Authenticated malformed JSON -> 400 application/json JSON-RPC -32700 (never HTML)
    const malformedRes = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: authedHeaders,
      body: "{broken json",
    });
    expect(malformedRes.status).toBe(400);
    expect(malformedRes.headers.get("content-type")).toContain("application/json");
    const malformedBody = (await malformedRes.json()) as {
      jsonrpc: string;
      error: { code: number; message: string };
      id: null;
    };
    expect(malformedBody).toEqual({
      jsonrpc: "2.0",
      error: { code: -32700, message: "Parse error: invalid JSON" },
      id: null,
    });

    // 3. Authenticated oversized JSON (>100kb) -> 413 application/json JSON-RPC -32600 (never HTML)
    const oversizedRes = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: authedHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { pad: "a".repeat(150_000) } }),
    });
    expect(oversizedRes.status).toBe(413);
    expect(oversizedRes.headers.get("content-type")).toContain("application/json");
    const oversizedBody = (await oversizedRes.json()) as {
      jsonrpc: string;
      error: { code: number; message: string };
      id: null;
    };
    expect(oversizedBody).toEqual({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Payload too large" },
      id: null,
    });

    // 4. Sessionless non-initialize POST (single & batch) -> 400 JSON-RPC -32000 without creating a session
    for (const badBody of [
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      [{ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }],
    ]) {
      const noSessionPost = await fetch(`${running.baseUrl}/mcp`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify(badBody),
      });
      expect(noSessionPost.status).toBe(400);
      const body = (await noSessionPost.json()) as { jsonrpc: string; error: { code: number; message: string }; id: null };
      expect(body.jsonrpc).toBe("2.0");
      expect(body.error.code).toBe(-32000);
      expect(running.activeSessionCount()).toBe(0);
    }

    // 5. Sessionless initialize that fails transport validation (missing Accept header) cleans up without leaking
    const badAcceptInit = await fetch(`${running.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/plain",
        Authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify(INIT_REQUEST),
    });
    expect(badAcceptInit.status).toBe(406);
    expect(running.activeSessionCount()).toBe(0);

    // 6. Missing mcp-session-id header on GET and DELETE -> 400 JSON-RPC -32000 (not 404)
    for (const method of ["GET", "DELETE"] as const) {
      const missingHeaderRes = await fetch(`${running.baseUrl}/mcp`, {
        method,
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${authToken}`,
        },
      });
      expect(missingHeaderRes.status).toBe(400);
      const body = (await missingHeaderRes.json()) as {
        jsonrpc: string;
        error: { code: number; message: string };
        id: null;
      };
      expect(body).toEqual({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: Missing mcp-session-id header" },
        id: null,
      });
    }
  });
});

describe("4f43139e: Idempotent stdio lifecycle teardown", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs teardown exactly once across stdin end/close + transport.onclose and detaches listeners", async () => {
    const stdin = new EventEmitter();
    const processEvents = new EventEmitter();
    const transport: { onclose?: () => void } = {};
    const onTeardown = vi.fn(async () => {});
    const exitSpy = vi.fn();

    attachStdioLifecycle({
      stdin,
      processEvents,
      transport,
      onTeardown,
      exitOnTeardown: true,
      exit: exitSpy,
    });

    // Fire multiple disconnect events in rapid succession
    stdin.emit("end");
    stdin.emit("close");
    transport.onclose?.();
    processEvents.emit("SIGINT");
    processEvents.emit("SIGTERM");

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(0);
    });

    expect(onTeardown).toHaveBeenCalledTimes(1);
    expect(onTeardown).toHaveBeenCalledWith("stdin-end");
    expect(stdin.listenerCount("end")).toBe(0);
    expect(stdin.listenerCount("close")).toBe(0);
    expect(processEvents.listenerCount("SIGINT")).toBe(0);
    expect(processEvents.listenerCount("SIGTERM")).toBe(0);
  });

  it("triggers teardown on transport.onclose, SIGINT, SIGTERM, and already-ended stdin", async () => {
    for (const trigger of ["transport-close", "SIGINT", "SIGTERM"] as const) {
      const stdin = new EventEmitter();
      const processEvents = new EventEmitter();
      const transport: { onclose?: () => void } = {};
      const onTeardown = vi.fn();

      attachStdioLifecycle({
        stdin,
        processEvents,
        transport,
        onTeardown,
        exitOnTeardown: false,
      });

      if (trigger === "transport-close") {
        transport.onclose?.();
      } else {
        processEvents.emit(trigger);
      }

      await vi.waitFor(() => {
        expect(onTeardown).toHaveBeenCalledTimes(1);
      });
      expect(onTeardown).toHaveBeenCalledWith(trigger);
    }

    // Already-ended stdin triggers immediately instead of hanging
    const endedStdin = Object.assign(new EventEmitter(), { readableEnded: true });
    const processEvents = new EventEmitter();
    const onTeardown = vi.fn();
    attachStdioLifecycle({
      stdin: endedStdin,
      processEvents,
      transport: {},
      onTeardown,
    });
    await vi.waitFor(() => {
      expect(onTeardown).toHaveBeenCalledWith("stdin-ended");
    });
  });

  it("enforces bounded hard-exit safety timer when teardown hangs and never writes to stdout", async () => {
    const stdin = new EventEmitter();
    const processEvents = new EventEmitter();
    const exitSpy = vi.fn();
    const stdoutSpy = vi.spyOn(process.stdout, "write");

    attachStdioLifecycle({
      stdin,
      processEvents,
      transport: {},
      onTeardown: () => new Promise<void>(() => {
        // intentionally hung
      }),
      exitOnTeardown: true,
      exit: exitSpy,
      hardExitTimeoutMs: 50,
    });

    stdin.emit("end");

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(1);
    }, { timeout: 1000 });

    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it("kills a real PythonBackend child process on stdio EOF", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "vsmcp-eof-py-"));
    const scriptPath = join(tempDir, "bridge.mjs");
    await writeFile(
      scriptPath,
      `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: msg.id, ok: true, model: String(process.pid) }) + "\\n");
});
`,
      "utf-8",
    );

    const backend = new PythonBackend({
      command: process.execPath,
      args: [scriptPath],
      timeout: 3000,
      startupTimeout: 3000,
    });

    try {
      const health = await backend.health();
      expect(health.ready).toBe(true);
      const pid = Number.parseInt(health.details!.replace(/^Python backend:\s*/, ""), 10);
      expect(pid).toBeGreaterThan(0);

      const stdin = new EventEmitter();
      const processEvents = new EventEmitter();
      const server = createServer({ backend, outputRoot: tempDir, retentionMinutes: 10 });

      attachStdioLifecycle({
        stdin,
        processEvents,
        transport: {},
        onTeardown: async () => {
          server.stopRetention();
          backend.close();
          await server.close();
        },
      });

      stdin.emit("end");

      await vi.waitFor(() => {
        expect(backend.ready).toBe(false);
        let alive = true;
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
      }, { timeout: 3000 });
    } finally {
      backend.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe("e4112035: Strict CLI flag/PORT validation and spawned binary lifecycle", () => {
  it("parses space-separated and '='-separated flags identically and guards import execution", () => {
    expect(isDirectExecution()).toBe(false);

    const spaced = parseCliArgs([
      "--backend",
      "mock",
      "--artifact",
      "base64",
      "--output-dir",
      "/tmp/out",
      "--ambient",
      "--max-concurrent",
      "3",
      "--timeout",
      "5000",
      "--retention-minutes",
      "0",
      "--host",
      "127.0.0.1",
      "--redact-outbound",
    ]);
    const equals = parseCliArgs([
      "--backend=mock",
      "--artifact=base64",
      "--output-dir=/tmp/out",
      "--ambient",
      "--max-concurrent=3",
      "--timeout=5000",
      "--retention-minutes=0",
      "--host=127.0.0.1",
      "--redact-outbound",
    ]);
    expect(spaced).toEqual(equals);

    expect(parseCliArgs(["-v"])).toEqual({ action: "version" });
    expect(parseCliArgs(["-V"])).toEqual({ action: "version" });
    expect(parseCliArgs(["--version"])).toEqual({ action: "version" });
    expect(parseCliArgs(["-h"])).toEqual({ action: "help" });
    expect(parseCliArgs(["--help"])).toEqual({ action: "help" });
  });

  it("rejects unknown flags, positionals, invalid values, and bad PORT with CliUsageError (exit 2)", () => {
    const badArgvs: string[][] = [
      ["--unknown"],
      ["--v"],
      ["unexpected-positional"],
      ["--backend=invalid"],
      ["--backend", "invalid"],
      ["--artifact=ogg"],
      ["--max-concurrent=0"],
      ["--max-concurrent=abc"],
      ["--timeout=0"],
      ["--timeout=-5"],
      ["--retention-minutes=-1"],
      ["--host="],
      ["--output-dir="],
    ];
    for (const argv of badArgvs) {
      expect(() => parseCliArgs(argv), `argv=${argv.join(" ")}`).toThrow(CliUsageError);
    }

    expect(parsePortEnv(undefined)).toBeUndefined();
    expect(parsePortEnv("")).toBeUndefined();
    expect(parsePortEnv("8080")).toBe(8080);
    for (const badPort of ["notaport", "0", "65536", "-1", "8080abc"]) {
      expect(() => parsePortEnv(badPort), `PORT=${badPort}`).toThrow(CliUsageError);
    }
  });

  it("spawned dist/cli.js exits cleanly on -v/-V/--version/--help, exits 2 on bad flags/PORT, and exits 0 on stdio EOF", async () => {
    for (const flag of ["-v", "-V", "--version"]) {
      const res = spawnSync(process.execPath, [CLI_DIST, flag], {
        encoding: "utf-8",
        timeout: 10_000,
      });
      expect(res.status, flag).toBe(0);
      expect(res.stdout).toContain("voice-soundboard-mcp ");
    }

    const helpRes = spawnSync(process.execPath, [CLI_DIST, "--help"], {
      encoding: "utf-8",
      timeout: 10_000,
    });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("VOICE_SOUNDBOARD_BACKEND");

    for (const badArgs of [["--unknown"], ["--backend=bad"], ["badcmd"]]) {
      const res = spawnSync(process.execPath, [CLI_DIST, ...badArgs], {
        encoding: "utf-8",
        timeout: 10_000,
      });
      expect(res.status, badArgs.join(" ")).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("voice-soundboard-mcp:");
    }

    const badPortRes = spawnSync(process.execPath, [CLI_DIST, "--backend=mock"], {
      encoding: "utf-8",
      timeout: 10_000,
      env: { ...process.env, PORT: "notaport" },
    });
    expect(badPortRes.status).toBe(2);
    expect(badPortRes.stdout).toBe("");
    expect(badPortRes.stderr).toContain("Invalid PORT");

    // Real stdio EOF exit proof: close stdin without calling proc.kill()
    const proc = spawn(process.execPath, [CLI_DIST, "--backend", "mock"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        VOICE_SOUNDBOARD_DISABLE_AUTO_PIP: "1",
        VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD: "1",
      },
    });

    const stdoutChunks: string[] = [];
    proc.stdout!.on("data", (chunk: Buffer) => stdoutChunks.push(chunk.toString("utf-8")));

    // Send initialize, wait for response, then close stdin
    proc.stdin!.write(JSON.stringify(INIT_REQUEST) + "\n");
    await vi.waitFor(() => {
      expect(stdoutChunks.join("")).toContain('"protocolVersion"');
    }, { timeout: 5_000 });

    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        proc.kill();
        rejectExit(new Error("CLI did not exit on stdin EOF within 5s"));
      }, 5_000);
      proc.once("exit", (code) => {
        clearTimeout(timer);
        resolveExit(code);
      });
      proc.stdin!.end();
    });

    expect(exitCode).toBe(0);
    // Every stdout line must be valid JSON-RPC (no teardown diagnostics leaked to stdout)
    const stdoutLines = stdoutChunks.join("").split("\n").filter((l) => l.trim());
    for (const line of stdoutLines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});
