/**
 * Musical & Jazz Prosody Lane (`MusicalVoiceDirective v1`) contracts.
 *
 * Bridges @mcptoolshop/voice-soundboard-core, ai-jam-sessions, and dogfood-jazz-sessions
 * across Kokoro-82M, Piper ONNX VITS, and Chatterbox / Chatterbox-Turbo with zero
 * third-party runtime dependencies.
 */

import type {
  ChatterboxEngineHint,
  ComedicVoiceDirective,
  PiperEngineHint,
} from "./types.js";

export const MUSICAL_VOICE_DIRECTIVE_SCHEMA = "musical-voice-directive/v1" as const;

/** Standardized deterministic 32-bit PRNG seed shared with ai-jam-sessions. */
export const DEFAULT_MUSICAL_SESSION_SEED = 20260710 as const;

export const JAZZ_VOCAL_ARCHETYPES = [
  "midnight_aside",
  "bandstand_affirm",
  "bandstand_breath",
  "beat_poet",
] as const;

export type JazzVocalArchetype = (typeof JAZZ_VOCAL_ARCHETYPES)[number];

export const JAZZ_MODES = [
  "ionian",
  "dorian",
  "phrygian",
  "lydian",
  "mixolydian",
  "aeolian",
  "locrian",
  "altered",
  "lydian_dominant",
  "half_whole_dim",
  "whole_half_dim",
  "minor_blues",
  "major_blues",
] as const;

export type JazzMode = (typeof JAZZ_MODES)[number];

export const PARALINGUISTIC_INTENTS = [
  "sigh",
  "chuckle",
  "laugh",
  "breath_in",
  "hush",
  "groan",
  "hum_attack",
  "throat_clear",
  "beat_pause",
] as const;

export type ParalinguisticIntent = (typeof PARALINGUISTIC_INTENTS)[number];

/**
 * The 9 verified acoustic vocalization tokens in ChatterboxTurboTTS (added_tokens 50257–50275).
 * Unimplemented prosodic/emotion tags (e.g. [whispering], [dramatic], [narration], [sarcastic],
 * [angry], [fear], [surprised], [crying]) must never be emitted.
 */
export const CHATTERBOX_TURBO_VERIFIED_TOKENS = [
  "[laugh]",
  "[chuckle]",
  "[gasp]",
  "[cough]",
  "[sigh]",
  "[groan]",
  "[sniff]",
  "[shush]",
  "[clear throat]",
] as const;

export type ChatterboxTurboVerifiedToken = (typeof CHATTERBOX_TURBO_VERIFIED_TOKENS)[number];

const JAZZ_ARCHETYPE_SET: ReadonlySet<string> = new Set(JAZZ_VOCAL_ARCHETYPES);
const JAZZ_MODE_SET: ReadonlySet<string> = new Set(JAZZ_MODES);
const PARALINGUISTIC_INTENT_SET: ReadonlySet<string> = new Set(PARALINGUISTIC_INTENTS);
const CHATTERBOX_TURBO_TOKEN_SET: ReadonlySet<string> = new Set(CHATTERBOX_TURBO_VERIFIED_TOKENS);

export function isJazzVocalArchetype(value: string): value is JazzVocalArchetype {
  return JAZZ_ARCHETYPE_SET.has(value);
}

export function isJazzMode(value: string): value is JazzMode {
  return JAZZ_MODE_SET.has(value);
}

export function isParalinguisticIntent(value: string): value is ParalinguisticIntent {
  return PARALINGUISTIC_INTENT_SET.has(value);
}

export function isChatterboxTurboVerifiedToken(value: string): value is ChatterboxTurboVerifiedToken {
  return CHATTERBOX_TURBO_TOKEN_SET.has(value);
}

/**
 * Deterministic 32-bit Mulberry32 PRNG returning floats in [0, 1).
 * Bit-reproducible across Node 20, Node 22, and Node 24.
 */
export function mulberry32(seed: number = DEFAULT_MUSICAL_SESSION_SEED): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type HarmonicTargetPreference = "root" | "fifth" | "third" | "seventh" | "ninth";

export interface HarmonicContext {
  /** Key root pitch class (0 = C .. 11 = B). */
  readonly keyRootPc: number;
  /** Parent modal context across all 13 supported jazz modes. */
  readonly mode: JazzMode;
  /** WJD CHORD-TONE active chord root pitch class (0..11). */
  readonly activeChordRootPc: number;
  /** WJD CHORD-TYPE quality string, e.g. "m9", "13", "maj7", "maj7#11", "7sus4", "7alt", "7b9", "m7b5". */
  readonly activeChordQuality: string;
  /** Optional WJD CHORD-SLASH bass pitch class override (0..11). */
  readonly slashBassPc?: number;
  /** Optional priority degrees promoted to 0.00 semitone penalty (never promotes excluded avoid notes). */
  readonly preferredTargets?: ReadonlyArray<HarmonicTargetPreference>;
}

export type GrooveTemplate = "swing" | "bossa_e5_16" | "tresillo_e3_8";

export interface RestSlotSpec {
  readonly slotId: string;
  /** Void-MLU onset in ms from ai-jam-sessions score clock. */
  readonly gapStartMs: number;
  /** Next soloist phrase pickup in ms. */
  readonly gapEndMs: number;
  /** 1-indexed starting measure number. */
  readonly barStart: number;
  /** Measure span covered by the rest window. */
  readonly barSpan: number;
}

export interface PocketGridContext {
  /** Ensemble tempo in BPM [40, 320]. */
  readonly bpm: number;
  /** Supported jazz time signatures. */
  readonly timeSignature: readonly [4, 4] | readonly [3, 4];
  /** Swing interpolation factor: 0.0 = straight/bossa, 0.75 = modal/cool, 1.0 = full ride swing. */
  readonly kSwing: number;
  /** Groove subdivision filter when kSwing === 0 or swung feel. */
  readonly grooveTemplate?: GrooveTemplate;
  /** Clamps soloist downbeat lag <= offbeat swing shift at extreme up-tempi (>= 295 BPM). */
  readonly clampNonInvertedBur?: boolean;
  /** Optional explicit override for downbeat pocket lag in ms. */
  readonly downbeatLagOverrideMs?: number;
  /** Optional pre-extracted Void-MLU rest slot window. */
  readonly restSlot?: RestSlotSpec;
}

export interface RibbonMixConfig {
  readonly enabled: boolean;
  /** Virtual microphone distance in cm [12, 60]; governs 190 Hz spherical-wave proximity lift. */
  readonly virtualMicDistanceCm: number;
  /** 2nd-order Butterworth high-pass corner in Hz (default: 110 Hz, Q = 0.7071). */
  readonly hpfHz: number;
  /** Vintage ribbon upper rolloff shoulder in Hz (default: 6500 Hz -> 7350 Hz Bessel LPF, -3.65 dB @ 6.5 kHz). */
  readonly rolloffCornerHz: number;
  /** Archetype-staged target integrated/active-speech loudness (-17.5 to -26.0 LUFS). */
  readonly targetLufs: number;
  /** 4x oversampled true-peak ceiling in dBTP (default: -1.0 dBTP; -2.0 dBTP for bandstand_breath). */
  readonly truePeakCeilingDbtp: number;
  /** Stereo equal-power pan angle in degrees [-45, +45], 0 = equal-power center. */
  readonly panAngleDeg: number;
  /** Writes <cueId>.dry.wav + <cueId>.ribbon-dry.wav + <cueId>.receipt.json when outputDir is present. */
  readonly exportDryStem: boolean;
  /** Shared trio room reverb bus send level in dB. */
  readonly roomSendDb: number;
  /** Stage depth in meters behind stage lip; governs geometric first-reflection pre-delay. */
  readonly stageDepthMeters: number;
}

export interface ParalinguisticCue {
  readonly position: "pre" | "mid_pivot" | "post";
  readonly intent: ParalinguisticIntent;
  readonly durationMs?: number;
}

export interface PitchCenteringConfig {
  readonly enabled: boolean;
  /** Harmonic pull strength eta in [0.0, 1.0]; auto-zeroed for Mandarin zf_* and zm_* voices. */
  readonly pullStrengthEta?: number;
  /** Maximum pitch shift clamp in semitones (default: archetype-specific 1.5–3.5 st TD-PSOLA, 5.0 st WORLD). */
  readonly maxShiftSemitones?: number;
  readonly engine?: "td_psola" | "world_bridge";
}

export interface MusicalVoiceDirective {
  readonly schemaVersion: typeof MUSICAL_VOICE_DIRECTIVE_SCHEMA;
  /** Deterministic mulberry32 session seed (default: 20260710). */
  readonly sessionSeed?: number;
  /** Optional stable cue identifier for exported stems and receipt JSON. */
  readonly cueId?: string;
  readonly archetype: JazzVocalArchetype;
  readonly rawText: string;
  readonly paralinguistics?: ReadonlyArray<ParalinguisticCue>;
  readonly pocket: PocketGridContext;
  readonly harmony?: HarmonicContext;
  readonly pitchCentering?: PitchCenteringConfig;
  readonly mix?: Partial<RibbonMixConfig>;
}

/** Discriminated union across comedic and musical prosody lanes. */
export type VoiceProsodyDirective = ComedicVoiceDirective | MusicalVoiceDirective;

export interface KokoroVoiceBlendTerm {
  readonly voice: string;
  readonly weight: number;
}

export interface JazzArchetypeAcousticProfile {
  readonly archetype: JazzVocalArchetype;
  readonly kokoroMalePrimary: string;
  readonly kokoroFemalePrimary: string;
  readonly kokoroMaleBlend: ReadonlyArray<KokoroVoiceBlendTerm>;
  readonly kokoroFemaleBlend: ReadonlyArray<KokoroVoiceBlendTerm>;
  /** Reciprocal of piper.lengthScale: round3(1 / piper.lengthScale). */
  readonly baseSpeed: number;
  readonly piper: Required<PiperEngineHint>;
  readonly piperAltVoice?: string;
  readonly chatterbox: ChatterboxEngineHint & { readonly refPromptHint: string };
  readonly kArch: number;
  readonly minVoidGapMs: number;
  readonly preferredSubdivisions4_4: ReadonlyArray<number>;
  readonly preferredSubdivisions3_4: ReadonlyArray<number>;
  readonly defaultEta: number;
  readonly maxShiftSemitones: number;
  readonly strictRootFifthLock: boolean;
  readonly preferredTargets: ReadonlyArray<HarmonicTargetPreference>;
  readonly stagePositionMeters: readonly [number, number];
  readonly preDelayMs: number;
  readonly pianoCompDuckDb: number;
  readonly mixDefaults: RibbonMixConfig;
}

export interface MusicalCueReceipt {
  readonly schemaVersion: typeof MUSICAL_VOICE_DIRECTIVE_SCHEMA;
  readonly cueId: string;
  readonly sessionSeed: number;
  readonly archetype: JazzVocalArchetype;
  readonly voiceUsed: string;
  readonly sampleRate: number;
  readonly anchorTimeMs: number;
  readonly wavStartTimeMs: number;
  readonly wavStartSample48k: number;
  readonly wavDurationMs: number;
  readonly wavSampleCount48k: number;
  readonly pCenter: {
    readonly onsetMs: number;
    readonly pCenterMs: number;
    readonly preRollMs: number;
    readonly moraicCapped: boolean;
  };
  readonly pocket: {
    readonly bpm: number;
    readonly srGrid: number;
    readonly dtOffbeatMs: number;
    readonly dtDownMs: number;
    readonly effectiveBur: number;
    readonly barNumber: number;
    readonly subdivision8th: number;
    readonly slotId?: string;
    readonly preClearanceMs?: number;
    readonly postClearanceMs?: number;
  };
  readonly pitch: {
    readonly enabled: boolean;
    readonly voicedMedianHz: number;
    readonly targetMidi?: number;
    readonly targetHz?: number;
    readonly targetDegree?: string;
    readonly appliedShiftSemitones: number;
    readonly pullStrengthEta: number;
    readonly tonalProtected: boolean;
  };
  readonly loudness: {
    readonly dryLufs: number;
    readonly dryTruePeakDbtp: number;
    readonly ribbonLufs: number;
    readonly ribbonTruePeakDbtp: number;
    readonly targetLufs: number;
    readonly truePeakCeilingDbtp: number;
    readonly activeSpeechGated: boolean;
  };
  readonly stage: {
    readonly virtualMicDistanceCm: number;
    readonly panAngleDeg: number;
    readonly gainLeft: number;
    readonly gainRight: number;
    readonly stagePositionMeters: readonly [number, number];
    readonly stageDepthMeters: number;
    readonly preDelayMs: number;
    readonly roomSendDb: number;
    readonly clubRt60Sec: number;
    readonly pianoCompDuckDb: number;
  };
  readonly hashes: {
    readonly drySha256: string;
    readonly ribbonSha256: string;
  };
  readonly artifacts?: {
    readonly dryWavPath: string;
    readonly ribbonDryWavPath: string;
    readonly receiptJsonPath: string;
  };
}
