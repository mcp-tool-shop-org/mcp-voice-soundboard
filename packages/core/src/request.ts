/** Synthesis request builder — transforms validated inputs into a backend call descriptor. */

import { randomUUID } from "node:crypto";
import { resolveVoiceOrPreset, type ResolvedVoice } from "./validate.js";
import { validateText, validateSpeed } from "./limits.js";
import { buildArtifactConfig, type ArtifactConfig, type OutputFormat } from "./artifact.js";
import { SoundboardError } from "./errors.js";
import type { ArtifactMode, VoiceErrorResponse, VoiceErrorCode } from "./schemas.js";
import {
  MUSICAL_VOICE_DIRECTIVE_SCHEMA,
  adaptProsodyForLanguage,
  buildMoodProsodyEnvelope,
  compileMusicalVoiceDirective,
  validateMusicalVoiceDirective,
  type ComedicVoiceDirective,
  type HumorMood,
  type JazzVocalArchetype,
  type MusicalVoiceDirective,
  type ProsodyEnvelope,
  type VoiceProsodyDirective,
} from "./prosody/index.js";

export interface SynthesisRequest {
  readonly traceId: string;
  readonly text: string;
  readonly resolved: ResolvedVoice;
  readonly artifact: ArtifactConfig;
  readonly mood?: HumorMood;
  readonly archetype?: JazzVocalArchetype;
  readonly prosody?: ProsodyEnvelope;
  readonly musicalDirective?: MusicalVoiceDirective;
}

export interface SpeakInput {
  text?: string;
  voice?: string;
  speed?: number;
  mood?: HumorMood;
  prosody?: ProsodyEnvelope;
  directive?: VoiceProsodyDirective;
  musicalDirective?: MusicalVoiceDirective;
  sfx?: boolean;
  artifactMode?: ArtifactMode;
  outputDir?: string;
  format?: OutputFormat;
}

/**
 * Build a validated SynthesisRequest from raw speak input.
 * Throws on invalid input with stable error codes.
 */
export function buildSynthesisRequest(input: SpeakInput): SynthesisRequest {
  const traceId = randomUUID();
  const artifact = buildArtifactConfig({
    mode: input.artifactMode,
    outputDir: input.outputDir,
    format: input.format,
  });

  const incomingMusical =
    input.musicalDirective ??
    (input.directive?.schemaVersion === MUSICAL_VOICE_DIRECTIVE_SCHEMA
      ? input.directive
      : undefined);

  if (incomingMusical !== undefined) {
    const validMusical = validateMusicalVoiceDirective(incomingMusical);
    const speedChecked = input.speed !== undefined ? validateSpeed(input.speed) : undefined;
    const prelimVoice = input.voice ? resolveVoiceOrPreset(input.voice, speedChecked) : undefined;
    const compiled = compileMusicalVoiceDirective(validMusical, {
      voiceId: prelimVoice?.voice.id,
      gender: prelimVoice?.voice.gender,
      language: prelimVoice?.voice.language,
      speedOverride: speedChecked,
    });

    const text =
      input.text !== undefined && input.text.trim() !== ""
        ? validateText(input.text)
        : validateText(compiled.ssmlLiteText);

    const resolved = prelimVoice
      ? {
          ...prelimVoice,
          speed: speedChecked ?? compiled.backends.kokoro.speed,
        }
      : resolveVoiceOrPreset(
          compiled.backends.kokoro.primaryVoice,
          speedChecked ?? compiled.backends.kokoro.speed,
        );

    const adaptedProsody = adaptProsodyForLanguage(
      input.prosody ?? compiled.prosody,
      resolved.voice.language,
    );

    return {
      traceId,
      text,
      resolved,
      artifact,
      archetype: validMusical.archetype,
      prosody: adaptedProsody,
      musicalDirective: validMusical,
    };
  }

  const comedicDirective =
    input.directive && input.directive.schemaVersion !== MUSICAL_VOICE_DIRECTIVE_SCHEMA
      ? (input.directive as ComedicVoiceDirective)
      : undefined;

  const rawTextSource =
    input.text !== undefined
      ? input.text
      : (comedicDirective?.ssmlLiteText ?? comedicDirective?.plainText ?? "");
  const text = validateText(rawTextSource);
  const effectiveMood = input.mood ?? comedicDirective?.mood;
  const rawProsody =
    input.prosody ??
    comedicDirective?.prosody ??
    (effectiveMood ? buildMoodProsodyEnvelope(effectiveMood, input.speed) : undefined);

  // Explicit speed > prosody.rateMultiplier > preset/mood default
  const rawSpeed = input.speed ?? rawProsody?.rateMultiplier;
  const speedOverride = rawSpeed !== undefined ? validateSpeed(rawSpeed) : undefined;
  const voiceOrMood = input.voice ?? rawProsody?.engineHints?.kokoro?.voice ?? effectiveMood;
  const resolved = resolveVoiceOrPreset(voiceOrMood, speedOverride);
  const adaptedProsody = rawProsody
    ? adaptProsodyForLanguage(rawProsody, resolved.voice.language)
    : undefined;

  return {
    traceId,
    text,
    resolved,
    artifact,
    ...(effectiveMood ? { mood: effectiveMood } : {}),
    ...(adaptedProsody ? { prosody: adaptedProsody } : {}),
  };
}

/** Create a stable error response. */
export function errorResponse(
  code: VoiceErrorCode,
  message: string,
  traceId?: string,
  context?: Record<string, unknown>,
): VoiceErrorResponse {
  return {
    error: true,
    code,
    message,
    hint: "Check voice_status for engine health",
    retryable: false,
    traceId: traceId ?? randomUUID(),
    ...(context ? { context } : {}),
  };
}

/**
 * Convert a caught error into a VoiceErrorResponse.
 * Extracts hint + retryable from SoundboardError subclasses.
 */
export function fromError(
  err: unknown,
  traceId?: string,
): VoiceErrorResponse {
  if (err instanceof SoundboardError) {
    return {
      error: true,
      code: err.code,
      message: err.message,
      hint: err.hint,
      retryable: err.retryable,
      traceId: traceId ?? randomUUID(),
      ...("context" in err && err.context ? { context: err.context as Record<string, unknown> } : {}),
    };
  }
  return errorResponse(
    "INTERNAL_ERROR",
    err instanceof Error ? err.message : String(err),
    traceId,
  );
}
