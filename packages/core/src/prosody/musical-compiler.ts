/**
 * Pillar 3 — Four Jazz-Club Vocal Archetypes, Cross-Engine Paralinguistic Lowering,
 * Chatterbox-Turbo 9-Token Guard, Linear-Time Markup Sanitization, and 10,000 ms Break Cap.
 *
 * Pure TypeScript, zero external dependencies.
 */

import { LIMITS, SHIP_LIMITS, LimitError } from "../limits.js";
import {
  PIPER_SCALE_LIMITS,
  chunkLimitForSpeed,
  clampPiperScales,
  escapeVoiceMarkup,
  kokoroSpeedFromLengthScale,
  lengthScaleFromKokoroSpeed,
  validateComedicVoiceDirective,
} from "./compiler.js";
import type { PiperEngineHint, ProsodyEnvelope } from "./types.js";
import {
  CHATTERBOX_TURBO_VERIFIED_TOKENS,
  DEFAULT_MUSICAL_SESSION_SEED,
  MUSICAL_VOICE_DIRECTIVE_SCHEMA,
  isChatterboxTurboVerifiedToken,
  isJazzMode,
  isJazzVocalArchetype,
  isParalinguisticIntent,
  mulberry32,
  type ChatterboxTurboVerifiedToken,
  type HarmonicContext,
  type HarmonicTargetPreference,
  type JazzArchetypeAcousticProfile,
  type JazzVocalArchetype,
  type KokoroVoiceBlendTerm,
  type MusicalVoiceDirective,
  type ParalinguisticCue,
  type PocketGridContext,
  type RibbonMixConfig,
  type VoiceProsodyDirective,
} from "./musical-types.js";
import {
  JAPANESE_MORAIC_MAX_PREROLL_MS,
  computeSwungPocketTiming,
  isJapaneseMoraicVoice,
  type SwungPocketTiming,
} from "./musical-pocket.js";
import { isMandarinTonalVoice } from "./musical-pitch.js";

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/**
 * Coordinated timing, harmonic, timbral, and spatial parameter matrix across all 4 jazz-club archetypes.
 * Satisfies reciprocal speed invariant: `baseSpeed === kokoroSpeedFromLengthScale(piper.lengthScale)`.
 */
export const JAZZ_ARCHETYPE_PROFILES: Readonly<
  Record<JazzVocalArchetype, JazzArchetypeAcousticProfile>
> = Object.freeze({
  midnight_aside: {
    archetype: "midnight_aside",
    kokoroMalePrimary: "bm_george",
    kokoroFemalePrimary: "af_nicole",
    kokoroMaleBlend: [
      { voice: "bm_george", weight: 0.70 },
      { voice: "am_onyx", weight: 0.30 },
    ],
    kokoroFemaleBlend: [
      { voice: "af_nicole", weight: 0.65 },
      { voice: "af_heart", weight: 0.35 },
    ],
    baseSpeed: kokoroSpeedFromLengthScale(1.16), // 0.862
    piper: {
      voice: "en_GB-alan-medium",
      lengthScale: 1.16,
      noiseScale: 0.52,
      noiseW: 0.65,
      sentenceSilenceSec: 0.35,
    },
    piperAltVoice: "en_US-norman-medium",
    chatterbox: {
      exaggeration: 0.38,
      cfgWeight: 0.35,
      refPromptHint: "10s close-mic velvet/whisper ref clip",
    },
    kArch: 1.48,
    minVoidGapMs: 950,
    preferredSubdivisions4_4: [2, 4, 0, 3],
    preferredSubdivisions3_4: [2, 4, 0, 3],
    defaultEta: 0.40,
    maxShiftSemitones: 2.0,
    strictRootFifthLock: false,
    preferredTargets: ["third", "seventh", "root"],
    stagePositionMeters: [0.0, 1.1],
    preDelayMs: 16.1,
    pianoCompDuckDb: -1.5,
    mixDefaults: {
      enabled: true,
      virtualMicDistanceCm: 18,
      hpfHz: 110,
      rolloffCornerHz: 6500,
      targetLufs: -20.5,
      truePeakCeilingDbtp: -1.0,
      panAngleDeg: -5,
      exportDryStem: false,
      roomSendDb: -16.5,
      stageDepthMeters: 1.1,
    },
  },
  bandstand_affirm: {
    archetype: "bandstand_affirm",
    kokoroMalePrimary: "am_fenrir",
    kokoroFemalePrimary: "af_bella",
    kokoroMaleBlend: [{ voice: "am_fenrir", weight: 1.0 }],
    kokoroFemaleBlend: [{ voice: "af_bella", weight: 1.0 }],
    baseSpeed: kokoroSpeedFromLengthScale(0.94), // 1.064
    piper: {
      voice: "en_US-ryan-high",
      lengthScale: 0.94,
      noiseScale: 0.68,
      noiseW: 0.75,
      sentenceSilenceSec: 0.12,
    },
    chatterbox: {
      exaggeration: 0.68,
      cfgWeight: 0.45,
      refPromptHint: "10s energetic chest-voice ref clip",
    },
    kArch: 0.42,
    minVoidGapMs: 450,
    preferredSubdivisions4_4: [6, 7, 3],
    preferredSubdivisions3_4: [4, 5, 3],
    defaultEta: 0.25,
    maxShiftSemitones: 1.5,
    strictRootFifthLock: false,
    preferredTargets: ["root", "fifth"],
    stagePositionMeters: [0.4, 2.9],
    preDelayMs: 12.6,
    pianoCompDuckDb: 0.0,
    mixDefaults: {
      enabled: true,
      virtualMicDistanceCm: 35,
      hpfHz: 110,
      rolloffCornerHz: 6500,
      targetLufs: -19.0,
      truePeakCeilingDbtp: -1.0,
      panAngleDeg: 12,
      exportDryStem: false,
      roomSendDb: -11.5,
      stageDepthMeters: 2.9,
    },
  },
  bandstand_breath: {
    archetype: "bandstand_breath",
    kokoroMalePrimary: "am_onyx",
    kokoroFemalePrimary: "af_sky",
    kokoroMaleBlend: [{ voice: "am_onyx", weight: 1.0 }],
    kokoroFemaleBlend: [{ voice: "af_sky", weight: 1.0 }],
    baseSpeed: kokoroSpeedFromLengthScale(1.08), // 0.926
    piper: {
      voice: "en_US-lessac-high",
      lengthScale: 1.08,
      noiseScale: 0.45,
      noiseW: 0.55,
      sentenceSilenceSec: 0.20,
    },
    chatterbox: {
      exaggeration: 0.45,
      cfgWeight: 0.35,
      refPromptHint: "10s soft breathy hum ref clip",
    },
    kArch: 1.16,
    minVoidGapMs: 450,
    preferredSubdivisions4_4: [2, 4, 5],
    preferredSubdivisions3_4: [2, 4, 3],
    defaultEta: 0.85,
    maxShiftSemitones: 3.5,
    strictRootFifthLock: true,
    preferredTargets: ["root", "fifth"],
    stagePositionMeters: [-1.8, 2.5],
    preDelayMs: 9.1,
    pianoCompDuckDb: 0.0,
    mixDefaults: {
      enabled: true,
      virtualMicDistanceCm: 42,
      hpfHz: 110,
      rolloffCornerHz: 6500,
      targetLufs: -26.0,
      truePeakCeilingDbtp: -2.0,
      panAngleDeg: -25,
      exportDryStem: false,
      roomSendDb: -13.0,
      stageDepthMeters: 2.5,
    },
  },
  beat_poet: {
    archetype: "beat_poet",
    kokoroMalePrimary: "am_michael",
    kokoroFemalePrimary: "bf_emma",
    kokoroMaleBlend: [
      { voice: "am_michael", weight: 0.60 },
      { voice: "bm_george", weight: 0.40 },
    ],
    kokoroFemaleBlend: [{ voice: "bf_emma", weight: 1.0 }],
    baseSpeed: kokoroSpeedFromLengthScale(1.10), // 0.909
    piper: {
      voice: "en_GB-cori-high",
      lengthScale: 1.10,
      noiseScale: 0.58,
      noiseW: 0.82,
      sentenceSilenceSec: 0.45,
    },
    piperAltVoice: "en_US-norman-medium",
    chatterbox: {
      exaggeration: 0.65,
      cfgWeight: 0.32,
      refPromptHint: "10s warm broadcast baritone/alto ref",
    },
    kArch: 0.95,
    minVoidGapMs: 1500,
    preferredSubdivisions4_4: [7, 3, 0, 4],
    preferredSubdivisions3_4: [5, 3, 0, 2],
    defaultEta: 0.35,
    maxShiftSemitones: 2.5,
    strictRootFifthLock: false,
    preferredTargets: ["third", "seventh", "ninth"],
    stagePositionMeters: [0.0, 1.1],
    preDelayMs: 16.1,
    pianoCompDuckDb: -2.0,
    mixDefaults: {
      enabled: true,
      virtualMicDistanceCm: 22,
      hpfHz: 110,
      rolloffCornerHz: 6500,
      targetLufs: -17.5,
      truePeakCeilingDbtp: -1.0,
      panAngleDeg: 0,
      exportDryStem: false,
      roomSendDb: -14.5,
      stageDepthMeters: 1.1,
    },
  },
});

/** Default primary Kokoro voice ID registry per jazz vocal archetype. */
export const ARCHETYPE_TO_KOKORO_VOICE: Readonly<Record<JazzVocalArchetype, string>> = Object.freeze({
  midnight_aside: JAZZ_ARCHETYPE_PROFILES.midnight_aside.kokoroMalePrimary,
  bandstand_affirm: JAZZ_ARCHETYPE_PROFILES.bandstand_affirm.kokoroMalePrimary,
  bandstand_breath: JAZZ_ARCHETYPE_PROFILES.bandstand_breath.kokoroMalePrimary,
  beat_poet: JAZZ_ARCHETYPE_PROFILES.beat_poet.kokoroMalePrimary,
});

const ALLOWED_TARGET_PREFS: ReadonlySet<string> = new Set([
  "root",
  "fifth",
  "third",
  "seventh",
  "ninth",
]);

/** Resolve full RibbonMixConfig by merging caller overrides onto the archetype's mix defaults. */
export function resolveRibbonMixConfig(
  archetype: JazzVocalArchetype,
  overrides?: Partial<RibbonMixConfig>,
): RibbonMixConfig {
  const base = JAZZ_ARCHETYPE_PROFILES[archetype].mixDefaults;
  if (!overrides) return { ...base };
  return {
    enabled: overrides.enabled ?? base.enabled,
    virtualMicDistanceCm: clamp(overrides.virtualMicDistanceCm ?? base.virtualMicDistanceCm, 12, 60),
    hpfHz: clamp(overrides.hpfHz ?? base.hpfHz, 20, 400),
    rolloffCornerHz: clamp(overrides.rolloffCornerHz ?? base.rolloffCornerHz, 2500, 16000),
    targetLufs: clamp(overrides.targetLufs ?? base.targetLufs, -36.0, -10.0),
    truePeakCeilingDbtp: clamp(overrides.truePeakCeilingDbtp ?? base.truePeakCeilingDbtp, -6.0, -0.1),
    panAngleDeg: clamp(overrides.panAngleDeg ?? base.panAngleDeg, -45, 45),
    exportDryStem: overrides.exportDryStem ?? base.exportDryStem,
    roomSendDb: clamp(overrides.roomSendDb ?? base.roomSendDb, -60.0, 0.0),
    stageDepthMeters: clamp(overrides.stageDepthMeters ?? base.stageDepthMeters, 0.2, 8.0),
  };
}

/** Validate an incoming MusicalVoiceDirective v1 object against SHIP_LIMITS and musical bounds. */
export function validateMusicalVoiceDirective(raw: unknown): MusicalVoiceDirective {
  const d = raw as MusicalVoiceDirective | undefined | null;
  if (!d || typeof d !== "object" || d.schemaVersion !== MUSICAL_VOICE_DIRECTIVE_SCHEMA) {
    throw new LimitError(
      `Unsupported musical directive schemaVersion "${String((d as unknown as Record<string, unknown>)?.schemaVersion)}"; expected "${MUSICAL_VOICE_DIRECTIVE_SCHEMA}"`,
      "VALIDATION_FAILED",
    );
  }

  if (!isJazzVocalArchetype(d.archetype)) {
    throw new LimitError(
      `Invalid musical directive archetype "${String(d.archetype)}"`,
      "VALIDATION_FAILED",
    );
  }

  const rawText = typeof d.rawText === "string" ? d.rawText.trim() : "";
  if (!rawText) {
    throw new LimitError("Musical directive rawText must not be empty", "TEXT_EMPTY");
  }
  if (rawText.length > LIMITS.maxTextLength) {
    throw new LimitError(
      `Musical directive rawText exceeds ${LIMITS.maxTextLength} characters`,
      "TEXT_TOO_LONG",
    );
  }

  if (!d.pocket || typeof d.pocket !== "object") {
    throw new LimitError("Musical directive pocket context is required", "VALIDATION_FAILED");
  }
  if (typeof d.pocket.bpm !== "number" || !Number.isFinite(d.pocket.bpm)) {
    throw new LimitError("Musical directive pocket.bpm must be a finite number", "VALIDATION_FAILED");
  }
  const ts = d.pocket.timeSignature;
  if (
    !Array.isArray(ts) ||
    ts.length !== 2 ||
    (ts[0] !== 4 && ts[0] !== 3) ||
    ts[1] !== 4
  ) {
    throw new LimitError(
      "Musical directive pocket.timeSignature must be [4, 4] or [3, 4]",
      "VALIDATION_FAILED",
    );
  }
  if (typeof d.pocket.kSwing !== "number" || !Number.isFinite(d.pocket.kSwing)) {
    throw new LimitError("Musical directive pocket.kSwing must be a finite number", "VALIDATION_FAILED");
  }

  const pocket: PocketGridContext = {
    bpm: clamp(d.pocket.bpm, 40, 320),
    timeSignature: [ts[0], 4] as readonly [4, 4] | readonly [3, 4],
    kSwing: clamp(d.pocket.kSwing, 0, 1),
    ...(d.pocket.grooveTemplate ? { grooveTemplate: d.pocket.grooveTemplate } : {}),
    ...(d.pocket.clampNonInvertedBur !== undefined
      ? { clampNonInvertedBur: Boolean(d.pocket.clampNonInvertedBur) }
      : {}),
    ...(typeof d.pocket.downbeatLagOverrideMs === "number" && Number.isFinite(d.pocket.downbeatLagOverrideMs)
      ? { downbeatLagOverrideMs: clamp(d.pocket.downbeatLagOverrideMs, 0, 250) }
      : {}),
    ...(d.pocket.restSlot
      ? {
          restSlot: {
            slotId: String(d.pocket.restSlot.slotId || "slot_01").replace(/[^a-zA-Z0-9_-]/g, "_"),
            gapStartMs: Math.max(0, Number(d.pocket.restSlot.gapStartMs) || 0),
            gapEndMs: Math.max(0, Number(d.pocket.restSlot.gapEndMs) || 0),
            barStart: Math.max(1, Math.floor(Number(d.pocket.restSlot.barStart) || 1)),
            barSpan: Math.max(1, Math.floor(Number(d.pocket.restSlot.barSpan) || 1)),
          },
        }
      : {}),
  };

  let paralinguistics: ParalinguisticCue[] | undefined;
  if (d.paralinguistics !== undefined) {
    if (!Array.isArray(d.paralinguistics)) {
      throw new LimitError("Musical directive paralinguistics must be an array", "VALIDATION_FAILED");
    }
    if (d.paralinguistics.length > SHIP_LIMITS.maxSfxEvents) {
      throw new LimitError(
        `Musical directive paralinguistics exceeds ${SHIP_LIMITS.maxSfxEvents} events`,
        "LIMIT_EXCEEDED",
      );
    }
    paralinguistics = d.paralinguistics.map((cue) => {
      if (
        !cue ||
        (cue.position !== "pre" && cue.position !== "mid_pivot" && cue.position !== "post") ||
        !isParalinguisticIntent(cue.intent)
      ) {
        throw new LimitError(
          `Invalid paralinguistic cue "${JSON.stringify(cue)}"`,
          "VALIDATION_FAILED",
        );
      }
      return {
        position: cue.position,
        intent: cue.intent,
        ...(typeof cue.durationMs === "number" && Number.isFinite(cue.durationMs)
          ? { durationMs: clamp(Math.round(cue.durationMs), 0, SHIP_LIMITS.maxTotalBreakMs) }
          : {}),
      };
    });
  }

  let harmony: HarmonicContext | undefined;
  if (d.harmony !== undefined) {
    if (!d.harmony || typeof d.harmony !== "object" || !isJazzMode(d.harmony.mode)) {
      throw new LimitError("Invalid musical directive harmony.mode", "VALIDATION_FAILED");
    }
    const qual = typeof d.harmony.activeChordQuality === "string"
      ? d.harmony.activeChordQuality.trim()
      : "";
    if (!qual) {
      throw new LimitError("harmony.activeChordQuality must not be empty", "VALIDATION_FAILED");
    }
    const prefs = Array.isArray(d.harmony.preferredTargets)
      ? d.harmony.preferredTargets.filter(
          (t): t is HarmonicTargetPreference => typeof t === "string" && ALLOWED_TARGET_PREFS.has(t),
        )
      : undefined;

    harmony = {
      keyRootPc: ((Math.round(Number(d.harmony.keyRootPc) || 0) % 12) + 12) % 12,
      mode: d.harmony.mode,
      activeChordRootPc: ((Math.round(Number(d.harmony.activeChordRootPc) || 0) % 12) + 12) % 12,
      activeChordQuality: qual,
      ...(typeof d.harmony.slashBassPc === "number" && Number.isFinite(d.harmony.slashBassPc)
        ? { slashBassPc: ((Math.round(d.harmony.slashBassPc) % 12) + 12) % 12 }
        : {}),
      ...(prefs && prefs.length > 0 ? { preferredTargets: prefs } : {}),
    };
  }

  const sessionSeed = typeof d.sessionSeed === "number" && Number.isFinite(d.sessionSeed)
    ? d.sessionSeed >>> 0
    : DEFAULT_MUSICAL_SESSION_SEED;

  const cueId = typeof d.cueId === "string" && d.cueId.trim()
    ? d.cueId.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64)
    : undefined;

  return {
    schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
    sessionSeed,
    ...(cueId ? { cueId } : {}),
    archetype: d.archetype,
    rawText,
    ...(paralinguistics ? { paralinguistics } : {}),
    pocket,
    ...(harmony ? { harmony } : {}),
    ...(d.pitchCentering
      ? {
          pitchCentering: {
            enabled: Boolean(d.pitchCentering.enabled),
            ...(typeof d.pitchCentering.pullStrengthEta === "number"
              ? { pullStrengthEta: clamp(d.pitchCentering.pullStrengthEta, 0, 1) }
              : {}),
            ...(typeof d.pitchCentering.maxShiftSemitones === "number"
              ? { maxShiftSemitones: clamp(d.pitchCentering.maxShiftSemitones, 0, 5) }
              : {}),
            ...(d.pitchCentering.engine === "td_psola" || d.pitchCentering.engine === "world_bridge"
              ? { engine: d.pitchCentering.engine }
              : {}),
          },
        }
      : {}),
    ...(d.mix ? { mix: resolveRibbonMixConfig(d.archetype, d.mix) } : {}),
  };
}

/** Validate either a ComedicVoiceDirective v2 or MusicalVoiceDirective v1 payload. */
export function validateVoiceProsodyDirective(raw: unknown): VoiceProsodyDirective {
  const schema = (raw as Record<string, unknown> | undefined | null)?.schemaVersion;
  if (schema === MUSICAL_VOICE_DIRECTIVE_SCHEMA) {
    return validateMusicalVoiceDirective(raw);
  }
  return validateComedicVoiceDirective(raw);
}

// ── Cross-Engine Compiler & Chatterbox-Turbo 9-Token Guard ──

export interface CompiledKokoroMusicalPlan {
  readonly primaryVoice: string;
  readonly voiceBlend: ReadonlyArray<KokoroVoiceBlendTerm>;
  /** Blend descriptor string (e.g. `0.70*bm_george+0.30*am_onyx`) for multi-tensor wrappers. */
  readonly blendSpec: string;
  readonly speed: number;
  /** Misaki G2P phoneme-linked text (`[hh-ah](/hɑː/)`, `[pause:0.25s]`) for fastkokoro wrappers. */
  readonly misakiText: string;
  /** Clean bracket-free phonetic text safe for raw Kokoro ONNX / espeak phonemizers. */
  readonly plainPhoneticText: string;
  readonly maxChunkChars: number;
}

export interface CompiledPiperMusicalPlan {
  readonly voice: string;
  readonly lengthScale: number;
  readonly noiseScale: number;
  readonly noiseW: number;
  readonly sentenceSilenceSec: number;
  readonly ssmlLiteText: string;
}

export interface CompiledChatterboxMusicalPlan {
  readonly exaggeration: number;
  readonly cfgWeight: number;
  readonly refPromptHint: string;
  /** Bracket-free text for ChatterboxTTS 500M / Multilingual. */
  readonly text: string;
  /** Exact 48 kHz PCM silence insertions in ms for `beat_pause` / `sigh` / `breath_in`. */
  readonly pcmPauseSplitsMs: ReadonlyArray<number>;
  /** Optional 180 ms shaped vocal-tract inhalation grain insertions. */
  readonly inhalationGrainCount: number;
}

export interface CompiledChatterboxTurboMusicalPlan {
  /** Text containing ONLY allowlisted tokens from `CHATTERBOX_TURBO_VERIFIED_TOKENS` (<= 2/sentence). */
  readonly text: string;
  readonly emittedTokens: ReadonlyArray<ChatterboxTurboVerifiedToken>;
  readonly refPromptHint: string;
  readonly pcmPauseSplitsMs: ReadonlyArray<number>;
}

export interface CompiledMusicalDirective {
  readonly directive: MusicalVoiceDirective;
  readonly sessionSeed: number;
  /** Sanitized, markup-free plain text. */
  readonly plainText: string;
  /** Validated `<speak>...</speak>` SSML-lite script with cumulative `<break>` <= 10,000 ms. */
  readonly ssmlLiteText: string;
  readonly totalBreakMs: number;
  readonly pocketTiming: SwungPocketTiming;
  readonly tonalProtected: boolean;
  readonly moraicJapanese: boolean;
  readonly effectivePullStrengthEta: number;
  readonly maxPreRollMs: number;
  readonly mix: RibbonMixConfig;
  readonly prosody: ProsodyEnvelope;
  readonly backends: {
    readonly kokoro: CompiledKokoroMusicalPlan;
    readonly piper: CompiledPiperMusicalPlan;
    readonly chatterbox: CompiledChatterboxMusicalPlan;
    readonly chatterboxTurbo: CompiledChatterboxTurboMusicalPlan;
  };
}

export interface CompileMusicalOptions {
  readonly voiceId?: string;
  readonly gender?: "male" | "female";
  readonly language?: string;
  readonly speedOverride?: number;
}

function splitAtMusicalPivot(rawText: string): [string, string] {
  const trimmed = rawText.trim();
  const dashPatterns = [" — ", " -- ", "... ", "… ", "\n"];
  for (const sep of dashPatterns) {
    const idx = trimmed.indexOf(sep);
    if (idx > 0 && idx + sep.length < trimmed.length) {
      return [trimmed.slice(0, idx).trim(), trimmed.slice(idx + sep.length).trim()];
    }
  }
  const punctMatch = /([.?!;,])\s+(?=\S)/.exec(trimmed);
  if (punctMatch && punctMatch.index > 0) {
    const splitAt = punctMatch.index + 1;
    return [trimmed.slice(0, splitAt).trim(), trimmed.slice(splitAt).trim()];
  }
  const words = trimmed.split(/\s+/);
  if (words.length >= 2) {
    const mid = Math.ceil(words.length / 2);
    return [words.slice(0, mid).join(" "), words.slice(mid).join(" ")];
  }
  return [trimmed, ""];
}

function renderSsmlBreakTags(durationMs: number): string {
  let rem = Math.max(0, Math.round(durationMs));
  const tags: string[] = [];
  while (rem > 0) {
    const chunk = Math.min(rem, SHIP_LIMITS.maxBreakMs);
    tags.push(`<break time="${chunk}ms"/>`);
    rem -= chunk;
  }
  return tags.join("");
}

function formatKokoroBlendSpec(terms: ReadonlyArray<KokoroVoiceBlendTerm>): string {
  if (terms.length <= 1) return terms[0]?.voice ?? "bm_george";
  return terms.map((t) => `${t.weight.toFixed(2)}*${t.voice}`).join("+");
}

function inferFemalePreference(voiceId?: string, gender?: "male" | "female"): boolean {
  if (gender === "female") return true;
  if (gender === "male") return false;
  if (!voiceId) return false;
  const lower = voiceId.trim().toLowerCase();
  return /^[abefhijpz]f_/.test(lower);
}

interface LoweredCueFragments {
  readonly ssml: string;
  readonly kokoroMisaki: string;
  readonly kokoroPlain: string;
  readonly chatterboxText: string;
  readonly turboToken?: ChatterboxTurboVerifiedToken;
  readonly turboFallbackText: string;
  readonly breakMs: number;
  readonly pcmPauseMs?: number;
  readonly inhalationGrain?: boolean;
  readonly piperAdjust?: Partial<PiperEngineHint>;
  readonly chatterboxExagDelta?: number;
  readonly chatterboxCfgOverride?: number;
  readonly chatterboxRefOverride?: string;
}

function lowerParalinguisticCue(
  cue: ParalinguisticCue,
  remainingBreakBudgetMs: number,
  isEnglish: boolean,
): LoweredCueFragments {
  const allocBreak = (requestedMs: number): number =>
    Math.max(0, Math.min(Math.round(requestedMs), remainingBreakBudgetMs));

  switch (cue.intent) {
    case "sigh": {
      const bMs = allocBreak(cue.durationMs ?? 260);
      const sec = (bMs / 1000).toFixed(2);
      return {
        ssml: renderSsmlBreakTags(bMs),
        kokoroMisaki: bMs > 0
          ? (isEnglish ? `[pause:${sec}s] [hh-ah](/hɑː/)` : `[pause:${sec}s]`)
          : (isEnglish ? "[hh-ah](/hɑː/)" : ""),
        kokoroPlain: isEnglish ? "hah..." : "",
        chatterboxText: "",
        turboToken: "[sigh]",
        turboFallbackText: "",
        breakMs: bMs,
        pcmPauseMs: bMs > 0 ? bMs : undefined,
        piperAdjust: { noiseScale: 0.06 },
        chatterboxExagDelta: -0.08,
        chatterboxCfgOverride: 0.32,
      };
    }

    case "chuckle": {
      const bMs = allocBreak(cue.durationMs ?? 180);
      const sec = (bMs / 1000).toFixed(2);
      return {
        ssml: `<prosody rate="112%">heh</prosody>${renderSsmlBreakTags(bMs)}`,
        kokoroMisaki: isEnglish
          ? `[heh](/hɛh/)${bMs > 0 ? ` [pause:${sec}s]` : ""}`
          : (bMs > 0 ? `[pause:${sec}s]` : ""),
        kokoroPlain: isEnglish ? "heh," : "",
        chatterboxText: isEnglish ? "Heh," : "",
        turboToken: "[chuckle]",
        turboFallbackText: isEnglish ? "Heh," : "",
        breakMs: bMs,
        chatterboxExagDelta: 0.15,
      };
    }

    case "laugh": {
      const bMs = allocBreak(cue.durationMs ?? 200);
      const sec = (bMs / 1000).toFixed(2);
      return {
        ssml: `<prosody rate="112%">ha-heh</prosody>${renderSsmlBreakTags(bMs)}`,
        kokoroMisaki: isEnglish
          ? `[hah](/hɑːh/)${bMs > 0 ? ` [pause:${sec}s]` : ""}`
          : (bMs > 0 ? `[pause:${sec}s]` : ""),
        kokoroPlain: isEnglish ? "ha-heh," : "",
        chatterboxText: isEnglish ? "Ha-heh," : "",
        turboToken: "[laugh]",
        turboFallbackText: isEnglish ? "Ha-heh," : "",
        breakMs: bMs,
        chatterboxExagDelta: 0.15,
      };
    }

    case "breath_in": {
      const bMs = allocBreak(cue.durationMs ?? 180);
      const sec = (bMs / 1000).toFixed(2);
      return {
        ssml: renderSsmlBreakTags(bMs),
        kokoroMisaki: bMs > 0 ? `[pause:${sec}s]` : "",
        kokoroPlain: "",
        chatterboxText: "",
        turboToken: "[gasp]",
        turboFallbackText: "",
        breakMs: bMs,
        pcmPauseMs: bMs > 0 ? bMs : undefined,
        inhalationGrain: true,
      };
    }

    case "hush": {
      const bMs = allocBreak(cue.durationMs ?? 220);
      const sec = (bMs / 1000).toFixed(2);
      return {
        ssml: `<prosody rate="90%">shh</prosody>${renderSsmlBreakTags(bMs)}`,
        kokoroMisaki: isEnglish
          ? `[shh](/ʃː/)${bMs > 0 ? ` [pause:${sec}s]` : ""}`
          : (bMs > 0 ? `[pause:${sec}s]` : ""),
        kokoroPlain: isEnglish ? "shh..." : "",
        chatterboxText: "",
        turboToken: "[shush]",
        turboFallbackText: isEnglish ? "shh..." : "",
        breakMs: bMs,
        piperAdjust: { noiseW: 0.48 },
        chatterboxRefOverride: "10s close-whisper ref clip",
      };
    }

    case "groan": {
      return {
        ssml: `<prosody rate="80%">Mmm</prosody>`,
        kokoroMisaki: isEnglish ? "[mmm](/mˈmː/)" : "Mmm",
        kokoroPlain: "Mmm",
        chatterboxText: "Mmm",
        turboToken: "[groan]",
        turboFallbackText: "Mmm",
        breakMs: 0,
        piperAdjust: { lengthScale: 1.25, noiseW: 0.50 },
        chatterboxExagDelta: 0.17,
      };
    }

    case "hum_attack": {
      return {
        ssml: "Doo-da",
        kokoroMisaki: isEnglish ? "[du-da](/dˈuː dɑː/)" : "Du-da",
        kokoroPlain: "Doo-da",
        chatterboxText: "Du-be",
        turboFallbackText: "Du-da",
        breakMs: 0,
        piperAdjust: { noiseScale: 0.45 },
        chatterboxCfgOverride: 0.35,
      };
    }

    case "throat_clear": {
      const bMs = allocBreak(cue.durationMs ?? 240);
      const sec = (bMs / 1000).toFixed(2);
      return {
        ssml: renderSsmlBreakTags(bMs),
        kokoroMisaki: bMs > 0 ? `[pause:${sec}s]` : "",
        kokoroPlain: "",
        chatterboxText: "",
        turboToken: "[clear throat]",
        turboFallbackText: "",
        breakMs: bMs,
        pcmPauseMs: bMs > 0 ? bMs : undefined,
      };
    }

    case "beat_pause": {
      const bMs = allocBreak(cue.durationMs ?? 450);
      const sec = (bMs / 1000).toFixed(2);
      return {
        ssml: renderSsmlBreakTags(bMs),
        kokoroMisaki: bMs > 0 ? `[pause:${sec}s]` : "",
        kokoroPlain: "",
        chatterboxText: "",
        turboFallbackText: "",
        breakMs: bMs,
        pcmPauseMs: bMs > 0 ? bMs : undefined,
      };
    }
  }
}

function countSentencesBefore(textSoFar: string): number {
  const matches = textSoFar.match(/[.?!]+(?:\s|$)/g);
  return matches ? matches.length : 0;
}

/**
 * Assert and sanitize Chatterbox-Turbo text so ONLY the 9 verified acoustic vocalization tokens
 * can ever appear, and at most 2 tokens occur per sentence.
 */
export function enforceChatterboxTurboTokenGuard(text: string): {
  readonly text: string;
  readonly emittedTokens: ChatterboxTurboVerifiedToken[];
} {
  const emittedTokens: ChatterboxTurboVerifiedToken[] = [];
  let currentSentenceTokens = 0;
  let out = "";
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch === "." || ch === "?" || ch === "!") {
      currentSentenceTokens = 0;
      out += ch;
      i++;
      continue;
    }

    if (ch === "[") {
      const closeIdx = text.indexOf("]", i + 1);
      if (closeIdx > i) {
        const candidate = text.slice(i, closeIdx + 1);
        if (isChatterboxTurboVerifiedToken(candidate) && currentSentenceTokens < 2) {
          emittedTokens.push(candidate);
          currentSentenceTokens++;
          out += candidate;
        }
        // Any unverified `[...]` tag or >2nd token in the same sentence is stripped cleanly
        i = closeIdx + 1;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return {
    text: out.replace(/\s{2,}/g, " ").trim(),
    emittedTokens,
  };
}

/**
 * Compile a MusicalVoiceDirective v1 across Kokoro-82M, Piper ONNX VITS, Chatterbox 500M,
 * and Chatterbox-Turbo while enforcing linear-time markup escaping, the 10,000 ms break cap,
 * reciprocal rate physics, Mandarin tonal protection, and Japanese moraic pre-roll bounds.
 */
export function compileMusicalVoiceDirective(
  rawDirective: MusicalVoiceDirective,
  options?: CompileMusicalOptions,
): CompiledMusicalDirective {
  const valid = validateMusicalVoiceDirective(rawDirective);
  const profile = JAZZ_ARCHETYPE_PROFILES[valid.archetype];
  const sessionSeed = valid.sessionSeed ?? DEFAULT_MUSICAL_SESSION_SEED;
  const rng = mulberry32(sessionSeed);

  const useFemale = inferFemalePreference(options?.voiceId, options?.gender);
  const voiceBlend = options?.voiceId
    ? [{ voice: options.voiceId.trim(), weight: 1.0 }]
    : (useFemale ? profile.kokoroFemaleBlend : profile.kokoroMaleBlend);
  const primaryVoice = options?.voiceId?.trim()
    || (useFemale ? profile.kokoroFemalePrimary : profile.kokoroMalePrimary);

  const tonalProtected = isMandarinTonalVoice(primaryVoice, options?.language);
  const moraicJapanese = isJapaneseMoraicVoice(primaryVoice, options?.language);
  const langNorm = (options?.language ?? "en").trim().toLowerCase();
  const isEnglish = langNorm.startsWith("en") && !tonalProtected && !moraicJapanese;

  const requestedEta = clamp(
    valid.pitchCentering?.pullStrengthEta ?? profile.defaultEta,
    0.0,
    1.0,
  );
  const effectivePullStrengthEta = tonalProtected ? 0.0 : requestedEta;
  const maxPreRollMs = moraicJapanese ? JAPANESE_MORAIC_MAX_PREROLL_MS : 250;

  // Reciprocal speed <-> Piper lengthScale
  const targetSpeed = options?.speedOverride !== undefined
    ? round3(clamp(options.speedOverride, LIMITS.minSpeed, LIMITS.maxSpeed))
    : profile.baseSpeed;
  const basePiperLengthScale = options?.speedOverride !== undefined
    ? lengthScaleFromKokoroSpeed(targetSpeed)
    : profile.piper.lengthScale;
  const syncedKokoroSpeed = kokoroSpeedFromLengthScale(basePiperLengthScale);

  const cues = valid.paralinguistics ?? [];
  const preCues = cues.filter((c) => c.position === "pre");
  const midCues = cues.filter((c) => c.position === "mid_pivot");
  const postCues = cues.filter((c) => c.position === "post");

  const [partA, partB] = midCues.length > 0
    ? splitAtMusicalPivot(valid.rawText)
    : [valid.rawText, ""];

  const escapedPartASsml = escapeVoiceMarkup(partA, { forSsml: true });
  const escapedPartBSsml = partB ? escapeVoiceMarkup(partB, { forSsml: true }) : "";
  const escapedPartAPlain = escapeVoiceMarkup(partA, { forSsml: false });
  const escapedPartBPlain = partB ? escapeVoiceMarkup(partB, { forSsml: false }) : "";
  const plainText = [escapedPartAPlain, escapedPartBPlain].filter(Boolean).join(" ").replace(/\s{2,}/g, " ").trim();

  let totalBreakMs = 0;
  const ssmlParts: string[] = [];
  const kokoroMisakiParts: string[] = [];
  const kokoroPlainParts: string[] = [];
  const chatterboxParts: string[] = [];
  const turboParts: string[] = [];
  const pcmPauseSplitsMs: number[] = [];
  let inhalationGrainCount = 0;

  let piperNoiseScale = profile.piper.noiseScale;
  let piperNoiseW = profile.piper.noiseW;
  let piperLengthScale = basePiperLengthScale;
  let chatterboxExag = profile.chatterbox.exaggeration;
  let chatterboxCfg = profile.chatterbox.cfgWeight;
  let chatterboxRef = profile.chatterbox.refPromptHint;

  const turboSentenceCounts = new Map<number, number>();

  const emitCue = (cue: ParalinguisticCue): void => {
    const remainingBudget = Math.max(0, SHIP_LIMITS.maxTotalBreakMs - totalBreakMs);
    const frag = lowerParalinguisticCue(cue, remainingBudget, isEnglish);
    totalBreakMs += frag.breakMs;

    if (frag.ssml) ssmlParts.push(frag.ssml);
    if (frag.kokoroMisaki) kokoroMisakiParts.push(frag.kokoroMisaki);
    if (frag.kokoroPlain) kokoroPlainParts.push(frag.kokoroPlain);
    if (frag.chatterboxText) chatterboxParts.push(frag.chatterboxText);
    if (frag.pcmPauseMs && frag.pcmPauseMs > 0) pcmPauseSplitsMs.push(frag.pcmPauseMs);
    if (frag.inhalationGrain) inhalationGrainCount++;

    if (frag.piperAdjust) {
      if (frag.piperAdjust.noiseScale !== undefined) {
        // sigh adds +0.06 delta; hum_attack sets 0.45
        piperNoiseScale = cue.intent === "sigh"
          ? piperNoiseScale + frag.piperAdjust.noiseScale
          : frag.piperAdjust.noiseScale;
      }
      if (frag.piperAdjust.noiseW !== undefined) {
        piperNoiseW = frag.piperAdjust.noiseW;
      }
      if (frag.piperAdjust.lengthScale !== undefined && valid.rawText.length <= 12) {
        piperLengthScale = frag.piperAdjust.lengthScale;
      }
    }
    if (frag.chatterboxExagDelta !== undefined) {
      chatterboxExag = clamp(chatterboxExag + frag.chatterboxExagDelta, 0.25, 0.85);
    }
    if (frag.chatterboxCfgOverride !== undefined) {
      chatterboxCfg = frag.chatterboxCfgOverride;
    }
    if (frag.chatterboxRefOverride !== undefined) {
      chatterboxRef = frag.chatterboxRefOverride;
    }

    const sentenceIdx = countSentencesBefore(turboParts.join(" "));
    const usedInSentence = turboSentenceCounts.get(sentenceIdx) ?? 0;
    if (frag.turboToken && usedInSentence < 2) {
      turboParts.push(frag.turboToken);
      turboSentenceCounts.set(sentenceIdx, usedInSentence + 1);
    } else if (frag.turboFallbackText) {
      turboParts.push(frag.turboFallbackText);
    }
  };

  for (const cue of preCues) emitCue(cue);

  if (escapedPartASsml) {
    ssmlParts.push(escapedPartASsml);
    kokoroMisakiParts.push(escapedPartAPlain);
    kokoroPlainParts.push(escapedPartAPlain);
    chatterboxParts.push(escapedPartAPlain);
    turboParts.push(escapedPartAPlain);
  }

  // Deterministic beat_poet motif breath humanization on multi-line stanzas when no explicit mid_pivot cue exists
  if (
    valid.archetype === "beat_poet" &&
    midCues.length === 0 &&
    valid.rawText.includes("\n") &&
    totalBreakMs < SHIP_LIMITS.maxTotalBreakMs
  ) {
    // Factor-Oracle continuation probability p_cont = 0.65 triggers motif breath on (1 - p_cont) transitions
    const roll = rng();
    if (roll > 0.65) {
      const motifPause = Math.min(
        SHIP_LIMITS.maxTotalBreakMs - totalBreakMs,
        240 + Math.round((rng() - 0.5) * 40),
      );
      if (motifPause > 0) {
        totalBreakMs += motifPause;
        pcmPauseSplitsMs.push(motifPause);
      }
    }
  } else {
    // Advance deterministic PRNG once so sessionSeed trajectory is always exercised
    rng();
  }

  for (const cue of midCues) emitCue(cue);

  if (escapedPartBSsml) {
    ssmlParts.push(escapedPartBSsml);
    kokoroMisakiParts.push(escapedPartBPlain);
    kokoroPlainParts.push(escapedPartBPlain);
    chatterboxParts.push(escapedPartBPlain);
    turboParts.push(escapedPartBPlain);
  }

  for (const cue of postCues) emitCue(cue);

  const clampedPiper = clampPiperScales({
    voice: profile.piper.voice,
    lengthScale: piperLengthScale,
    noiseScale: clamp(piperNoiseScale, PIPER_SCALE_LIMITS.minNoiseScale, PIPER_SCALE_LIMITS.maxNoiseScale),
    noiseW: clamp(piperNoiseW, PIPER_SCALE_LIMITS.minNoiseW, PIPER_SCALE_LIMITS.maxNoiseW),
    sentenceSilenceSec: profile.piper.sentenceSilenceSec,
  });

  const finalKokoroSpeed = options?.speedOverride !== undefined
    ? syncedKokoroSpeed
    : kokoroSpeedFromLengthScale(clampedPiper.lengthScale);

  const ssmlLiteText = `<speak>${ssmlParts.join(" ").replace(/\s{2,}/g, " ").trim()}</speak>`;
  const guardedTurbo = enforceChatterboxTurboTokenGuard(turboParts.join(" "));
  const pocketTiming = computeSwungPocketTiming(valid.pocket, valid.archetype, profile.kArch);
  const mix = resolveRibbonMixConfig(valid.archetype, valid.mix);

  const prosody: ProsodyEnvelope = {
    rateMultiplier: finalKokoroSpeed,
    pitchShiftSemitones: tonalProtected ? 0 : undefined,
    contourVariance: valid.archetype === "midnight_aside" ? 0.28 : 0.48,
    engineHints: {
      piper: clampedPiper,
      kokoro: {
        voice: primaryVoice,
        speed: finalKokoroSpeed,
      },
      chatterbox: {
        exaggeration: round3(chatterboxExag),
        cfgWeight: round3(chatterboxCfg),
        ...(guardedTurbo.emittedTokens[0] ? { paralinguisticTag: guardedTurbo.emittedTokens[0] } : {}),
      },
    },
  };

  return {
    directive: valid,
    sessionSeed,
    plainText,
    ssmlLiteText,
    totalBreakMs,
    pocketTiming,
    tonalProtected,
    moraicJapanese,
    effectivePullStrengthEta,
    maxPreRollMs,
    mix,
    prosody,
    backends: {
      kokoro: {
        primaryVoice,
        voiceBlend,
        blendSpec: formatKokoroBlendSpec(voiceBlend),
        speed: finalKokoroSpeed,
        misakiText: kokoroMisakiParts.join(" ").replace(/\s{2,}/g, " ").trim(),
        plainPhoneticText: kokoroPlainParts.join(" ").replace(/\s{2,}/g, " ").trim(),
        maxChunkChars: chunkLimitForSpeed(finalKokoroSpeed),
      },
      piper: {
        voice: clampedPiper.voice ?? profile.piper.voice,
        lengthScale: clampedPiper.lengthScale,
        noiseScale: clampedPiper.noiseScale,
        noiseW: clampedPiper.noiseW,
        sentenceSilenceSec: clampedPiper.sentenceSilenceSec,
        ssmlLiteText,
      },
      chatterbox: {
        exaggeration: round3(chatterboxExag),
        cfgWeight: round3(chatterboxCfg),
        refPromptHint: chatterboxRef,
        text: chatterboxParts.join(" ").replace(/\s{2,}/g, " ").trim(),
        pcmPauseSplitsMs,
        inhalationGrainCount,
      },
      chatterboxTurbo: {
        text: guardedTurbo.text,
        emittedTokens: guardedTurbo.emittedTokens,
        refPromptHint: chatterboxRef,
        pcmPauseSplitsMs,
      },
    },
  };
}

export { CHATTERBOX_TURBO_VERIFIED_TOKENS };
