/**
 * Dialogue script parser.
 *
 * Script syntax:
 *   Speaker: text to speak
 *   [pause 350ms]
 *   # comment
 *   (blank lines are ignored)
 *
 * Casting:
 *   - Explicit cast map: { "Alice": "bf_alice", "Bob": "bm_george" }
 *   - Cast values can be voice IDs or preset names
 *   - Uncast speakers get auto-assigned from the approved roster
 *   - Auto-casting alternates between male and female voices
 */

import { VOICES, APPROVED_VOICE_IDS, type VoiceInfo } from "../voices.js";
import { getPreset } from "../presets.js";
import { SHIP_LIMITS } from "../limits.js";
import { SoundboardError } from "../errors.js";
import {
  ARCHETYPE_TO_KOKORO_VOICE,
  MOOD_TO_KOKORO_VOICE,
  isHumorMood,
  isJazzVocalArchetype,
  resolvePiperToKokoro,
  type HumorMood,
  type JazzVocalArchetype,
} from "../prosody/index.js";
import type {
  CueSheet,
  DialogueCue,
  DialogueLine,
  DialoguePause,
  DialogueWarning,
  CastEntry,
  CastMap,
} from "./types.js";

// ── Public API ──

export class DialogueParseError extends SoundboardError {
  constructor(message: string, code: string = "DIALOGUE_PARSE_FAILED") {
    super(code, message, "Check dialogue script syntax: 'Speaker: text' per line");
    this.name = "DialogueParseError";
  }
}

export interface ParseDialogueOptions {
  /** Explicit speaker → voice/preset/mood assignments. */
  cast?: CastMap;
  /** Default humor mood applied to speakers without an explicit mood. */
  defaultMood?: HumorMood;
  /** Maximum number of unique speakers (default 10). */
  maxSpeakers?: number;
  /** Maximum number of cues (default 100). */
  maxCues?: number;
}

const DEFAULT_MAX_SPEAKERS = 10;
const DEFAULT_MAX_CUES = 100;

/**
 * Parse a dialogue script into a CueSheet.
 */
export function parseDialogue(script: string, options?: ParseDialogueOptions): CueSheet {
  const cast = options?.cast ?? {};
  const maxSpeakers = options?.maxSpeakers ?? DEFAULT_MAX_SPEAKERS;
  const maxCues = options?.maxCues ?? DEFAULT_MAX_CUES;

  const warnings: DialogueWarning[] = [];
  const cues: DialogueCue[] = [];
  const speakerSet = new Set<string>();
  let totalPauseMs = 0;
  let pauseCapWarned = false;

  const lines = script.split("\n");

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    // Skip empty lines and comments
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    // Pause directive: [pause 350ms]
    const pauseMatch = trimmed.match(/^\[pause\s+(\d+)\s*(ms)?\]$/i);
    if (pauseMatch) {
      const requested = Math.min(parseInt(pauseMatch[1], 10), 5000);
      const remaining = Math.max(0, SHIP_LIMITS.maxTotalBreakMs - totalPauseMs);
      const ms = Math.min(requested, remaining);
      if (requested > remaining && !pauseCapWarned) {
        pauseCapWarned = true;
        warnings.push({
          code: "DIALOGUE_TOTAL_PAUSE_CAPPED",
          message: `Cumulative [pause] duration capped at ${SHIP_LIMITS.maxTotalBreakMs}ms`,
        });
      }
      totalPauseMs += ms;
      cues.push({ type: "pause", durationMs: ms });

      if (cues.length > maxCues) {
        throw new DialogueParseError(`Too many cues (max ${maxCues})`);
      }
      continue;
    }

    // Speaker line: Speaker: text
    // Split on the first colon by hand: /^([^:]+):\s+(.+)$/ is quadratic when a
    // long whitespace run is followed by a line terminator inside the line.
    const lineMatch = matchSpeakerLine(trimmed);
    if (lineMatch) {
      const speaker = lineMatch[0].trim();
      const text = lineMatch[1].trim();

      if (!text) {
        warnings.push({
          code: "DIALOGUE_EMPTY_LINE",
          message: `Empty text for speaker "${speaker}", skipped`,
        });
        continue;
      }

      speakerSet.add(speaker);
      if (speakerSet.size > maxSpeakers) {
        throw new DialogueParseError(`Too many speakers (max ${maxSpeakers})`);
      }

      // Voice will be resolved after parsing all lines
      cues.push({ type: "line", speaker, text, voiceId: "" });

      if (cues.length > maxCues) {
        throw new DialogueParseError(`Too many cues (max ${maxCues})`);
      }
      continue;
    }

    // Unrecognized line
    warnings.push({
      code: "DIALOGUE_UNRECOGNIZED_LINE",
      message: `Unrecognized line format: "${trimmed.slice(0, 50)}"`,
    });
  }

  if (cues.length === 0) {
    throw new DialogueParseError("No valid dialogue lines found in script");
  }

  // Resolve casting
  const speakers = [...speakerSet];
  const { resolvedCast, speakerMoods, speakerArchetypes } = resolveCast(
    speakers,
    cast,
    options?.defaultMood,
    warnings,
  );

  // Apply voice IDs, moods, and archetypes to line cues
  const resolvedCues = cues.map((cue): DialogueCue => {
    if (cue.type === "line") {
      const voiceId = resolvedCast.get(cue.speaker) ?? "";
      const mood = speakerMoods.get(cue.speaker);
      const archetype = speakerArchetypes.get(cue.speaker);
      return {
        ...cue,
        voiceId,
        ...(mood ? { mood } : {}),
        ...(archetype ? { archetype } : {}),
      };
    }
    return cue;
  });

  return {
    cues: resolvedCues,
    cast: resolvedCast,
    speakerMoods,
    speakers,
    warnings,
  };
}

/** "Speaker: text" → [speaker, text], or null. Whitespace must follow the colon; text may not span lines. */
function matchSpeakerLine(line: string): [string, string] | null {
  const colon = line.indexOf(":");
  if (colon < 1 || !/^\s/.test(line.charAt(colon + 1))) return null;
  const text = line.slice(colon + 1).trimStart();
  if (!text || /[\n\r\u2028\u2029]/.test(text)) return null;
  return [line.slice(0, colon), text];
}

// ── Casting ──

/** Auto-cast voice pool — alternating gender for contrast. */
const AUTO_CAST_POOL: readonly string[] = [
  "bm_george",    // male british
  "af_jessica",   // female american
  "am_eric",      // male american
  "bf_emma",      // female british
  "am_fenrir",    // male american
  "af_aoede",     // female american
  "bm_lewis",     // male british
  "bf_alice",     // female british
  "am_liam",      // male american
  "af_sky",       // female american
  "am_onyx",      // male american
  "bf_isabella",  // female british
];

function resolveCast(
  speakers: string[],
  explicitCast: CastMap,
  defaultMood: HumorMood | undefined,
  warnings: DialogueWarning[],
): {
  resolvedCast: Map<string, string>;
  speakerMoods: Map<string, HumorMood>;
  speakerArchetypes: Map<string, JazzVocalArchetype>;
} {
  const result = new Map<string, string>();
  const speakerMoods = new Map<string, HumorMood>();
  const speakerArchetypes = new Map<string, JazzVocalArchetype>();
  const usedVoices = new Set<string>();
  let autoIdx = 0;

  for (const speaker of speakers) {
    const explicit: CastEntry | undefined = explicitCast[speaker];
    const castVoice = typeof explicit === "string" ? explicit : explicit?.voice;
    const castMood = typeof explicit === "object" && explicit !== null
      ? explicit.mood
      : (typeof explicit === "string" && isHumorMood(explicit.trim().toLowerCase())
          ? (explicit.trim().toLowerCase() as HumorMood)
          : undefined);
    const castArchetype = typeof explicit === "object" && explicit !== null
      ? explicit.archetype
      : (typeof explicit === "string" && isJazzVocalArchetype(explicit.trim().toLowerCase())
          ? (explicit.trim().toLowerCase() as JazzVocalArchetype)
          : undefined);

    const effectiveMood = castMood ?? defaultMood;
    if (effectiveMood) {
      speakerMoods.set(speaker, effectiveMood);
    }
    if (castArchetype) {
      speakerArchetypes.set(speaker, castArchetype);
    }

    if (castVoice) {
      const voiceId = resolveToVoiceId(castVoice);
      if (voiceId) {
        result.set(speaker, voiceId);
        usedVoices.add(voiceId);
      } else {
        warnings.push({
          code: "DIALOGUE_CAST_INVALID",
          message: `Cast "${castVoice}" for speaker "${speaker}" is not a valid voice or preset, auto-casting instead`,
        });
        const auto = pickAutoVoice(usedVoices, autoIdx);
        result.set(speaker, auto.voiceId);
        usedVoices.add(auto.voiceId);
        autoIdx = auto.nextIdx;
      }
    } else if (castArchetype) {
      const archVoice = ARCHETYPE_TO_KOKORO_VOICE[castArchetype];
      result.set(speaker, archVoice);
      usedVoices.add(archVoice);
    } else if (castMood) {
      const moodVoice = MOOD_TO_KOKORO_VOICE[castMood];
      result.set(speaker, moodVoice);
      usedVoices.add(moodVoice);
    } else {
      const auto = pickAutoVoice(usedVoices, autoIdx);
      result.set(speaker, auto.voiceId);
      usedVoices.add(auto.voiceId);
      autoIdx = auto.nextIdx;
    }
  }

  return { resolvedCast: result, speakerMoods, speakerArchetypes };
}

function resolveToVoiceId(input: string): string | null {
  const lower = input.trim().toLowerCase();

  // Direct voice ID
  if (APPROVED_VOICE_IDS.has(lower)) {
    return lower;
  }

  // Preset name → voice ID
  const preset = getPreset(lower);
  if (preset) {
    return preset.voice;
  }

  // Humor mood → voice ID
  if (isHumorMood(lower)) {
    return MOOD_TO_KOKORO_VOICE[lower];
  }

  // Jazz vocal archetype → voice ID
  if (isJazzVocalArchetype(lower)) {
    return ARCHETYPE_TO_KOKORO_VOICE[lower];
  }

  // Piper ONNX voice alias → Kokoro counterpart
  const piperAlias = resolvePiperToKokoro(input);
  if (piperAlias) {
    return piperAlias;
  }

  return null;
}

function pickAutoVoice(
  used: Set<string>,
  startIdx: number,
): { voiceId: string; nextIdx: number } {
  // Find next unused voice in pool
  for (let i = 0; i < AUTO_CAST_POOL.length; i++) {
    const idx = (startIdx + i) % AUTO_CAST_POOL.length;
    const voiceId = AUTO_CAST_POOL[idx];
    if (!used.has(voiceId)) {
      return { voiceId, nextIdx: idx + 1 };
    }
  }

  // All used — wrap around from pool start
  return { voiceId: AUTO_CAST_POOL[startIdx % AUTO_CAST_POOL.length], nextIdx: startIdx + 1 };
}
