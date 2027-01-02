/** Python child-process TTS backend — communicates via NDJSON over stdio. */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Backend, BackendHealth, SynthesisResult } from "../backend.js";
import { SoundboardError, type SynthesisRequest } from "@mcptoolshop/voice-soundboard-core";

export interface PythonBackendConfig {
  /** Python executable (default: "python"). */
  command?: string;
  /** Bridge module to run (default: "soundboard_bridge"). */
  module?: string;
  /** Explicit spawn arguments (default: ["-m", module]). */
  args?: string[];
  /** Synthesis timeout in ms (default: 30000 or VOICE_SOUNDBOARD_PYTHON_TIMEOUT). */
  timeout?: number;
  /** Startup health handshake timeout in ms (default: 120000 or VOICE_SOUNDBOARD_PYTHON_STARTUP_TIMEOUT). */
  startupTimeout?: number;
}

const PYTHON_HINTS: Record<string, string> = {
  BACKEND_TIMEOUT: "Increase timeout or check Python process health",
  BACKEND_UNREACHABLE: "Verify Python is installed and the bridge module is available",
  BACKEND_BAD_RESPONSE: "Check Python bridge output format",
  SYNTHESIS_FAILED: "Check Python bridge logs for synthesis errors",
};

/** Error from the Python backend with a stable code. */
export class PythonBackendError extends SoundboardError {
  constructor(
    message: string,
    code: "BACKEND_TIMEOUT" | "BACKEND_UNREACHABLE" | "BACKEND_BAD_RESPONSE" | "SYNTHESIS_FAILED",
  ) {
    super(code, message, PYTHON_HINTS[code] ?? "Check backend configuration", { retryable: code === "BACKEND_TIMEOUT" });
    this.name = "PythonBackendError";
  }
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export const DEFAULT_PYTHON_TIMEOUT = 30_000;
export const DEFAULT_PYTHON_STARTUP_TIMEOUT = 120_000;

function parsePositiveTimeout(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
const BRIDGE_MODULE_DIR = import.meta.dirname
  ? resolve(import.meta.dirname, "..", "..", "backend-python")
  : resolve("backend-python");

export class PythonBackend implements Backend {
  readonly type = "python" as const;
  private proc: ChildProcess | null = null;
  private readonly pythonCommand: string;
  private readonly bridgeModule: string;
  private readonly spawnArgs: string[];
  private readonly timeout: number;
  private readonly startupTimeout: number;
  private pending = new Map<string, PendingRequest>();
  private buffer = "";
  private _ready = false;

  get ready(): boolean {
    return this._ready;
  }

  constructor(config: PythonBackendConfig) {
    this.pythonCommand = config.command ?? "python";
    this.bridgeModule = config.module ?? "soundboard_bridge";
    this.spawnArgs = config.args ?? ["-m", this.bridgeModule];
    this.timeout =
      config.timeout ??
      parsePositiveTimeout(process.env.VOICE_SOUNDBOARD_PYTHON_TIMEOUT, DEFAULT_PYTHON_TIMEOUT);
    this.startupTimeout =
      config.startupTimeout ??
      parsePositiveTimeout(
        process.env.VOICE_SOUNDBOARD_PYTHON_STARTUP_TIMEOUT,
        DEFAULT_PYTHON_STARTUP_TIMEOUT,
      );
  }

  async health(): Promise<BackendHealth> {
    try {
      await this.ensureProcess();
      const resp = await this.send({ op: "health" });
      if (resp.ok) {
        return {
          ready: true,
          details: `Python backend: ${resp.model ?? "unknown model"}`,
        };
      }
      return {
        ready: false,
        details: `Python health check failed: ${resp.error ?? "unknown"}`,
      };
    } catch (e) {
      return {
        ready: false,
        details: `Python backend unavailable: ${(e as Error).message}`,
      };
    }
  }

  async synthesize(request: SynthesisRequest): Promise<SynthesisResult> {
    await this.ensureProcess();

    const resp = await this.send({
      op: "synthesize",
      text: request.text,
      voice: request.resolved.voice.id,
      speed: request.resolved.speed,
      format: request.artifact.format,
      output_dir: request.artifact.outputDir,
      artifact_mode: request.artifact.mode,
      ...(request.mood ? { mood: request.mood } : {}),
      ...(request.archetype ? { archetype: request.archetype } : {}),
      ...(request.prosody ? { prosody: request.prosody } : {}),
    });

    if (!resp.ok) {
      const errObj = resp.error as Record<string, unknown> | undefined;
      throw new PythonBackendError(
        String(errObj?.message ?? resp.error ?? "Synthesis failed"),
        (errObj?.code as any) ?? "SYNTHESIS_FAILED",
      );
    }

    return {
      audioPath: resp.audio_path as string | undefined,
      audioBytesBase64: resp.audio_bytes_base64 as string | undefined,
      durationMs: (resp.duration_ms as number) ?? 0,
      sampleRate: (resp.sample_rate as number) ?? 24000,
      format: (resp.format as string) ?? request.artifact.format,
      ...(typeof resp.voice_used === "string" ? { voiceUsed: resp.voice_used } : {}),
      ...(typeof resp.voice_substituted === "boolean"
        ? { voiceSubstituted: resp.voice_substituted }
        : {}),
    };
  }

  async interrupt(): Promise<boolean> {
    if (!this.proc || this.proc.killed) return false;
    try {
      const resp = await this.send({ op: "interrupt" });
      return Boolean(resp.ok && resp.interrupted === true);
    } catch {
      return false;
    }
  }

  /** Stop the Python child process, clear pending timeouts, and reject in-flight requests. */
  close(): void {
    this.kill("Python backend closed");
  }

  /** Ensure the Python process is running. */
  private async ensureProcess(): Promise<void> {
    if (this.proc && !this.proc.killed) return;

    return new Promise<void>((resolve, reject) => {
      const env: Record<string, string> = {};
      // Pass through only necessary env vars
      if (process.env.PATH) env.PATH = process.env.PATH;
      if (process.env.PYTHONPATH) env.PYTHONPATH = process.env.PYTHONPATH;
      if (process.env.HOME) env.HOME = process.env.HOME;
      if (process.env.USERPROFILE) env.USERPROFILE = process.env.USERPROFILE;
      if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
      // Windows: Python needs APPDATA to find user site-packages
      if (process.env.APPDATA) env.APPDATA = process.env.APPDATA;
      if (process.env.LOCALAPPDATA) env.LOCALAPPDATA = process.env.LOCALAPPDATA;
      // Pass through the TTS URL in case the python bridge needs it
      if (process.env.VOICE_SOUNDBOARD_TTS_URL) env.VOICE_SOUNDBOARD_TTS_URL = process.env.VOICE_SOUNDBOARD_TTS_URL;
      // Pass output dir, cache dir, and airgap/auto-install controls to the Python bridge
      if (process.env.VOICE_SOUNDBOARD_OUTPUT_DIR) env.VOICE_SOUNDBOARD_OUTPUT_DIR = process.env.VOICE_SOUNDBOARD_OUTPUT_DIR;
      if (process.env.VOICE_SOUNDBOARD_CACHE_DIR) env.VOICE_SOUNDBOARD_CACHE_DIR = process.env.VOICE_SOUNDBOARD_CACHE_DIR;
      if (process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_PIP) env.VOICE_SOUNDBOARD_DISABLE_AUTO_PIP = process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_PIP;
      if (process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD) env.VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD = process.env.VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD;

      const child = spawn(this.pythonCommand, this.spawnArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        cwd: BRIDGE_MODULE_DIR,
      });
      this.proc = child;
      this.buffer = "";

      const healthId = randomUUID();
      let settled = false;
      const settleResolve = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const settleReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const startTimer = setTimeout(() => {
        this.pending.delete(healthId);
        this.kill(`Python backend did not start within ${this.startupTimeout}ms`);
        settleReject(new PythonBackendError(
          `Python backend did not start within ${this.startupTimeout}ms`,
          "BACKEND_TIMEOUT",
        ));
      }, this.startupTimeout);

      child.stdin!.on("error", () => {
        // Ignore broken-pipe write errors; handled via process error/exit events
      });

      child.stdout!.on("data", (chunk: Buffer) => {
        if (this.proc !== child) return;
        this.buffer += chunk.toString();
        this.drainBuffer();
      });

      child.stderr!.on("data", (chunk: Buffer) => {
        // Log stderr but don't treat as protocol data
        const text = chunk.toString().trim();
        if (text) {
          process.stderr.write(`[python-backend] ${text}\n`);
        }
      });

      child.on("error", (err) => {
        clearTimeout(startTimer);
        const startError = new PythonBackendError(
          `Failed to start python: ${err.message}`,
          "BACKEND_UNREACHABLE",
        );
        if (this.proc === child) {
          this.pending.delete(healthId);
          this.rejectAllPending(`Failed to start python: ${err.message}`);
          this.proc = null;
          this._ready = false;
          this.buffer = "";
        }
        settleReject(startError);
      });

      child.on("exit", (code) => {
        clearTimeout(startTimer);
        if (this.proc === child) {
          this._ready = false;
          this.proc = null;
          this.buffer = "";
          this.rejectAllPending(`Python process exited with code ${code}`);
        }
        settleReject(new PythonBackendError(
          `Python process exited with code ${code}`,
          "BACKEND_UNREACHABLE",
        ));
      });

      // Send a health check to confirm startup
      const healthMsg = JSON.stringify({ id: healthId, op: "health" }) + "\n";

      this.pending.set(healthId, {
        resolve: () => {
          clearTimeout(startTimer);
          this._ready = true;
          settleResolve();
        },
        reject: (err) => {
          clearTimeout(startTimer);
          settleReject(err);
        },
        timer: startTimer,
      });

      child.stdin!.write(healthMsg);
    });
  }

  /** Send a request to the Python process and wait for a response. */
  private send(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (!this.proc || this.proc.killed) {
        reject(new PythonBackendError("Python process not running", "BACKEND_UNREACHABLE"));
        return;
      }

      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PythonBackendError(
          `Request timed out after ${this.timeout}ms`,
          "BACKEND_TIMEOUT",
        ));
      }, this.timeout);

      this.pending.set(id, { resolve, reject, timer });
      const msg = JSON.stringify({ id, ...payload }) + "\n";
      this.proc.stdin!.write(msg);
    });
  }

  /** Drain the stdout buffer for complete NDJSON lines. */
  private drainBuffer(): void {
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop()!;
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // Skip malformed lines
      }

      const id = msg.id as string;
      if (!id) continue;

      const pending = this.pending.get(id);
      if (!pending) continue;

      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.resolve(msg);
    }
  }

  /** Reject all pending requests and clear their timers. */
  private rejectAllPending(reason: string): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const pending of entries) {
      clearTimeout(pending.timer);
      pending.reject(new PythonBackendError(reason, "BACKEND_UNREACHABLE"));
    }
  }

  /** Kill the Python process and clean up pending requests. */
  private kill(reason = "Python process terminated"): void {
    const child = this.proc;
    this.proc = null;
    this._ready = false;
    this.buffer = "";

    this.rejectAllPending(reason);

    if (child && !child.killed) {
      try {
        child.stdin?.end();
      } catch {
        // Ignore broken-pipe errors during shutdown
      }
      child.kill();
    }
  }
}
