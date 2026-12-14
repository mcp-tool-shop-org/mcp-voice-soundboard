/** Input validation — voice and preset resolution. */

import { APPROVED_VOICE_IDS, DEFAULT_VOICE, getVoice, type VoiceInfo } from "./voices.js";
import { getPreset, PRESET_NAMES } from "./presets.js";
import { SoundboardError } from "./errors.js";
import {
  HUMOR_MOODS,
  JAZZ_ARCHETYPE_PROFILES,
  JAZZ_VOCAL_ARCHETYPES,
  MOOD_ACOUSTIC_PROFILES,
  isHumorMood,
  isJazzVocalArchetype,
  resolvePiperToKokoro,
  type HumorMood,
  type JazzVocalArchetype,
} from "./prosody/index.js";

export class VoiceValidationError extends SoundboardError {
  readonly context?: Record<string, unknown>;

  constructor(
    message: string,
    code: string,
    context?: Record<string, unknown>,
  ) {
    super(code, message, "Check available voices with voice_status");
    this.name = "VoiceValidationError";
    this.context = context;
  }
}

/**
 * Assert that a voice ID is in the approved roster.
 * Throws VoiceValidationError with the roster if not.
 */
export function assertApprovedVoice(voiceId: string): VoiceInfo {
  const voice = getVoice(voiceId);
  if (!voice) {
    throw new VoiceValidationError(
      `Voice "${voiceId}" is not in the approved roster`,
      "VOICE_NOT_APPROVED",
      { requested: voiceId, approved: [...APPROVED_VOICE_IDS] },
    );
  }
  return voice;
}

export interface ResolvedVoice {
  readonly voice: VoiceInfo;
  readonly speed: number;
  readonly source: "voice" | "preset" | "default" | "mood" | "piper-alias" | "archetype";
  readonly presetName?: string;
  readonly moodName?: HumorMood;
  readonly archetypeName?: JazzVocalArchetype;
  readonly piperVoice?: string;
}

/**
 * Resolve a voice, preset, humor mood, or Piper ONNX voice alias to a concrete Kokoro voice + speed.
 *
 * Resolution order:
 * 1. If input matches a preset name → use preset's voice + speed
 * 2. If input matches an approved Kokoro voice ID → use that voice, speed = 1.0
 * 3. If input matches a HumorMood → use MOOD_ACOUSTIC_PROFILES[mood].kokoroVoice + baseSpeed
 * 4. If input matches a Piper ONNX voice ID (e.g. en_GB-alan-medium) → map to acoustic Kokoro counterpart
 * 5. If input is undefined/empty → use DEFAULT_VOICE, speed = 1.0
 * 6. Otherwise → throw VoiceValidationError
 */
export function resolveVoiceOrPreset(
  input: string | undefined,
  speedOverride?: number,
): ResolvedVoice {
  if (!input || input.trim() === "") {
    const voice = getVoice(DEFAULT_VOICE)!;
    return { voice, speed: speedOverride ?? 1.0, source: "default" };
  }

  const rawTrimmed = input.trim();
  const trimmed = rawTrimmed.toLowerCase();

  // 1. Preset first
  const preset = getPreset(trimmed);
  if (preset) {
    const voice = getVoice(preset.voice)!;
    return {
      voice,
      speed: speedOverride ?? preset.speed,
      source: "preset",
      presetName: preset.name,
    };
  }

  // 2. Direct approved Kokoro voice ID (plus legacy jf_nezuko -> v1.0 jf_nezumi compatibility alias)
  const canonicalId = trimmed === "jf_nezuko" ? "jf_nezumi" : trimmed;
  const voice = getVoice(canonicalId);
  if (voice) {
    return { voice, speed: speedOverride ?? 1.0, source: "voice" };
  }

  // 3. Humor mood shorthand
  if (isHumorMood(trimmed)) {
    const profile = MOOD_ACOUSTIC_PROFILES[trimmed];
    const moodVoice = getVoice(profile.kokoroVoice) ?? getVoice(DEFAULT_VOICE)!;
    return {
      voice: moodVoice,
      speed: speedOverride ?? profile.baseSpeed,
      source: "mood",
      moodName: trimmed,
    };
  }

  // 3b. Jazz vocal archetype shorthand
  if (isJazzVocalArchetype(trimmed)) {
    const archProfile = JAZZ_ARCHETYPE_PROFILES[trimmed];
    const archVoice = getVoice(archProfile.kokoroMalePrimary) ?? getVoice(DEFAULT_VOICE)!;
    return {
      voice: archVoice,
      speed: speedOverride ?? archProfile.baseSpeed,
      source: "archetype",
      archetypeName: trimmed,
    };
  }

  // 4. Piper ONNX voice alias (en_US-*, en_GB-*, etc.)
  const piperKokoro = resolvePiperToKokoro(rawTrimmed);
  if (piperKokoro) {
    const aliasVoice = getVoice(piperKokoro);
    if (aliasVoice) {
      return {
        voice: aliasVoice,
        speed: speedOverride ?? 1.0,
        source: "piper-alias",
        piperVoice: rawTrimmed,
      };
    }
  }

  throw new VoiceValidationError(
    `"${input}" is not a recognized voice or preset`,
    "VOICE_OR_PRESET_NOT_FOUND",
    {
      requested: input,
      approved: [...APPROVED_VOICE_IDS],
      presets: [...PRESET_NAMES],
      moods: [...HUMOR_MOODS],
      archetypes: [...JAZZ_VOCAL_ARCHETYPES],
    },
  );
}
