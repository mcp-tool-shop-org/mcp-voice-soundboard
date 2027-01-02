/**
 * Offline unit & integration tests for PythonBackend:
 * - Real child process startup using a lightweight Node NDJSON fake bridge
 * - Environment variable allowlisting
 * - Chunked & multi-line NDJSON framing + malformed stdout skipping
 * - health, synthesize (path/base64/prosody/errors), interrupt
 * - Request & startup timeouts
 * - close() child termination, timer clearing, and pending rejection
 * - Unexpected process exit rejection
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSynthesisRequest } from "@mcptoolshop/voice-soundboard-core";
import {
  DEFAULT_PYTHON_STARTUP_TIMEOUT,
  PythonBackend,
  PythonBackendError,
} from "../src/backends/pythonBackend.js";

const FAKE_BRIDGE_SCRIPT = `
import { createInterface } from "node:readline";

const mode = process.argv[2] ?? "normal";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

let healthCount = 0;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, op } = msg;

  if (mode === "hang-startup") {
    // Intentionally never respond to startup health check
    return;
  }

  if (op === "health") {
    healthCount++;
    if (mode === "unhealthy" && healthCount >= 2) {
      send({ id, ok: false, error: "model weights missing" });
      return;
    }
    send({
      id,
      ok: true,
      model: JSON.stringify({
        pid: process.pid,
        envKeys: Object.keys(process.env).sort(),
        outputDir: process.env.VOICE_SOUNDBOARD_OUTPUT_DIR ?? null,
        cacheDir: process.env.VOICE_SOUNDBOARD_CACHE_DIR ?? null,
        disablePip: process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_PIP ?? null,
        disableDownload: process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD ?? null,
        ttsUrl: process.env.VOICE_SOUNDBOARD_TTS_URL ?? null,
        secretPresent: "UNRELATED_SECRET_SHOULD_NOT_LEAK" in process.env,
      }),
    });
    return;
  }

  if (op === "interrupt") {
    process.stderr.write("interrupt received\\n");
    if (mode === "interrupt-error") {
      process.exit(1);
    }
    send({ id, ok: true, interrupted: mode === "interrupt-active" });
    return;
  }

  if (op === "synthesize") {
    if (msg.text === "__MALFORMED_AND_CHUNKED__") {
      // Emit blank lines, malformed non-JSON, unknown ID, and split valid JSON across chunks
      process.stdout.write("\\nNOT VALID JSON {{{{\\n");
      process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
      process.stdout.write(JSON.stringify({ id: "unknown-id", ok: true }) + "\\n");
      const full = JSON.stringify({
        id,
        ok: true,
        audio_bytes_base64: Buffer.from("RIFFfakeWAVE").toString("base64"),
        duration_ms: 321,
        sample_rate: 24000,
        format: msg.format ?? "wav",
      });
      const mid = Math.floor(full.length / 2);
      process.stdout.write(full.slice(0, mid));
      setTimeout(() => {
        process.stdout.write(full.slice(mid) + "\\n");
      }, 15);
      return;
    }

    if (msg.text === "__SYNTH_ERROR__") {
      send({
        id,
        ok: false,
        error: { code: "SYNTHESIS_FAILED", message: "synthetic engine boom" },
      });
      return;
    }

    if (msg.text === "__SLOW__") {
      setTimeout(() => {
        send({
          id,
          ok: true,
          audio_bytes_base64: Buffer.from("RIFFslowWAVE").toString("base64"),
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        });
      }, 5000);
      return;
    }

    if (msg.text === "__CRASH__") {
      process.exit(42);
    }

    if (msg.artifact_mode === "path") {
      send({
        id,
        ok: true,
        audio_path: (msg.output_dir ?? "/tmp") + "/vsmcp_fake.wav",
        duration_ms: 250,
        sample_rate: 24000,
        format: msg.format ?? "wav",
      });
      return;
    }

    // Echo forwarded fields via base64 JSON payload for assertion
    const echoed = JSON.stringify({
      text: msg.text,
      voice: msg.voice,
      speed: msg.speed,
      mood: msg.mood,
      archetype: msg.archetype,
      prosody: msg.prosody,
    });
    send({
      id,
      ok: true,
      audio_bytes_base64: Buffer.from(echoed).toString("base64"),
      duration_ms: 180,
      sample_rate: 24000,
      format: msg.format ?? "wav",
      ...(msg.voice === "af_bella" ? { voice_used: "af_heart", voice_substituted: true } : { voice_used: msg.voice }),
    });
  }
});
`;

async function waitForProcessExit(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        return true;
      }
      return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

describe("PythonBackend (offline NDJSON subprocess)", () => {
  let tempDir: string;
  let fakeBridgePath: string;
  const activeBackends: PythonBackend[] = [];

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "vsmcp-pybackend-"));
    fakeBridgePath = join(tempDir, "fake-bridge.mjs");
    await writeFile(fakeBridgePath, FAKE_BRIDGE_SCRIPT, "utf-8");
  });

  afterEach(() => {
    for (const backend of activeBackends.splice(0)) {
      backend.close();
    }
  });

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  function createFakeBackend(
    opts: { mode?: string; timeout?: number; startupTimeout?: number } = {},
  ): PythonBackend {
    const args = opts.mode ? [fakeBridgePath, opts.mode] : [fakeBridgePath];
    const backend = new PythonBackend({
      command: process.execPath,
      args,
      timeout: opts.timeout ?? 2_000,
      startupTimeout: opts.startupTimeout ?? 3_000,
    });
    activeBackends.push(backend);
    return backend;
  }

  it("starts subprocess, enforces env allowlisting, and reports healthy", async () => {
    const prevSecret = process.env.UNRELATED_SECRET_SHOULD_NOT_LEAK;
    const prevOut = process.env.VOICE_SOUNDBOARD_OUTPUT_DIR;
    const prevCache = process.env.VOICE_SOUNDBOARD_CACHE_DIR;
    const prevPip = process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_PIP;
    const prevDl = process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD;

    process.env.UNRELATED_SECRET_SHOULD_NOT_LEAK = "super-secret-env-value";
    process.env.VOICE_SOUNDBOARD_OUTPUT_DIR = "/tmp/vsb-out";
    process.env.VOICE_SOUNDBOARD_CACHE_DIR = "/tmp/vsb-cache";
    process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_PIP = "1";
    process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD = "1";

    try {
      const backend = createFakeBackend();
      const health = await backend.health();

      expect(health.ready).toBe(true);
      expect(backend.ready).toBe(true);
      expect(health.details).toContain("Python backend:");

      const payloadJson = health.details!.replace(/^Python backend:\s*/, "");
      const info = JSON.parse(payloadJson) as {
        pid: number;
        outputDir: string | null;
        cacheDir: string | null;
        disablePip: string | null;
        disableDownload: string | null;
        secretPresent: boolean;
      };

      expect(info.pid).toBeGreaterThan(0);
      expect(info.secretPresent).toBe(false);
      expect(info.outputDir).toBe("/tmp/vsb-out");
      expect(info.cacheDir).toBe("/tmp/vsb-cache");
      expect(info.disablePip).toBe("1");
      expect(info.disableDownload).toBe("1");
    } finally {
      if (prevSecret === undefined) delete process.env.UNRELATED_SECRET_SHOULD_NOT_LEAK;
      else process.env.UNRELATED_SECRET_SHOULD_NOT_LEAK = prevSecret;
      if (prevOut === undefined) delete process.env.VOICE_SOUNDBOARD_OUTPUT_DIR;
      else process.env.VOICE_SOUNDBOARD_OUTPUT_DIR = prevOut;
      if (prevCache === undefined) delete process.env.VOICE_SOUNDBOARD_CACHE_DIR;
      else process.env.VOICE_SOUNDBOARD_CACHE_DIR = prevCache;
      if (prevPip === undefined) delete process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_PIP;
      else process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_PIP = prevPip;
      if (prevDl === undefined) delete process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD;
      else process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD = prevDl;
    }
  });

  it("handles unhealthy responses and missing executable spawn errors gracefully", async () => {
    const unhealthy = createFakeBackend({ mode: "unhealthy" });
    const h1 = await unhealthy.health();
    expect(h1.ready).toBe(false);
    expect(h1.details).toContain("model weights missing");

    const missing = new PythonBackend({
      command: "nonexistent-python-binary-vsmcp-404",
      timeout: 500,
      startupTimeout: 1000,
    });
    activeBackends.push(missing);
    const h2 = await missing.health();
    expect(h2.ready).toBe(false);
    expect(h2.details).toContain("Python backend unavailable");
  });

  it("synthesizes path & base64 requests, forwards mood/prosody, and surfaces bridge errors", async () => {
    const backend = createFakeBackend();

    const base64Req = buildSynthesisRequest({
      text: "Hello bridge",
      voice: "bm_george",
      mood: "dry",
      artifactMode: "base64",
    });
    const base64Res = await backend.synthesize(base64Req);
    expect(base64Res.durationMs).toBe(180);
    expect(base64Res.sampleRate).toBe(24000);
    expect(base64Res.format).toBe("wav");
    const echoed = JSON.parse(Buffer.from(base64Res.audioBytesBase64!, "base64").toString("utf-8"));
    expect(echoed.text).toBe("Hello bridge");
    expect(echoed.voice).toBe("bm_george");
    expect(echoed.mood).toBe("dry");
    expect(echoed.prosody).toBeDefined();

    const pathReq = buildSynthesisRequest({
      text: "Path test",
      artifactMode: "path",
      outputDir: tempDir,
    });
    const pathRes = await backend.synthesize(pathReq);
    expect(pathRes.audioPath).toContain("vsmcp_fake.wav");
    expect(pathRes.durationMs).toBe(250);

    const errReq = buildSynthesisRequest({ text: "__SYNTH_ERROR__", artifactMode: "base64" });
    await expect(backend.synthesize(errReq)).rejects.toMatchObject({
      name: "PythonBackendError",
      code: "SYNTHESIS_FAILED",
      message: "synthetic engine boom",
    });
  });

  it("skips malformed stdout lines and reassembles chunked NDJSON responses", async () => {
    const backend = createFakeBackend();
    const req = buildSynthesisRequest({
      text: "__MALFORMED_AND_CHUNKED__",
      artifactMode: "base64",
    });
    const res = await backend.synthesize(req);
    expect(res.durationMs).toBe(321);
    expect(Buffer.from(res.audioBytesBase64!, "base64").toString("utf-8")).toBe("RIFFfakeWAVE");
  });

  it("propagates voiceUsed and voiceSubstituted from bridge responses", async () => {
    const backend = createFakeBackend();
    const req = buildSynthesisRequest({
      text: "Check substitution",
      voice: "af_bella",
      artifactMode: "base64",
    });
    const res = await backend.synthesize(req);
    expect(res.voiceUsed).toBe("af_heart");
    expect(res.voiceSubstituted).toBe(true);
  });

  it("uses 120s default startup timeout and respects env timeout overrides with safe fallback", async () => {
    expect(DEFAULT_PYTHON_STARTUP_TIMEOUT).toBe(120_000);

    const prevStartup = process.env.VOICE_SOUNDBOARD_PYTHON_STARTUP_TIMEOUT;
    const prevTimeout = process.env.VOICE_SOUNDBOARD_PYTHON_TIMEOUT;
    try {
      process.env.VOICE_SOUNDBOARD_PYTHON_STARTUP_TIMEOUT = "100";
      process.env.VOICE_SOUNDBOARD_PYTHON_TIMEOUT = "not-a-number";
      const hangStartup = new PythonBackend({
        command: process.execPath,
        args: [fakeBridgePath, "hang-startup"],
      });
      activeBackends.push(hangStartup);
      await expect(hangStartup.synthesize(buildSynthesisRequest({ text: "hi", artifactMode: "base64" })))
        .rejects.toMatchObject({ code: "BACKEND_TIMEOUT" });
    } finally {
      if (prevStartup === undefined) delete process.env.VOICE_SOUNDBOARD_PYTHON_STARTUP_TIMEOUT;
      else process.env.VOICE_SOUNDBOARD_PYTHON_STARTUP_TIMEOUT = prevStartup;
      if (prevTimeout === undefined) delete process.env.VOICE_SOUNDBOARD_PYTHON_TIMEOUT;
      else process.env.VOICE_SOUNDBOARD_PYTHON_TIMEOUT = prevTimeout;
    }
  });

  it("supports interrupt() returning accurate boolean before start, when idle, when active, and on error", async () => {
    const idleBackend = createFakeBackend();
    // Before startup: returns false without spawning
    await expect(idleBackend.interrupt()).resolves.toBe(false);
    expect(idleBackend.ready).toBe(false);

    // After startup when idle: bridge reports interrupted=false
    await idleBackend.health();
    await expect(idleBackend.interrupt()).resolves.toBe(false);

    // When active synthesis is interrupted: bridge reports interrupted=true
    const activeBackend = createFakeBackend({ mode: "interrupt-active" });
    await activeBackend.health();
    await expect(activeBackend.interrupt()).resolves.toBe(true);

    // When bridge fails during interrupt: returns false cleanly
    const errBackend = createFakeBackend({ mode: "interrupt-error" });
    await errBackend.health();
    await expect(errBackend.interrupt()).resolves.toBe(false);
  });

  it("rejects timed-out requests and startup hangs with BACKEND_TIMEOUT", async () => {
    const slowBackend = createFakeBackend({ timeout: 120 });
    await slowBackend.health();

    const slowReq = buildSynthesisRequest({ text: "__SLOW__", artifactMode: "base64" });
    try {
      await slowBackend.synthesize(slowReq);
      expect.unreachable("Expected BACKEND_TIMEOUT");
    } catch (err) {
      expect(err).toBeInstanceOf(PythonBackendError);
      expect((err as PythonBackendError).code).toBe("BACKEND_TIMEOUT");
      expect((err as PythonBackendError).retryable).toBe(true);
    }

    const hangStartup = createFakeBackend({ mode: "hang-startup", startupTimeout: 120 });
    const req = buildSynthesisRequest({ text: "hello", artifactMode: "base64" });
    try {
      await hangStartup.synthesize(req);
      expect.unreachable("Expected startup BACKEND_TIMEOUT");
    } catch (err) {
      expect(err).toBeInstanceOf(PythonBackendError);
      expect((err as PythonBackendError).code).toBe("BACKEND_TIMEOUT");
    }
    expect(hangStartup.ready).toBe(false);
  });

  it("close() terminates the child process, clears timers, and rejects pending requests", async () => {
    const backend = createFakeBackend({ timeout: 10_000 });
    const health = await backend.health();
    expect(health.ready).toBe(true);
    const { pid } = JSON.parse(health.details!.replace(/^Python backend:\s*/, "")) as { pid: number };

    const slowReq = buildSynthesisRequest({ text: "__SLOW__", artifactMode: "base64" });
    const inFlight = backend.synthesize(slowReq);

    // Wait briefly so the request is registered and dispatched
    await new Promise((r) => setTimeout(r, 30));

    backend.close();

    try {
      await inFlight;
      expect.unreachable("Expected BACKEND_UNREACHABLE after close()");
    } catch (err) {
      expect(err).toBeInstanceOf(PythonBackendError);
      expect((err as PythonBackendError).code).toBe("BACKEND_UNREACHABLE");
    }
    expect(backend.ready).toBe(false);
    expect(await waitForProcessExit(pid)).toBe(true);

    // Idempotent second close
    expect(() => backend.close()).not.toThrow();
  });

  it("rejects pending requests cleanly when the child process exits unexpectedly", async () => {
    const backend = createFakeBackend({ timeout: 5_000 });
    await backend.health();
    expect(backend.ready).toBe(true);

    const crashReq = buildSynthesisRequest({ text: "__CRASH__", artifactMode: "base64" });
    try {
      await backend.synthesize(crashReq);
      expect.unreachable("Expected BACKEND_UNREACHABLE on crash");
    } catch (err) {
      expect(err).toBeInstanceOf(PythonBackendError);
      expect((err as PythonBackendError).code).toBe("BACKEND_UNREACHABLE");
      expect((err as PythonBackendError).message).toContain("42");
    }
    expect(backend.ready).toBe(false);
  });
});
