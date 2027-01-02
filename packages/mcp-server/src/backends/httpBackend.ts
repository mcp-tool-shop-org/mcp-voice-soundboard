/** HTTP TTS backend — POST to any TTS endpoint with timeouts + schema checks. */

import { isAbsolute, relative, resolve, sep } from "node:path";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Backend, BackendHealth, SynthesisResult } from "../backend.js";
import {
  defaultOutputRoot,
  redactSensitive,
  SoundboardError,
  type SynthesisRequest,
} from "@mcptoolshop/voice-soundboard-core";
import { validateAudioDownloadUrl, validateOutboundTtsEndpoint } from "../httpSecurity.js";

export interface HttpBackendConfig {
  url: string;
  token?: string;
  /** Request timeout in ms (default: 15000). */
  timeout?: number;
  /** Max response body size in bytes (default: 50MB). */
  maxResponseSize?: number;
  /** Redact secrets/PII before sending text to external HTTP TTS services. */
  redactOutbound?: boolean;
  /** Allow sending Bearer token over non-loopback http:// (default: false). */
  allowInsecureHttp?: boolean;
}

const BACKEND_HINTS: Record<string, string> = {
  BACKEND_TIMEOUT: "Increase timeout or check backend health",
  BACKEND_BAD_RESPONSE: "Check backend logs for errors",
  BACKEND_UNREACHABLE: "Verify backend URL and ensure the service is running",
};

/** Error thrown by the HTTP backend with a stable code. */
export class HttpBackendError extends SoundboardError {
  readonly statusCode?: number;

  constructor(
    message: string,
    code: "BACKEND_TIMEOUT" | "BACKEND_BAD_RESPONSE" | "BACKEND_UNREACHABLE",
    statusCode?: number,
  ) {
    super(code, message, BACKEND_HINTS[code] ?? "Check backend configuration", { retryable: code === "BACKEND_TIMEOUT" });
    this.name = "HttpBackendError";
    this.statusCode = statusCode;
  }
}

const DEFAULT_TIMEOUT = 15_000;
const DEFAULT_MAX_RESPONSE = 50 * 1024 * 1024; // 50MB
const ALLOWED_AUDIO_FORMATS = new Set<string>(["wav", "mp3", "ogg", "raw"]);

export class HttpBackend implements Backend {
  readonly type = "http" as const;
  readonly ready: boolean;
  private readonly url: string;
  private readonly token?: string;
  private readonly timeout: number;
  private readonly maxResponseSize: number;
  private readonly redactOutbound: boolean;
  private readonly allowInsecureHttp: boolean;

  constructor(config: HttpBackendConfig) {
    this.url = config.url;
    this.token = config.token;
    this.timeout = config.timeout ?? DEFAULT_TIMEOUT;
    this.maxResponseSize = config.maxResponseSize ?? DEFAULT_MAX_RESPONSE;
    this.redactOutbound = config.redactOutbound
      ?? process.env.VOICE_SOUNDBOARD_REDACT_OUTBOUND === "1";
    this.allowInsecureHttp = config.allowInsecureHttp
      ?? process.env.VOICE_SOUNDBOARD_ALLOW_INSECURE_HTTP === "true";
    this.ready = !!config.url;
  }

  async health(): Promise<BackendHealth> {
    if (!this.url) {
      return { ready: false, details: "No TTS URL configured" };
    }

    const security = validateOutboundTtsEndpoint(this.url, this.token, this.allowInsecureHttp);
    if (!security.ok) {
      return { ready: false, details: security.reason };
    }

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const resp = await fetch(this.url, {
        method: "GET",
        signal: controller.signal,
        headers: this.buildHeaders(),
      });
      clearTimeout(timer);
      return {
        ready: resp.ok,
        details: `HTTP ${resp.status} from ${this.url}`,
      };
    } catch (e) {
      return {
        ready: false,
        details: `Cannot reach ${this.url}: ${(e as Error).message}`,
      };
    }
  }

  async synthesize(request: SynthesisRequest): Promise<SynthesisResult> {
    if (!this.url) {
      throw new HttpBackendError("No TTS URL configured", "BACKEND_UNREACHABLE");
    }

    const security = validateOutboundTtsEndpoint(this.url, this.token, this.allowInsecureHttp);
    if (!security.ok) {
      throw new HttpBackendError(security.reason, "BACKEND_UNREACHABLE");
    }

    const outboundText = this.redactOutbound
      ? redactSensitive(request.text).text
      : request.text;

    const payload = {
      text: outboundText,
      voice: request.resolved.voice.id,
      speed: request.resolved.speed,
      format: request.artifact.format,
      trace_id: request.traceId,
      artifact_mode: request.artifact.mode,
      ...(request.mood ? { mood: request.mood } : {}),
      ...(request.archetype ? { archetype: request.archetype } : {}),
      ...(request.prosody ? { prosody: request.prosody } : {}),
    };

    let resp: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeout);
      resp = await fetch(this.url, {
        method: "POST",
        body: JSON.stringify(payload),
        signal: controller.signal,
        headers: {
          ...this.buildHeaders(),
          "Content-Type": "application/json",
        },
      });
      clearTimeout(timer);
    } catch (e) {
      const err = e as Error;
      if (err.name === "AbortError") {
        throw new HttpBackendError(
          `Request timed out after ${this.timeout}ms`,
          "BACKEND_TIMEOUT",
        );
      }
      throw new HttpBackendError(
        `Cannot reach TTS backend: ${err.message}`,
        "BACKEND_UNREACHABLE",
      );
    }

    if (!resp.ok) {
      let body = "";
      try { body = await resp.text(); } catch {}
      throw new HttpBackendError(
        `Backend returned HTTP ${resp.status}: ${body.slice(0, 200)}`,
        "BACKEND_BAD_RESPONSE",
        resp.status,
      );
    }

    // Read body with size check
    const contentLength = resp.headers.get("content-length");
    if (contentLength && parseInt(contentLength, 10) > this.maxResponseSize) {
      throw new HttpBackendError(
        `Response too large: ${contentLength} bytes exceeds ${this.maxResponseSize}`,
        "BACKEND_BAD_RESPONSE",
      );
    }

    const body = await this.readResponseBody(resp);
    return this.parseResponse(body, request);
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async readResponseBody(resp: Response): Promise<Record<string, unknown>> {
    const contentType = resp.headers.get("content-type") ?? "";

    if (contentType.includes("application/json")) {
      const text = await resp.text();
      if (text.length > this.maxResponseSize) {
        throw new HttpBackendError(
          `Response body too large: ${text.length} chars`,
          "BACKEND_BAD_RESPONSE",
        );
      }
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new HttpBackendError(
          "Backend returned invalid JSON",
          "BACKEND_BAD_RESPONSE",
        );
      }
    }

    // Binary audio response — treat as raw bytes
    if (contentType.includes("audio/") || contentType.includes("application/octet-stream")) {
      const arrayBuf = await resp.arrayBuffer();
      if (arrayBuf.byteLength > this.maxResponseSize) {
        throw new HttpBackendError(
          `Binary response too large: ${arrayBuf.byteLength} bytes`,
          "BACKEND_BAD_RESPONSE",
        );
      }
      const buf = Buffer.from(arrayBuf);
      validateWavHeader(buf);
      return { audio_bytes_base64: buf.toString("base64"), _binary: true };
    }

    throw new HttpBackendError(
      `Unexpected content type: ${contentType}`,
      "BACKEND_BAD_RESPONSE",
    );
  }

  private async parseResponse(
    body: Record<string, unknown>,
    request: SynthesisRequest,
  ): Promise<SynthesisResult> {
    // Accept three shapes:
    // 1. { audio_bytes_base64: string }
    // 2. { audio_url: string }
    // 3. { audio_path: string }

    const sampleRate = typeof body.sample_rate === "number" ? body.sample_rate : 24000;
    const durationMs = typeof body.duration_ms === "number" ? body.duration_ms : 0;
    const format = validateAudioFormat(body.format, request.artifact.format);

    if (typeof body.audio_bytes_base64 === "string") {
      const bytes = Buffer.from(body.audio_bytes_base64, "base64");
      validateWavHeader(bytes);

      if (request.artifact.mode === "base64") {
        return {
          audioBytesBase64: body.audio_bytes_base64,
          durationMs,
          sampleRate,
          format,
        };
      }

      // Client wants path — write to disk inside the sandboxed output directory
      const outputDir = request.artifact.outputDir ?? defaultOutputRoot();
      const audioPath = await resolveSafeGeneratedPath(outputDir, format);
      await writeFile(audioPath, bytes, { mode: 0o600, flag: "wx" });
      return { audioPath, durationMs, sampleRate, format };
    }

    if (typeof body.audio_path === "string") {
      if (request.artifact.mode === "base64") {
        // Would need to read the file — for now, reject remote paths for base64 requests
        throw new HttpBackendError(
          "Backend returned a path but client requested base64 — not yet supported for remote paths",
          "BACKEND_BAD_RESPONSE",
        );
      }
      const outputDir = request.artifact.outputDir ?? defaultOutputRoot();
      const audioPath = await validateReturnedAudioPath(
        body.audio_path,
        outputDir,
        this.maxResponseSize,
      );
      return {
        audioPath,
        durationMs,
        sampleRate,
        format,
      };
    }

    if (typeof body.audio_url === "string") {
      const urlCheck = validateAudioDownloadUrl(body.audio_url, this.url);
      if (!urlCheck.ok) {
        throw new HttpBackendError(urlCheck.reason, "BACKEND_BAD_RESPONSE");
      }

      // Download audio with redirect blocking, request timeout, and streaming size limit
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeout);
      let audioBytes: Buffer;
      try {
        const audioResp = await fetch(urlCheck.url, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
        });
        if (audioResp.status >= 300 && audioResp.status < 400) {
          throw new HttpBackendError(
            `Audio download redirected (HTTP ${audioResp.status}) — redirects are not allowed`,
            "BACKEND_BAD_RESPONSE",
            audioResp.status,
          );
        }
        if (!audioResp.ok) {
          throw new HttpBackendError(
            `Failed to download audio: HTTP ${audioResp.status}`,
            "BACKEND_BAD_RESPONSE",
            audioResp.status,
          );
        }
        audioBytes = await readBodyWithLimit(audioResp, this.maxResponseSize);
      } catch (e) {
        if (e instanceof HttpBackendError) {
          throw e;
        }
        const err = e as Error;
        if (err.name === "AbortError") {
          throw new HttpBackendError(
            `Audio download timed out after ${this.timeout}ms`,
            "BACKEND_TIMEOUT",
          );
        }
        throw new HttpBackendError(
          `Failed to download audio: ${err.message}`,
          "BACKEND_BAD_RESPONSE",
        );
      } finally {
        clearTimeout(timer);
      }

      validateWavHeader(audioBytes);

      if (request.artifact.mode === "base64") {
        return {
          audioBytesBase64: audioBytes.toString("base64"),
          durationMs,
          sampleRate,
          format,
        };
      }

      const outputDir = request.artifact.outputDir ?? defaultOutputRoot();
      const audioPath = await resolveSafeGeneratedPath(outputDir, format);
      await writeFile(audioPath, audioBytes, { mode: 0o600, flag: "wx" });
      return { audioPath, durationMs, sampleRate, format };
    }

    throw new HttpBackendError(
      "Backend response missing audio_bytes_base64, audio_path, or audio_url",
      "BACKEND_BAD_RESPONSE",
    );
  }
}

/** Validate audio format against the canonical allowlist before filename construction. */
function validateAudioFormat(raw: unknown, fallback: string): string {
  const source = raw === undefined || raw === null ? fallback : raw;
  if (typeof source !== "string") {
    throw new HttpBackendError(
      "Backend returned invalid audio format",
      "BACKEND_BAD_RESPONSE",
    );
  }
  const normalized = source.toLowerCase();
  if (!ALLOWED_AUDIO_FORMATS.has(normalized)) {
    throw new HttpBackendError(
      `Unsupported audio format returned by backend: ${source.slice(0, 32)}`,
      "BACKEND_BAD_RESPONSE",
    );
  }
  return normalized;
}

function isContainedPath(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  return (
    Boolean(rel) &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith("../") &&
    !rel.startsWith("..\\") &&
    !isAbsolute(rel)
  );
}

/** Construct a safe generated output path contained directly inside outputDir. */
async function resolveSafeGeneratedPath(outputDir: string, format: string): Promise<string> {
  const safeDir = resolve(outputDir);
  await mkdir(safeDir, { recursive: true, mode: 0o700 });
  const filename = `vsmcp_${randomUUID().slice(0, 8)}.${format}`;
  const candidate = resolve(safeDir, filename);
  if (!isContainedPath(safeDir, candidate) || relative(safeDir, candidate) !== filename) {
    throw new HttpBackendError(
      "Generated audio path escaped output directory",
      "BACKEND_BAD_RESPONSE",
    );
  }
  return candidate;
}

/** Validate that a backend-supplied audio_path is a real regular file contained inside allowedDir. */
async function validateReturnedAudioPath(
  rawPath: string,
  allowedDir: string,
  maxFileSize: number,
): Promise<string> {
  if (!rawPath || rawPath.includes("\0")) {
    throw new HttpBackendError(
      "Backend returned invalid audio_path",
      "BACKEND_BAD_RESPONSE",
    );
  }
  if (!isAbsolute(rawPath)) {
    throw new HttpBackendError(
      "Backend returned non-absolute audio_path — rejected",
      "BACKEND_BAD_RESPONSE",
    );
  }

  const allowedRoot = resolve(allowedDir);
  const candidate = resolve(rawPath);
  if (!isContainedPath(allowedRoot, candidate)) {
    throw new HttpBackendError(
      "Backend returned audio_path outside allowed output directory",
      "BACKEND_BAD_RESPONSE",
    );
  }

  let fileStat;
  try {
    fileStat = await lstat(candidate);
  } catch {
    throw new HttpBackendError(
      "Backend returned audio_path that does not exist or cannot be accessed",
      "BACKEND_BAD_RESPONSE",
    );
  }

  if (fileStat.isSymbolicLink()) {
    throw new HttpBackendError(
      "Backend returned symlink audio_path — not allowed",
      "BACKEND_BAD_RESPONSE",
    );
  }
  if (!fileStat.isFile()) {
    throw new HttpBackendError(
      "Backend returned audio_path that is not a regular file",
      "BACKEND_BAD_RESPONSE",
    );
  }
  if (fileStat.size > maxFileSize) {
    throw new HttpBackendError(
      `Backend audio_path too large: ${fileStat.size} bytes exceeds ${maxFileSize}`,
      "BACKEND_BAD_RESPONSE",
    );
  }

  let realRoot: string;
  let realCandidate: string;
  try {
    [realRoot, realCandidate] = await Promise.all([
      realpath(allowedRoot),
      realpath(candidate),
    ]);
  } catch {
    throw new HttpBackendError(
      "Backend returned audio_path that could not be verified inside output directory",
      "BACKEND_BAD_RESPONSE",
    );
  }

  if (!isContainedPath(realRoot, realCandidate)) {
    throw new HttpBackendError(
      "Backend returned audio_path resolving outside allowed output directory",
      "BACKEND_BAD_RESPONSE",
    );
  }

  return realCandidate;
}

/** Read a fetch Response body while enforcing maxBytes both via header and streamed byte count. */
async function readBodyWithLimit(resp: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = resp.headers.get("content-length");
  if (contentLength) {
    const parsedLength = Number.parseInt(contentLength, 10);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new HttpBackendError(
        `Audio download too large: ${parsedLength} bytes exceeds ${maxBytes}`,
        "BACKEND_BAD_RESPONSE",
      );
    }
  }

  if (!resp.body) {
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new HttpBackendError(
        `Audio download too large: ${buf.byteLength} bytes exceeds ${maxBytes}`,
        "BACKEND_BAD_RESPONSE",
      );
    }
    return buf;
  }

  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HttpBackendError(
        `Audio download too large: exceeds ${maxBytes} bytes`,
        "BACKEND_BAD_RESPONSE",
      );
    }
    chunks.push(Buffer.from(value));
  }

  return Buffer.concat(chunks, totalBytes);
}

/**
 * Validate that bytes look like a WAV file (RIFF....WAVE header).
 * Only checks WAV — other formats pass through unchecked.
 */
function validateWavHeader(buf: Buffer): void {
  if (buf.length < 12) return; // Too small to validate
  const riff = buf.subarray(0, 4).toString("ascii");
  const wave = buf.subarray(8, 12).toString("ascii");
  if (riff === "RIFF" && wave !== "WAVE") {
    throw new HttpBackendError(
      "Response has RIFF header but is not WAVE format",
      "BACKEND_BAD_RESPONSE",
    );
  }
}
