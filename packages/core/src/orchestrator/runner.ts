/**
 * Plan runner — sequentially synthesizes chunks from a SpeechPlan.
 *
 * Supports:
 *   - Sequential chunk synthesis with abort support
 *   - Path and base64 artifact modes
 *   - Optional WAV concatenation
 */

import { readFile, writeFile } from "node:fs/promises";
import type { SpeechPlan } from "../ssml/types.js";
import { chunkText } from "../chunking/chunker.js";
import type { ChunkingOptions } from "../chunking/types.js";
import type {
  SynthesizeFn,
  RunPlanOptions,
  SpeechResult,
  ChunkArtifact,
  OrchestratorWarning,
  PlanSegmentContext,
} from "./types.js";
import { concatWavFiles, concatWavBase64 } from "./concat.js";
import { buildSilenceWav, normalizeWavToLufs } from "../audio/lufs.js";
import { conditionMusicalStem, MUSICAL_SESSION_SAMPLE_RATE } from "../audio/ribbon-eq.js";
import { chunkLimitForSpeed } from "../prosody/compiler.js";

export interface RunPlanInput {
  /** The speech plan (from SSML parser or plain text). */
  plan: SpeechPlan;
  /** Function to synthesize a single text chunk. */
  synthesize: SynthesizeFn;
  /** Orchestrator options. */
  options: RunPlanOptions;
  /** Chunking options (optional overrides). */
  chunkingOptions?: ChunkingOptions;
}

interface CompiledWorkItem {
  readonly kind: "speech" | "silence";
  readonly text?: string;
  readonly silenceMs?: number;
  readonly context?: PlanSegmentContext;
}

async function normalizeArtifactIfWav(
  artifact: ChunkArtifact,
  targetLufs: number | false | undefined,
  activeSpeechGate?: boolean,
): Promise<ChunkArtifact> {
  if (targetLufs === false || targetLufs === undefined || artifact.format !== "wav") {
    return artifact;
  }
  if (artifact.audioBytesBase64) {
    const buf = Buffer.from(artifact.audioBytesBase64, "base64");
    const norm = normalizeWavToLufs(buf, {
      targetLufs,
      activeSpeechGate,
      useTruePeak: activeSpeechGate,
    });
    return { ...artifact, audioBytesBase64: norm.toString("base64") };
  }
  if (artifact.audioPath) {
    const buf = await readFile(artifact.audioPath);
    const norm = normalizeWavToLufs(buf, {
      targetLufs,
      activeSpeechGate,
      useTruePeak: activeSpeechGate,
    });
    await writeFile(artifact.audioPath, norm, { mode: 0o600 });
    return artifact;
  }
  return artifact;
}

/**
 * Run a speech plan through the synthesis pipeline.
 *
 * When SSML `<break>` or `<prosody rate>` events are present, preserves exact
 * intra-utterance pause buffers and per-segment rate multipliers instead of
 * flattening `plan.plainText`.
 */
export async function runPlan(input: RunPlanInput): Promise<SpeechResult> {
  const { plan, synthesize, options, chunkingOptions } = input;
  const warnings: OrchestratorWarning[] = [...plan.warnings];

  if (!plan.plainText && !plan.segments.some((s) => s.type === "event" && s.event.type === "break")) {
    return {
      chunks: [],
      totalDurationMs: 0,
      chunkCount: 0,
      interrupted: false,
      warnings,
    };
  }

  const hasProsodicEvents = Boolean(options.preserveProsodyEvents) && plan.wasSSML && plan.segments.some(
    (s) => s.type === "event" && (s.event.type === "break" || s.event.type === "prosody" || s.event.type === "emphasis"),
  );

  const workItems: CompiledWorkItem[] = [];

  if (!hasProsodicEvents) {
    const chunkResult = chunkText(plan.plainText, chunkingOptions);
    warnings.push(...chunkResult.warnings);
    for (const chunk of chunkResult.chunks) {
      workItems.push({ kind: "speech", text: chunk, context: { rateMultiplier: 1.0 } });
    }
  } else {
    const rateStack: number[] = [1.0];
    const emphasisStack: Array<"strong" | "moderate" | "reduced" | "none"> = [];

    for (const seg of plan.segments) {
      if (seg.type === "event") {
        if (seg.event.type === "break" && seg.event.timeMs > 0) {
          workItems.push({ kind: "silence", silenceMs: seg.event.timeMs });
        } else if (seg.event.type === "prosody") {
          rateStack.push(seg.event.rate);
        } else if (seg.event.type === "prosody_end") {
          if (rateStack.length > 1) rateStack.pop();
        } else if (seg.event.type === "emphasis") {
          emphasisStack.push(seg.event.level);
        } else if (seg.event.type === "emphasis_end") {
          if (emphasisStack.length > 0) emphasisStack.pop();
        }
        continue;
      }

      const activeRate = rateStack[rateStack.length - 1] ?? 1.0;
      const activeEmphasis = emphasisStack[emphasisStack.length - 1];
      const maxChunkChars = chunkLimitForSpeed(
        activeRate,
        chunkingOptions?.maxChunkChars,
      );
      const chunkResult = chunkText(seg.value, {
        ...chunkingOptions,
        maxChunkChars,
      });
      warnings.push(...chunkResult.warnings);
      for (const chunk of chunkResult.chunks) {
        workItems.push({
          kind: "speech",
          text: chunk,
          context: {
            rateMultiplier: activeRate,
            ...(activeEmphasis ? { emphasisLevel: activeEmphasis } : {}),
          },
        });
      }
    }
  }

  if (workItems.length === 0) {
    return {
      chunks: [],
      totalDurationMs: 0,
      chunkCount: 0,
      interrupted: false,
      warnings,
    };
  }

  const artifacts: ChunkArtifact[] = [];
  let interrupted = false;
  let speechChunkIdx = 0;
  let detectedSampleRate = 24000;

  for (let i = 0; i < workItems.length; i++) {
    if (options.signal?.aborted) {
      interrupted = true;
      warnings.push({
        code: "SYNTHESIS_INTERRUPTED",
        message: `Synthesis interrupted after ${speechChunkIdx} chunks`,
      });
      break;
    }

    const item = workItems[i];
    if (item.kind === "silence" && item.silenceMs && item.silenceMs > 0) {
      const silenceWav = buildSilenceWav(item.silenceMs, detectedSampleRate);
      artifacts.push({
        audioBytesBase64: silenceWav.toString("base64"),
        durationMs: item.silenceMs,
        sampleRate: detectedSampleRate,
        format: "wav",
      });
      continue;
    }

    if (item.kind === "speech" && item.text) {
      const rawArtifact = await synthesize(item.text, speechChunkIdx, item.context);
      speechChunkIdx++;
      if (rawArtifact.sampleRate > 0) {
        detectedSampleRate = rawArtifact.sampleRate;
      }
      const normArtifact = await normalizeArtifactIfWav(
        rawArtifact,
        options.musicalDirective ? false : options.normalizeLufs,
        options.activeSpeechLufsGate,
      );
      artifacts.push(normArtifact);
    }
  }

  const totalDurationMs = artifacts.reduce((sum, a) => sum + a.durationMs, 0);

  if (options.concat && artifacts.length > 1 && !interrupted) {
    try {
      if (options.artifactMode === "base64") {
        const { base64, durationMs } = await concatWavBase64(artifacts);
        if (options.musicalDirective) {
          const cond = await conditionMusicalStem({
            rawWav: Buffer.from(base64, "base64"),
            directive: options.musicalDirective,
            voiceUsed: options.voiceUsed ?? "bm_george",
            outputDir: options.outputDir,
          });
          return {
            chunks: artifacts,
            concatBase64: cond.ribbonDryWav.toString("base64"),
            totalDurationMs: Math.max(1, Math.round(cond.receipt.wavDurationMs)),
            chunkCount: artifacts.length,
            interrupted,
            warnings,
            musicalReceipt: cond.receipt,
          };
        }
        return {
          chunks: artifacts,
          concatBase64: base64,
          totalDurationMs: durationMs,
          chunkCount: artifacts.length,
          interrupted,
          warnings,
        };
      } else if (options.outputDir) {
        const { path, durationMs } = await concatWavFiles(artifacts, options.outputDir);
        if (options.musicalDirective) {
          const rawBuf = await readFile(path);
          const cond = await conditionMusicalStem({
            rawWav: rawBuf,
            directive: options.musicalDirective,
            voiceUsed: options.voiceUsed ?? "bm_george",
            outputDir: options.outputDir,
          });
          await writeFile(path, cond.ribbonDryWav, { mode: 0o600 });
          return {
            chunks: artifacts,
            concatPath: path,
            totalDurationMs: Math.max(1, Math.round(cond.receipt.wavDurationMs)),
            chunkCount: artifacts.length,
            interrupted,
            warnings,
            musicalReceipt: cond.receipt,
          };
        }
        return {
          chunks: artifacts,
          concatPath: path,
          totalDurationMs: durationMs,
          chunkCount: artifacts.length,
          interrupted,
          warnings,
        };
      }
    } catch (err) {
      warnings.push({
        code: "CONCAT_FAILED",
        message: `WAV concatenation failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (options.musicalDirective && artifacts.length === 1 && !interrupted && artifacts[0].format === "wav") {
    const single = artifacts[0];
    if (single.audioBytesBase64) {
      const cond = await conditionMusicalStem({
        rawWav: Buffer.from(single.audioBytesBase64, "base64"),
        directive: options.musicalDirective,
        voiceUsed: options.voiceUsed ?? "bm_george",
        outputDir: options.outputDir,
      });
      const updatedChunk: ChunkArtifact = {
        ...single,
        audioBytesBase64: cond.ribbonDryWav.toString("base64"),
        durationMs: Math.max(1, Math.round(cond.receipt.wavDurationMs)),
        sampleRate: MUSICAL_SESSION_SAMPLE_RATE,
      };
      return {
        chunks: [updatedChunk],
        totalDurationMs: updatedChunk.durationMs,
        chunkCount: 1,
        interrupted,
        warnings,
        musicalReceipt: cond.receipt,
      };
    }
    if (single.audioPath) {
      const rawBuf = await readFile(single.audioPath);
      const cond = await conditionMusicalStem({
        rawWav: rawBuf,
        directive: options.musicalDirective,
        voiceUsed: options.voiceUsed ?? "bm_george",
        outputDir: options.outputDir,
      });
      await writeFile(single.audioPath, cond.ribbonDryWav, { mode: 0o600 });
      const updatedChunk: ChunkArtifact = {
        ...single,
        durationMs: Math.max(1, Math.round(cond.receipt.wavDurationMs)),
        sampleRate: MUSICAL_SESSION_SAMPLE_RATE,
      };
      return {
        chunks: [updatedChunk],
        totalDurationMs: updatedChunk.durationMs,
        chunkCount: 1,
        interrupted,
        warnings,
        musicalReceipt: cond.receipt,
      };
    }
  }

  return {
    chunks: artifacts,
    totalDurationMs,
    chunkCount: artifacts.length,
    interrupted,
    warnings,
  };
}
