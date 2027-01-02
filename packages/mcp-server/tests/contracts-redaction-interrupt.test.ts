/**
 * Contract tests covering:
 * - [P1] 24152736: Error redaction on voice_speak & voice_dialogue (including HttpBackendError bodies)
 *   while preserving the existing JSON error envelope + traceId, plus try/catch guards on
 *   voice_status, voice_interrupt, and voice_inner_monologue.
 * - [P2] 17bedbeb: voice_interrupt forwarding to backend.interrupt() and VOICE_SOUNDBOARD_BACKEND
 *   env var support with strict CLI --backend precedence.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AmbientEmitter } from "@mcptoolshop/voice-soundboard-core";
import {
  BackendConfigError,
  MockBackend,
  NoneBackend,
  readBackendConfig,
  selectBackend,
  type Backend,
} from "../src/backend.js";
import { HttpBackend } from "../src/backends/httpBackend.js";
import { createServer } from "../src/server.js";
import { handleInterrupt } from "../src/tools/voiceInterrupt.js";
import { initClient, callTool, type McpTestClient } from "./helpers.js";

async function connectInMemory(backend: Backend, ambient = true): Promise<{
  client: Client;
  close: () => Promise<void>;
}> {
  const server = createServer({ backend, ambient, retentionMinutes: 0 });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "contract-test-client", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function parseToolText(resp: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = resp.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("24152736: Error redaction on voice_speak & voice_dialogue", () => {
  let closeConn: (() => Promise<void>) | undefined;
  let httpErrorServer: { url: string; close: () => Promise<void> } | undefined;

  afterEach(async () => {
    if (closeConn) {
      await closeConn();
      closeConn = undefined;
    }
    if (httpErrorServer) {
      await httpErrorServer.close();
      httpErrorServer = undefined;
    }
  });

  async function startSecretLeakingTtsServer(): Promise<{ url: string; close: () => Promise<void> }> {
    const authToken = "opaque_upstream_" + "secret_987654";
    const apiKey = "apikey_upstream_" + "secret_123456";
    const credUrl = "https://tts_svc:" + "p4ssw0rd_999" + "@internal.tts.example/v1";

    const srv = createHttpServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(502, { "Content-Type": "text/plain" });
      res.end(
        `Upstream failed at ${credUrl} Authorization: Bearer ${authToken} x-api-key=${apiKey}`,
      );
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;
    return {
      url: `http://127.0.0.1:${port}/tts`,
      close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
    };
  }

  it("redacts secrets in HttpBackendError bodies for voice_speak while preserving envelope and traceId", async () => {
    httpErrorServer = await startSecretLeakingTtsServer();
    const backend = new HttpBackend({ url: httpErrorServer.url });
    const conn = await connectInMemory(backend);
    closeConn = conn.close;

    const resp = await conn.client.callTool({
      name: "voice_speak",
      arguments: { text: "Trigger upstream 502", artifactMode: "base64" },
    });

    expect(resp.isError).toBe(true);
    const payload = parseToolText(resp);
    expect(payload.error).toBe(true);
    expect(payload.code).toBe("BACKEND_BAD_RESPONSE");
    expect(typeof payload.hint).toBe("string");
    expect(typeof payload.retryable).toBe("boolean");
    expect(payload.traceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(payload.message).toContain("[REDACTED]");
    expect(payload.message).not.toContain("opaque_upstream_secret_987654");
    expect(payload.message).not.toContain("apikey_upstream_secret_123456");
    expect(payload.message).not.toContain("p4ssw0rd_999");
  });

  it("redacts secrets in HttpBackendError bodies for voice_dialogue while preserving envelope and traceId", async () => {
    httpErrorServer = await startSecretLeakingTtsServer();
    const backend = new HttpBackend({ url: httpErrorServer.url });
    const conn = await connectInMemory(backend);
    closeConn = conn.close;

    const resp = await conn.client.callTool({
      name: "voice_dialogue",
      arguments: {
        script: "Alice: Hello there.\nBob: Still failing?",
        artifactMode: "base64",
      },
    });

    expect(resp.isError).toBe(true);
    const payload = parseToolText(resp);
    expect(payload.error).toBe(true);
    expect(payload.code).toBe("BACKEND_BAD_RESPONSE");
    expect(typeof payload.hint).toBe("string");
    expect(typeof payload.retryable).toBe("boolean");
    expect(payload.traceId).toMatch(/^[0-9a-f-]{36}$/);
    expect(payload.message).toContain("[REDACTED]");
    expect(payload.message).not.toContain("opaque_upstream_secret_987654");
    expect(payload.message).not.toContain("apikey_upstream_secret_123456");
    expect(payload.message).not.toContain("p4ssw0rd_999");
  });
});

describe("24152736: Guarded tool handlers (voice_status, voice_interrupt, voice_inner_monologue)", () => {
  let closeConn: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (closeConn) {
      await closeConn();
      closeConn = undefined;
    }
  });

  it("catches unexpected errors in voice_status and redacts secrets", async () => {
    const secret = "Bearer " + "status_secret_token_888";
    const failingBackend: Backend = {
      type: "mock",
      ready: true,
      async health() {
        throw new Error(`Health probe failed with Authorization: ${secret}`);
      },
      async synthesize() {
        throw new Error("unused");
      },
    };

    const conn = await connectInMemory(failingBackend);
    closeConn = conn.close;

    const resp = await conn.client.callTool({ name: "voice_status", arguments: {} });
    expect(resp.isError).toBe(true);
    const payload = parseToolText(resp);
    expect(payload).toMatchObject({
      error: true,
      code: "INTERNAL_ERROR",
      retryable: false,
    });
    expect(typeof payload.hint).toBe("string");
    expect(payload.message).toContain("[REDACTED]");
    expect(payload.message).not.toContain("status_secret_token_888");
  });

  it("catches unexpected errors in voice_interrupt and redacts secrets", async () => {
    const secretUrl = "postgres://admin:" + "interrupt_pwd_777" + "@db.local:5432/voice";
    const failingBackend: Backend = {
      type: "mock",
      ready: true,
      async health() {
        return { ready: true };
      },
      async synthesize() {
        throw new Error("unused");
      },
      async interrupt() {
        throw new Error(`Interrupt crash near ${secretUrl}`);
      },
    };

    const conn = await connectInMemory(failingBackend);
    closeConn = conn.close;

    const resp = await conn.client.callTool({
      name: "voice_interrupt",
      arguments: { reason: "manual" },
    });
    expect(resp.isError).toBe(true);
    const payload = parseToolText(resp);
    expect(payload).toMatchObject({
      error: true,
      code: "INTERNAL_ERROR",
      retryable: false,
    });
    expect(payload.message).toContain("[REDACTED]");
    expect(payload.message).not.toContain("interrupt_pwd_777");
  });

  it("catches unexpected errors in voice_inner_monologue and redacts secrets", async () => {
    const leakedKey = "x-api-key=" + "monologue_secret_666";
    vi.spyOn(AmbientEmitter.prototype, "emitThought").mockImplementationOnce(() => {
      throw new Error(`Emitter blew up: ${leakedKey}`);
    });

    const conn = await connectInMemory(new MockBackend(), true);
    closeConn = conn.close;

    const resp = await conn.client.callTool({
      name: "voice_inner_monologue",
      arguments: { text: "hello", category: "thinking" },
    });
    expect(resp.isError).toBe(true);
    const payload = parseToolText(resp);
    expect(payload).toMatchObject({
      error: true,
      code: "INTERNAL_ERROR",
      retryable: false,
    });
    expect(payload.message).toContain("[REDACTED]");
    expect(payload.message).not.toContain("monologue_secret_666");
  });
});

describe("17bedbeb: voice_interrupt -> backend.interrupt() wiring", () => {
  let closeConn: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (closeConn) {
      await closeConn();
      closeConn = undefined;
    }
  });

  it("calls backend.interrupt() and returns interrupted=true when supported", async () => {
    const interruptSpy = vi.fn(async () => {});
    const backend: Backend = {
      type: "python",
      ready: true,
      async health() {
        return { ready: true };
      },
      async synthesize() {
        throw new Error("unused");
      },
      interrupt: interruptSpy,
    };

    const direct = await handleInterrupt({ streamId: "s-1", reason: "user_spoke" }, backend);
    expect(interruptSpy).toHaveBeenCalledTimes(1);
    expect(direct).toEqual({
      interrupted: true,
      streamId: "s-1",
      reason: "user_spoke",
    });

    const conn = await connectInMemory(backend);
    closeConn = conn.close;
    const resp = await conn.client.callTool({
      name: "voice_interrupt",
      arguments: { streamId: "s-2", reason: "context_change" },
    });
    expect(resp.isError).toBeFalsy();
    expect(interruptSpy).toHaveBeenCalledTimes(2);
    expect(parseToolText(resp)).toEqual({
      interrupted: true,
      streamId: "s-2",
      reason: "context_change",
    });
  });

  it("returns interrupted=false cleanly when backend omits interrupt()", async () => {
    const backend = new MockBackend();
    const direct = await handleInterrupt({ streamId: "s-3" }, backend);
    expect(direct).toEqual({
      interrupted: false,
      streamId: "s-3",
      reason: "manual",
    });

    const conn = await connectInMemory(backend);
    closeConn = conn.close;
    const resp = await conn.client.callTool({
      name: "voice_interrupt",
      arguments: { reason: "timeout" },
    });
    expect(resp.isError).toBeFalsy();
    expect(parseToolText(resp)).toEqual({
      interrupted: false,
      reason: "timeout",
    });
  });

  it("propagates explicit boolean result from backend.interrupt() (false when idle, true when active)", async () => {
    const idleBackend: Backend = {
      type: "python",
      ready: true,
      async health() {
        return { ready: true };
      },
      async synthesize() {
        throw new Error("unused");
      },
      async interrupt() {
        return false;
      },
    };
    expect(await handleInterrupt({ streamId: "s-idle" }, idleBackend)).toEqual({
      interrupted: false,
      streamId: "s-idle",
      reason: "manual",
    });

    const activeBackend: Backend = {
      ...idleBackend,
      async interrupt() {
        return true;
      },
    };
    expect(await handleInterrupt({ streamId: "s-active", reason: "user_spoke" }, activeBackend)).toEqual({
      interrupted: true,
      streamId: "s-active",
      reason: "user_spoke",
    });
  });
});

describe("17bedbeb: VOICE_SOUNDBOARD_BACKEND env var & CLI precedence", () => {
  const prevBackendEnv = process.env.VOICE_SOUNDBOARD_BACKEND;
  let cliClient: McpTestClient | undefined;

  afterEach(() => {
    cliClient?.close();
    cliClient = undefined;
    if (prevBackendEnv === undefined) {
      delete process.env.VOICE_SOUNDBOARD_BACKEND;
    } else {
      process.env.VOICE_SOUNDBOARD_BACKEND = prevBackendEnv;
    }
  });

  it("reads VOICE_SOUNDBOARD_BACKEND when no --backend flag is provided", async () => {
    process.env.VOICE_SOUNDBOARD_BACKEND = "mock";
    const cfg = readBackendConfig([]);
    expect(cfg.backend).toBe("mock");
    expect(await selectBackend(cfg)).toBeInstanceOf(MockBackend);

    process.env.VOICE_SOUNDBOARD_BACKEND = "none";
    const noneCfg = readBackendConfig([]);
    expect(noneCfg.backend).toBe("none");
    expect(await selectBackend(noneCfg)).toBeInstanceOf(NoneBackend);
  });

  it("gives CLI --backend strictly higher precedence than VOICE_SOUNDBOARD_BACKEND", () => {
    process.env.VOICE_SOUNDBOARD_BACKEND = "mock";
    expect(readBackendConfig(["--backend=python"]).backend).toBe("python");
    expect(readBackendConfig(["--backend", "http"]).backend).toBe("http");

    // Even if env var is invalid, explicit CLI flag wins
    process.env.VOICE_SOUNDBOARD_BACKEND = "not-a-backend";
    expect(readBackendConfig(["--backend=none"]).backend).toBe("none");
  });

  it("rejects invalid backend values from env, CLI, and selectBackend", async () => {
    process.env.VOICE_SOUNDBOARD_BACKEND = "bogus";
    expect(() => readBackendConfig([])).toThrow(BackendConfigError);

    delete process.env.VOICE_SOUNDBOARD_BACKEND;
    expect(() => readBackendConfig(["--backend=bogus"])).toThrow(BackendConfigError);
    expect(() => readBackendConfig(["--backend", "bogus"])).toThrow(BackendConfigError);
    expect(() => readBackendConfig(["--backend"])).toThrow(BackendConfigError);

    await expect(
      selectBackend({ backend: "bogus" as never }),
    ).rejects.toThrow(BackendConfigError);
  });

  it("honors VOICE_SOUNDBOARD_BACKEND and --backend override in the spawned CLI binary", async () => {
    cliClient = await initClient({
      env: { VOICE_SOUNDBOARD_BACKEND: "none" },
    });
    const statusNone = await callTool(cliClient, "voice_status");
    expect(statusNone.result.backend.type).toBe("none");
    expect(statusNone.result.backend.ready).toBe(false);
    cliClient.close();
    cliClient = undefined;

    cliClient = await initClient({
      args: ["--backend", "mock"],
      env: { VOICE_SOUNDBOARD_BACKEND: "none" },
    });
    const statusOverride = await callTool(cliClient, "voice_status");
    expect(statusOverride.result.backend.type).toBe("mock");
    expect(statusOverride.result.backend.ready).toBe(true);
  });
});
