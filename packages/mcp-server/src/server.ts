/** MCP server — registers tools and connects transport. */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  AmbientEmitter,
  HUMOR_MOODS,
  JAZZ_VOCAL_ARCHETYPES,
  SoundboardError,
  SHIP_LIMITS,
  type ArtifactMode,
  type ProsodyEnvelope,
} from "@mcptoolshop/voice-soundboard-core";
import type { Backend } from "./backend.js";
import { buildStatusResponse } from "./tools/voiceStatus.js";
import { handleSpeak } from "./tools/voiceSpeak.js";
import { handleInterrupt } from "./tools/voiceInterrupt.js";
import { handleDialogue } from "./tools/voiceDialogue.js";
import { handleInnerMonologue } from "./tools/voiceInnerMonologue.js";
import { SynthesisSemaphore, BusyError } from "./concurrency.js";
import { ToolRateLimiter, RateLimitError } from "./rateLimit.js";
import { withTimeout, TimeoutError } from "./timeout.js";
import { startRetentionTimer, DEFAULT_RETENTION_MINUTES, type RetentionHandle } from "./retention.js";
import { redactForLog } from "./redact.js";
import { ValidationError } from "./validation.js";

export interface ServerOptions {
  backend: Backend;
  /** Default artifact mode (overridable per-call). */
  defaultArtifactMode?: ArtifactMode;
  /** Sandboxed output root directory. */
  outputRoot?: string;
  /** Enable ambient/inner-monologue system. Default: false. */
  ambient?: boolean;
  /** Maximum concurrent synthesis requests. Default: SHIP_LIMITS.maxConcurrentSynth. */
  maxConcurrent?: number;
  /** Per-request timeout in ms. Default: SHIP_LIMITS.requestTimeoutMs. */
  requestTimeoutMs?: number;
  /** Retention cleanup period in minutes. Default: 240. Set 0 to disable. */
  retentionMinutes?: number;
}

/**
 * Convert any error into an MCP tool error response.
 * Extracts hint + retryable from SoundboardError subclasses.
 * Never exposes stack traces. Redacts secrets.
 */
function toToolError(error: unknown): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  let code = "INTERNAL_ERROR";
  let message = "Unknown error";
  let hint = "Check voice_status for engine health";
  let retryable = false;

  if (error instanceof SoundboardError) {
    code = error.code;
    message = error.message;
    hint = error.hint;
    retryable = error.retryable;
  } else if (error instanceof Error) {
    message = error.message;
  }

  // Redact any secrets that may have leaked into error messages or hints
  message = redactForLog(message);
  hint = redactForLog(hint);

  return {
    content: [{
      type: "text",
      text: JSON.stringify({ error: true, code, message, hint, retryable }, null, 2),
    }],
    isError: true,
  };
}

function sanitizeUnknown(value: unknown): unknown {
  if (typeof value === "string") {
    return redactForLog(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUnknown(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeUnknown(v);
    }
    return out;
  }
  return value;
}

/**
 * Redact secrets inside structured VoiceErrorResponse payloads returned by
 * handleSpeak/handleDialogue (e.g. fromError(HttpBackendError)) while
 * preserving the existing JSON envelope and traceId.
 */
function sanitizeToolErrorResult<
  T extends { error: true; message: string; hint?: string; context?: Record<string, unknown> },
>(result: T): T {
  return {
    ...result,
    message: redactForLog(result.message),
    ...(typeof result.hint === "string" ? { hint: redactForLog(result.hint) } : {}),
    ...(result.context
      ? { context: sanitizeUnknown(result.context) as Record<string, unknown> }
      : {}),
  };
}

const __serverDirname = dirname(fileURLToPath(import.meta.url));
const SERVER_VERSION: string = (() => {
  try {
    const raw = readFileSync(resolve(__serverDirname, "..", "package.json"), "utf-8");
    return (JSON.parse(raw) as { version?: string }).version ?? "1.4.0";
  } catch {
    return "1.4.0";
  }
})();

const prosodySchema = z.object({
  rateMultiplier: z.number().min(0.5).max(2.0),
  punchlineRateMultiplier: z.number().min(0.5).max(2.0).optional(),
  pitchShiftSemitones: z.number().min(-6).max(6).optional(),
  contourVariance: z.number().min(0).max(2).optional(),
  prePunchBeatMs: z.number().min(0).max(2000).optional(),
  sliders: z.object({
    energy: z.number().optional(),
    sarcasm: z.number().optional(),
    chaos: z.number().optional(),
  }).optional(),
  engineHints: z.record(z.string(), z.unknown()).optional(),
}).describe("Cross-engine prosody envelope (rate, F0 shift, contour variance, micro-pauses, VITS/Kokoro hints)");

/** @deprecated Use toToolError instead. Kept for backward compatibility. */
const safeErrorResponse = toToolError;

export function createServer(
  options: ServerOptions,
): McpServer & { stopRetention(): void } {
  const {
    backend,
    defaultArtifactMode,
    outputRoot,
    ambient,
    maxConcurrent = SHIP_LIMITS.maxConcurrentSynth,
    requestTimeoutMs = SHIP_LIMITS.requestTimeoutMs,
    retentionMinutes = DEFAULT_RETENTION_MINUTES,
  } = options;

  // Create ambient emitter (enabled via --ambient flag or env var)
  const ambientEnabled = ambient
    ?? process.env.VOICE_SOUNDBOARD_AMBIENT_ENABLED === "1";
  const ambientEmitter = new AmbientEmitter({ enabled: ambientEnabled });

  // Guardrails
  const semaphore = new SynthesisSemaphore(maxConcurrent);
  const rateLimiter = new ToolRateLimiter();

  // Retention cleanup (start timer if output root is provided and retention > 0)
  let retentionHandle: RetentionHandle | undefined;
  if (outputRoot && retentionMinutes > 0) {
    retentionHandle = startRetentionTimer(outputRoot, retentionMinutes);
  }

  const stopRetention = (): void => {
    if (retentionHandle) {
      retentionHandle.stop();
      retentionHandle = undefined;
    }
  };

  const server = new McpServer(
    {
      name: "voice-soundboard",
      version: SERVER_VERSION,
    },
    {
      capabilities: { tools: {} },
    },
  );

  // Ensure closing the server also stops any owned retention timer
  const originalClose = server.close.bind(server);
  server.close = async () => {
    stopRetention();
    return originalClose();
  };

  // voice_status — no arguments, lightweight, not rate-limited
  server.registerTool(
    "voice_status",
    {
      description: "Get engine health, available voices, presets, and backend info",
      // readOnlyHint:true — pure read: lists static voices/presets and probes the
      //   backend health; no synthesis, file writes, audio playback, or mutation.
      // destructiveHint:false — reads only, changes nothing.
      // idempotentHint:true — repeated calls report status with no side effects.
      // openWorldHint:true — the health probe reaches an external/remote backend.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const status = await buildStatusResponse(backend);
        return {
          content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
        };
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  // voice_speak — guarded with semaphore + timeout + rate limit
  server.registerTool(
    "voice_speak",
    {
      description: "Synthesize speech from text",
      inputSchema: {
        text: z.string().optional().describe("Text to synthesize (optional when directive or musicalDirective is provided)"),
        voice: z.string().optional().describe("Voice ID, preset name, mood, jazz archetype, or Piper ONNX voice alias"),
        speed: z.number().min(0.5).max(2.0).optional().describe("Speed multiplier (0.5-2.0)"),
        mood: z.enum(HUMOR_MOODS).optional().describe("Comedic mood profile: dry | roast | chaotic | cheeky | cynic | zoomer"),
        prosody: prosodySchema.optional(),
        directive: z.record(z.string(), z.unknown()).optional().describe("ComedicVoiceDirective v2 or MusicalVoiceDirective v1 payload"),
        musicalDirective: z.record(z.string(), z.unknown()).optional().describe("MusicalVoiceDirective v1 payload for swung-pocket, F0 pitch centering, and ribbon-mic club staging"),
        format: z.enum(["wav", "mp3", "ogg", "raw"]).optional().describe("Output audio format"),
        artifactMode: z.enum(["path", "base64"]).optional().describe("Delivery mode: file path or base64"),
        outputDir: z.string().optional().describe("Subdirectory within output root for path mode"),
        sfx: z.boolean().optional().describe("Enable SFX tags [ding], [chime], [pop], etc. (default: false)"),
      },
      // readOnlyHint:false — invokes the TTS backend and writes new audio files (path mode).
      // destructiveHint:false — additive: each artifact uses a unique name, never overwrites.
      // idempotentHint:false — every call synthesizes and emits a fresh artifact.
      // openWorldHint:true — reaches an external/remote TTS engine.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      if (!rateLimiter.check("voice_speak")) {
        return safeErrorResponse(new RateLimitError("voice_speak"));
      }
      try {
        const result = await withTimeout(
          () => semaphore.run(() => handleSpeak({
            ...args,
            prosody: args.prosody as ProsodyEnvelope | undefined,
          }, backend, {
            defaultArtifactMode,
            outputRoot,
          })),
          requestTimeoutMs,
        );
        if ("error" in result && result.error === true) {
          const sanitized = sanitizeToolErrorResult(result);
          return {
            content: [{ type: "text", text: JSON.stringify(sanitized, null, 2) }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (error) {
        return safeErrorResponse(error);
      }
    },
  );

  // voice_interrupt
  server.registerTool(
    "voice_interrupt",
    {
      description: "Stop or rollback active audio synthesis",
      inputSchema: {
        streamId: z.string().optional().describe("Stream ID to interrupt"),
        reason: z.enum(["user_spoke", "context_change", "timeout", "manual"]).optional().describe("Reason for interruption"),
      },
      // readOnlyHint:false — control op: stops/rolls back active synthesis (mutates engine state).
      // destructiveHint:true — tears down / discards in-flight audio work.
      // idempotentHint:true — interrupting an already-stopped stream converges to the same state.
      // openWorldHint:true — targets the external/remote audio engine.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const result = await handleInterrupt(args, backend);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  // voice_dialogue — guarded with semaphore + timeout + rate limit
  server.registerTool(
    "voice_dialogue",
    {
      description: "Synthesize multi-speaker dialogue from a script",
      inputSchema: {
        script: z.string().describe("Dialogue script: 'Speaker: text' per line, with optional [pause Xms] directives"),
        cast: z.record(
          z.string(),
          z.union([
            z.string(),
            z.object({
              voice: z.string().optional(),
              mood: z.enum(HUMOR_MOODS).optional(),
              archetype: z.enum(JAZZ_VOCAL_ARCHETYPES).optional(),
            }),
          ]),
        ).optional().describe("Speaker → voice/preset/mood/archetype mapping (uncast speakers are auto-assigned)"),
        mood: z.enum(HUMOR_MOODS).optional().describe("Default comedic mood for speakers without an explicit cast mood"),
        musicalDirective: z.record(z.string(), z.unknown()).optional().describe("Shared MusicalVoiceDirective v1 context (pocket, harmony, mix) applied across dialogue lines"),
        sfx: z.boolean().optional().describe("Enable inline SFX tags [ding], [pop], etc. per line (default: false)"),
        speed: z.number().min(0.5).max(2.0).optional().describe("Base speed multiplier for all lines"),
        concat: z.boolean().optional().describe("Concatenate all audio into a single file"),
        debug: z.boolean().optional().describe("Include cue_sheet and parse_warnings in response"),
        artifactMode: z.enum(["path", "base64"]).optional().describe("Delivery mode: file path or base64"),
        outputDir: z.string().optional().describe("Subdirectory within output root for path mode"),
      },
      // readOnlyHint:false — synthesizes each line via the TTS backend and writes new audio files.
      // destructiveHint:false — additive: unique filenames, never overwrites existing data.
      // idempotentHint:false — every call produces fresh per-line artifacts.
      // openWorldHint:true — reaches an external/remote TTS engine.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      if (!rateLimiter.check("voice_dialogue")) {
        return safeErrorResponse(new RateLimitError("voice_dialogue"));
      }
      try {
        const result = await withTimeout(
          () => semaphore.run(() => handleDialogue(args as any, backend, {
            defaultArtifactMode,
            outputRoot,
          })),
          requestTimeoutMs,
        );
        if ("error" in result && result.error === true) {
          const sanitized = sanitizeToolErrorResult(result);
          return {
            content: [{ type: "text", text: JSON.stringify(sanitized, null, 2) }],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        };
      } catch (error) {
        return safeErrorResponse(error);
      }
    },
  );

  // voice_inner_monologue — lightweight, not rate-limited by server (has own rate limiter)
  server.registerTool(
    "voice_inner_monologue",
    {
      description: "Submit an ephemeral inner-monologue micro-utterance. Rate-limited, redacted, volatile. Requires VOICE_SOUNDBOARD_AMBIENT_ENABLED=1.",
      inputSchema: {
        text: z.string().max(500).describe("The monologue text (max 500 chars). Sensitive content is auto-redacted."),
        category: z.enum(["general", "thinking", "observation", "debug"]).optional().describe("Category tag (default: 'general')"),
      },
      // readOnlyHint:false — mutates the in-process ambient buffer (appends an entry, updates cooldowns).
      // destructiveHint:false — additive append; FIFO eviction is incidental housekeeping, not user-facing deletion.
      // idempotentHint:false — each accepted call appends another entry and advances cooldowns.
      // openWorldHint:false — purely local/in-process: no subprocess, network, file, or audio-device access.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = handleInnerMonologue(args, ambientEmitter);
        const isError = !result.accepted;
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError,
        };
      } catch (error) {
        return toToolError(error);
      }
    },
  );

  return Object.assign(server, { stopRetention });
}
