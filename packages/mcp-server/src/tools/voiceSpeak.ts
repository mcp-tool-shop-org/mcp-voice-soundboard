/** voice_speak tool — synthesize speech with prosody, mood, emotion, SSML-lite, SFX, and -18 LUFS stem mastering. */

import { readFile, writeFile } from "node:fs/promises";
import {
  buildSynthesisRequest,
  errorResponse,
  fromError,
  defaultOutputRoot,
  resolveOutputDir,
  hasEmotionTags,
  runEmotionPlan,
  looksLikeSsml,
  parseSsmlLite,
  runPlan,
  hasSfxTags,
  parseSfxTags,
  generateSfxWav,
  getSfxDurationMs,
  concatWavFiles,
  concatWavBase64,
  normalizeWavToLufs,
  DEFAULT_SPEECH_LUFS,
  MUSICAL_SESSION_SAMPLE_RATE,
  MUSICAL_VOICE_DIRECTIVE_SCHEMA,
  chunkLimitForSpeed,
  conditionMusicalStem,
  validateComedicVoiceDirective,
  validateMusicalVoiceDirective,
  type VoiceSpeakResponse,
  type VoiceErrorResponse,
  type ArtifactMode,
  type OutputFormat,
  type EmotionSynthesisContext,
  type ChunkArtifact,
  type SynthesisRequest,
  type HumorMood,
  type ProsodyEnvelope,
  type ComedicVoiceDirective,
  type MusicalVoiceDirective,
} from "@mcptoolshop/voice-soundboard-core";
import type { Backend, SynthesisResult } from "../backend.js";

export interface SpeakArgs {
  text?: string;
  voice?: string;
  speed?: number;
  mood?: HumorMood;
  prosody?: ProsodyEnvelope;
  directive?: ComedicVoiceDirective | MusicalVoiceDirective | Record<string, unknown>;
  musicalDirective?: MusicalVoiceDirective | Record<string, unknown>;
  sfx?: boolean;
  format?: string;
  artifactMode?: string;
  outputDir?: string;
}

export interface SpeakDefaults {
  defaultArtifactMode?: ArtifactMode;
  outputRoot?: string;
}

function clampSpeed(speed: number): number {
  return Math.max(0.5, Math.min(2.0, Math.round(speed * 1000) / 1000));
}

function escapeXmlText(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Split plain text into [setup, punchline] at the final rhetorical pivot when
 * two-rate comedic timing (`punchlineRateMultiplier` + `prePunchBeatMs`) is requested.
 */
function splitSetupAndPunchline(text: string): [string, string] | null {
  const trimmed = text.trim();
  if (trimmed.length < 12) return null;

  // Priority 1: explicit em-dash, double-hyphen, or ellipsis pivot
  const dashPatterns = [" — ", " -- ", "... ", "… "];
  for (const sep of dashPatterns) {
    const idx = trimmed.lastIndexOf(sep);
    if (idx > 3 && idx + sep.length < trimmed.length - 3) {
      return [trimmed.slice(0, idx).trim(), trimmed.slice(idx + sep.length).trim()];
    }
  }

  // Priority 2: final sentence boundary (. ! ? ;)
  const sentenceRe = /([.?!;])\s+(?=\S)/g;
  let lastMatch: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = sentenceRe.exec(trimmed)) !== null) {
    if (m.index > 3 && m.index + m[0].length < trimmed.length - 3) {
      lastMatch = m;
    }
  }
  if (lastMatch) {
    const splitEnd = lastMatch.index + 1;
    return [trimmed.slice(0, splitEnd).trim(), trimmed.slice(splitEnd).trim()];
  }

  // Priority 3: final clause comma/colon with >= 2 words on each side
  const clauseIdx = Math.max(trimmed.lastIndexOf(", "), trimmed.lastIndexOf(": "));
  if (clauseIdx > 5 && clauseIdx + 2 < trimmed.length - 4) {
    const left = trimmed.slice(0, clauseIdx + 1).trim();
    const right = trimmed.slice(clauseIdx + 2).trim();
    if (left.split(/\s+/).length >= 2 && right.split(/\s+/).length >= 2) {
      return [left, right];
    }
  }

  return null;
}

async function normalizeResultIfWav(
  result: SynthesisResult,
  targetLufs: number = DEFAULT_SPEECH_LUFS,
): Promise<SynthesisResult> {
  if (result.format !== "wav") return result;

  if (result.audioBytesBase64) {
    const raw = Buffer.from(result.audioBytesBase64, "base64");
    const normalized = normalizeWavToLufs(raw, { targetLufs });
    if (normalized === raw) return result;
    return {
      ...result,
      audioBytesBase64: normalized.toString("base64"),
    };
  }

  if (result.audioPath) {
    const raw = await readFile(result.audioPath);
    const normalized = normalizeWavToLufs(raw, { targetLufs });
    if (normalized !== raw) {
      await writeFile(result.audioPath, normalized, { mode: 0o600 });
    }
  }

  return result;
}

async function synthesizeSegment(
  segmentText: string,
  baseRequest: SynthesisRequest,
  backend: Backend,
  artifactMode: ArtifactMode,
  outputDir: string | undefined,
  skipLufsNormalization: boolean = false,
): Promise<{
  result: SynthesisResult;
  voiceUsed: string;
}> {
  const targetLufs =
    !skipLufsNormalization && baseRequest.artifact.format === "wav"
      ? DEFAULT_SPEECH_LUFS
      : false;

  // 1. Inline `{emotion}...{/emotion}` markup
  if (hasEmotionTags(segmentText)) {
    const emotionResult = await runEmotionPlan({
      text: segmentText,
      synthesize: async (chunk: string, _chunkIdx: number, ctx: EmotionSynthesisContext) => {
        const chunkSpeed = clampSpeed(
          (baseRequest.resolved.speed ?? 1.0) * ctx.speed,
        );
        const req: SynthesisRequest = {
          ...baseRequest,
          text: chunk,
          resolved: {
            ...baseRequest.resolved,
            voice: { ...baseRequest.resolved.voice, id: ctx.voiceId },
            speed: chunkSpeed,
          },
          artifact: {
            ...baseRequest.artifact,
            mode: artifactMode,
            outputDir,
          },
        };
        const sr = await backend.synthesize(req);
        const norm = targetLufs !== false ? await normalizeResultIfWav(sr, targetLufs) : sr;
        return {
          audioPath: norm.audioPath,
          audioBytesBase64: norm.audioBytesBase64,
          durationMs: norm.durationMs,
          sampleRate: norm.sampleRate,
          format: norm.format,
        };
      },
      options: {
        artifactMode,
        outputDir,
        concat: true,
      },
    });

    const first = emotionResult.chunks[0];
    return {
      voiceUsed: "emotion-mapped",
      result: {
        audioPath: emotionResult.concatPath ?? first?.audioPath,
        audioBytesBase64: emotionResult.concatBase64 ?? first?.audioBytesBase64,
        durationMs: emotionResult.totalDurationMs,
        sampleRate: first?.sampleRate ?? 24000,
        format: first?.format ?? baseRequest.artifact.format,
      },
    };
  }

  // 2. Check if plain text has two-rate setup -> pre-punch beat -> punchline envelope
  let effectiveSsmlText: string | null = looksLikeSsml(segmentText) ? segmentText : null;
  if (
    !effectiveSsmlText &&
    baseRequest.prosody?.punchlineRateMultiplier !== undefined &&
    (baseRequest.prosody.prePunchBeatMs ?? 0) > 0
  ) {
    const split = splitSetupAndPunchline(segmentText);
    if (split) {
      const [setupPart, punchPart] = split;
      const baseRate = baseRequest.resolved.speed || 1.0;
      const relPct = Math.max(50, Math.min(200, Math.round((baseRequest.prosody.punchlineRateMultiplier / baseRate) * 100)));
      const beatMs = Math.min(2000, Math.max(50, Math.round(baseRequest.prosody.prePunchBeatMs!)));
      effectiveSsmlText =
        `<speak>${escapeXmlText(setupPart)}<break time="${beatMs}ms"/>` +
        `<prosody rate="${relPct}%">${escapeXmlText(punchPart)}</prosody></speak>`;
    }
  }

  // 3. SSML-lite plan execution (preserves <break> silence buffers + per-clause <prosody rate>)
  if (effectiveSsmlText) {
    const plan = parseSsmlLite(effectiveSsmlText);
    const planResult = await runPlan({
      plan,
      synthesize: async (chunk: string, _idx: number, ctx) => {
        const segSpeed = clampSpeed(baseRequest.resolved.speed * (ctx?.rateMultiplier ?? 1.0));
        const req: SynthesisRequest = {
          ...baseRequest,
          text: chunk,
          resolved: {
            ...baseRequest.resolved,
            speed: segSpeed,
          },
          artifact: {
            ...baseRequest.artifact,
            mode: artifactMode,
            outputDir,
          },
        };
        const sr = await backend.synthesize(req);
        return {
          audioPath: sr.audioPath,
          audioBytesBase64: sr.audioBytesBase64,
          durationMs: sr.durationMs,
          sampleRate: sr.sampleRate,
          format: sr.format,
        };
      },
      options: {
        artifactMode,
        outputDir,
        concat: true,
        preserveProsodyEvents: true,
        normalizeLufs: targetLufs,
      },
      chunkingOptions: {
        maxChunkChars: chunkLimitForSpeed(baseRequest.resolved.speed),
      },
    });

    const first = planResult.chunks[0];
    if (planResult.chunks.length === 1 && !planResult.concatPath && !planResult.concatBase64 && first) {
      // Single silence-only or single-chunk SSML in path mode: ensure file exists on disk if mode === "path"
      if (artifactMode === "path" && !first.audioPath && first.audioBytesBase64 && outputDir) {
        const written = await concatWavFiles([first], outputDir);
        return {
          voiceUsed: baseRequest.resolved.voice.id,
          result: {
            audioPath: written.path,
            durationMs: written.durationMs,
            sampleRate: first.sampleRate,
            format: first.format,
          },
        };
      }
    }

    return {
      voiceUsed: baseRequest.resolved.voice.id,
      result: {
        audioPath: planResult.concatPath ?? first?.audioPath,
        audioBytesBase64: planResult.concatBase64 ?? first?.audioBytesBase64,
        durationMs: planResult.totalDurationMs,
        sampleRate: first?.sampleRate ?? 24000,
        format: first?.format ?? baseRequest.artifact.format,
      },
    };
  }

  // 4. Direct single-utterance synthesis (or slow-rate multi-chunk safety split)
  const safeChunkMax = chunkLimitForSpeed(baseRequest.resolved.speed);
  if (segmentText.length > safeChunkMax && baseRequest.artifact.format === "wav") {
    const plan = parseSsmlLite(segmentText);
    const planResult = await runPlan({
      plan,
      synthesize: async (chunk: string) => {
        const sr = await backend.synthesize({
          ...baseRequest,
          text: chunk,
          artifact: { ...baseRequest.artifact, mode: artifactMode, outputDir },
        });
        return {
          audioPath: sr.audioPath,
          audioBytesBase64: sr.audioBytesBase64,
          durationMs: sr.durationMs,
          sampleRate: sr.sampleRate,
          format: sr.format,
        };
      },
      options: {
        artifactMode,
        outputDir,
        concat: true,
        normalizeLufs: targetLufs,
      },
      chunkingOptions: { maxChunkChars: safeChunkMax },
    });
    const first = planResult.chunks[0];
    return {
      voiceUsed: baseRequest.resolved.voice.id,
      result: {
        audioPath: planResult.concatPath ?? first?.audioPath,
        audioBytesBase64: planResult.concatBase64 ?? first?.audioBytesBase64,
        durationMs: planResult.totalDurationMs,
        sampleRate: first?.sampleRate ?? 24000,
        format: first?.format ?? baseRequest.artifact.format,
      },
    };
  }

  const singleReq: SynthesisRequest = {
    ...baseRequest,
    text: segmentText,
    artifact: {
      ...baseRequest.artifact,
      mode: artifactMode,
      outputDir,
    },
  };
  const rawResult = await backend.synthesize(singleReq);
  const normResult = targetLufs !== false
    ? await normalizeResultIfWav(rawResult, targetLufs)
    : rawResult;

  return {
    voiceUsed: normResult.voiceUsed ?? baseRequest.resolved.voice.id,
    result: normResult,
  };
}

export async function handleSpeak(
  args: SpeakArgs,
  backend: Backend,
  defaults?: SpeakDefaults,
): Promise<VoiceSpeakResponse | VoiceErrorResponse> {
  // Resolve artifact mode: per-call > server default > core default
  const artifactMode = (args.artifactMode as ArtifactMode)
    ?? defaults?.defaultArtifactMode
    ?? undefined;

  let validatedDirective: ComedicVoiceDirective | undefined;
  let validatedMusical: MusicalVoiceDirective | undefined;

  if (args.musicalDirective !== undefined) {
    try {
      validatedMusical = validateMusicalVoiceDirective(args.musicalDirective);
    } catch (e) {
      return fromError(e);
    }
  }

  if (args.directive !== undefined) {
    try {
      const rawSchema = (args.directive as Record<string, unknown> | null)?.schemaVersion;
      if (rawSchema === MUSICAL_VOICE_DIRECTIVE_SCHEMA && !validatedMusical) {
        validatedMusical = validateMusicalVoiceDirective(args.directive);
      } else {
        validatedDirective = validateComedicVoiceDirective(args.directive);
      }
    } catch (e) {
      return fromError(e);
    }
  }

  // Resolve output dir with sandboxing (for path mode or dry-stem musical export)
  let resolvedOutputDir: string | undefined;
  if (artifactMode !== "base64" || validatedMusical?.mix?.exportDryStem) {
    const root = defaults?.outputRoot ?? defaultOutputRoot();
    try {
      resolvedOutputDir = await resolveOutputDir(args.outputDir, root);
    } catch (e) {
      return fromError(e);
    }
  }

  const effectiveText =
    args.text !== undefined
      ? args.text
      : validatedMusical
        ? undefined
        : (validatedDirective?.ssmlLiteText || validatedDirective?.plainText || "");

  let baseRequest: SynthesisRequest;
  try {
    baseRequest = buildSynthesisRequest({
      text: effectiveText,
      voice: args.voice,
      speed: args.speed,
      mood: args.mood,
      prosody: args.prosody,
      directive: validatedDirective,
      musicalDirective: validatedMusical,
      sfx: args.sfx,
      format: (args.format as OutputFormat) ?? undefined,
      artifactMode,
      outputDir: resolvedOutputDir,
    });
  } catch (e) {
    return fromError(e);
  }

  if (!backend.ready) {
    return errorResponse("BACKEND_UNAVAILABLE", "Backend is not ready", baseRequest.traceId);
  }

  const enableSfx = args.sfx ?? validatedDirective?.sfx ?? false;

  try {
    // SFX-interleaved path: normalize every vocal stem to -18.0 LUFS BEFORE stitching [ding]/[pop]/[tada]
    if (enableSfx && hasSfxTags(baseRequest.text)) {
      const parsedSfx = parseSfxTags(baseRequest.text, true);
      if (parsedSfx.sfxCount > 0) {
        const interleavedChunks: ChunkArtifact[] = [];
        let voiceUsed = baseRequest.resolved.voice.id;

        for (const seg of parsedSfx.segments) {
          if (seg.type === "sfx") {
            const sfxWav = generateSfxWav(seg.tag);
            interleavedChunks.push({
              audioBytesBase64: sfxWav.toString("base64"),
              durationMs: getSfxDurationMs(seg.tag),
              sampleRate: 24000,
              format: "wav",
            });
          } else if (seg.value.trim()) {
            const segOut = await synthesizeSegment(
              seg.value,
              baseRequest,
              backend,
              "base64",
              undefined,
            );
            voiceUsed = segOut.voiceUsed;
            interleavedChunks.push({
              audioPath: segOut.result.audioPath,
              audioBytesBase64: segOut.result.audioBytesBase64,
              durationMs: segOut.result.durationMs,
              sampleRate: segOut.result.sampleRate,
              format: segOut.result.format,
            });
          }
        }

        if (baseRequest.artifact.mode === "base64") {
          const merged = await concatWavBase64(interleavedChunks);
          return {
            traceId: baseRequest.traceId,
            voiceUsed,
            presetUsed: baseRequest.resolved.presetName,
            speed: baseRequest.resolved.speed,
            artifactMode: "base64",
            audioBytesBase64: merged.base64,
            durationMs: merged.durationMs,
            sampleRate: 24000,
            format: "wav",
            ...(baseRequest.mood ? { moodUsed: baseRequest.mood } : {}),
          };
        }

        const mergedFile = await concatWavFiles(interleavedChunks, resolvedOutputDir!);
        return {
          traceId: baseRequest.traceId,
          voiceUsed,
          presetUsed: baseRequest.resolved.presetName,
          speed: baseRequest.resolved.speed,
          artifactMode: "path",
          audioPath: mergedFile.path,
          durationMs: mergedFile.durationMs,
          sampleRate: 24000,
          format: "wav",
          ...(baseRequest.mood ? { moodUsed: baseRequest.mood } : {}),
        };
      }
    }

    const isMusicalWav = Boolean(validatedMusical && baseRequest.artifact.format === "wav");

    const { result, voiceUsed } = await synthesizeSegment(
      baseRequest.text,
      baseRequest,
      backend,
      baseRequest.artifact.mode,
      resolvedOutputDir,
      isMusicalWav,
    );

    if (validatedMusical && isMusicalWav) {
      let rawWavBuf: Buffer | undefined;
      if (result.audioBytesBase64) {
        rawWavBuf = Buffer.from(result.audioBytesBase64, "base64");
      } else if (result.audioPath) {
        rawWavBuf = await readFile(result.audioPath);
      }

      if (rawWavBuf) {
        const conditioned = await conditionMusicalStem({
          rawWav: rawWavBuf,
          directive: validatedMusical,
          voiceUsed: baseRequest.resolved.voice.id,
          language: baseRequest.resolved.voice.language,
          gender: baseRequest.resolved.voice.gender,
          outputDir: resolvedOutputDir,
        });

        if (baseRequest.artifact.mode === "path" && result.audioPath) {
          await writeFile(result.audioPath, conditioned.ribbonDryWav, { mode: 0o600 });
        }

        return {
          traceId: baseRequest.traceId,
          voiceUsed,
          presetUsed: baseRequest.resolved.presetName,
          archetypeUsed: validatedMusical.archetype,
          speed: baseRequest.resolved.speed,
          artifactMode: baseRequest.artifact.mode,
          ...(baseRequest.artifact.mode === "path"
            ? { audioPath: result.audioPath }
            : { audioBytesBase64: conditioned.ribbonDryWav.toString("base64") }),
          durationMs: Math.max(1, Math.round(conditioned.receipt.wavDurationMs)),
          sampleRate: MUSICAL_SESSION_SAMPLE_RATE,
          format: result.format,
          loudnessLufs: conditioned.receipt.loudness.ribbonLufs,
          musicalReceipt: conditioned.receipt,
          ...(baseRequest.mood ? { moodUsed: baseRequest.mood } : {}),
        };
      }
    }

    return {
      traceId: baseRequest.traceId,
      voiceUsed,
      presetUsed: baseRequest.resolved.presetName,
      ...(validatedMusical ? { archetypeUsed: validatedMusical.archetype } : {}),
      speed: baseRequest.resolved.speed,
      artifactMode: baseRequest.artifact.mode,
      audioPath: result.audioPath,
      audioBytesBase64: result.audioBytesBase64,
      durationMs: result.durationMs,
      sampleRate: result.sampleRate,
      format: result.format,
      ...(baseRequest.mood ? { moodUsed: baseRequest.mood } : {}),
    };
  } catch (e) {
    return fromError(e, baseRequest.traceId);
  }
}
