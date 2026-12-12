/**
 * Shared cross-engine prosody & ComedicVoiceDirective v2 contract.
 *
 * Bridges @mcptoolshop/sensor-humor and @mcptoolshop/voice-soundboard-mcp
 * with zero runtime dependencies.
 */

export const COMEDIC_VOICE_DIRECTIVE_SCHEMA = "comedic-voice-directive/v2" as const;

export const HUMOR_MOODS = [
  "dry",
  "roast",
  "chaotic",
  "cheeky",
  "cynic",
  "zoomer",
] as const;

export type HumorMood = (typeof HUMOR_MOODS)[number];

export type PublicEmotionSpan =
  | "neutral"
  | "serious"
  | "friendly"
  | "professional"
  | "calm"
  | "joy"
  | "urgent"
  | "whisper"
  | "deadpan"
  | "sarcastic"
  | "manic"
  | "smug"
  | "exasperated";

export interface ProsodySliders {
  /** Energy override [0.5, 1.5], default 1.0 */
  readonly energy?: number;
  /** Sarcasm override [0.5, 1.5], default 1.0 */
  readonly sarcasm?: number;
  /** Chaos override [0.5, 1.5], default 1.0 */
  readonly chaos?: number;
}

export interface PiperEngineHint {
  readonly voice?: string;
  /** Phoneme duration scale (>1.0 is slower; reciprocal of Kokoro speed). */
  readonly lengthScale: number;
  /** Phoneme pitch/spectral variance clamped to [0.35, 0.78] for consonant clarity. */
  readonly noiseScale: number;
  /** Stochastic phoneme duration variance clamped to [0.40, 0.90]. */
  readonly noiseW: number;
  /** Inter-sentence silence in seconds [0.0, 2.0]. */
  readonly sentenceSilenceSec: number;
}

export interface KokoroEngineHint {
  readonly voice: string;
  readonly speed: number;
}

export interface ChatterboxEngineHint {
  readonly exaggeration: number;
  readonly cfgWeight: number;
  readonly paralinguisticTag?: string;
}

export interface ProsodyEngineHints {
  readonly piper?: PiperEngineHint;
  readonly kokoro?: KokoroEngineHint;
  readonly chatterbox?: ChatterboxEngineHint;
}

export interface ProsodyEnvelope {
  /** Normalized speaking rate multiplier (0.5 - 2.0; >1.0 is faster). Reciprocal of VITS length_scale. */
  readonly rateMultiplier: number;
  /** Optional punchline rate override for setup -> punchline contrast (0.5 - 2.0). */
  readonly punchlineRateMultiplier?: number;
  /** Target mean F0 shift in semitones (-4.0 to +4.0; negative for English deadpan/sarcasm, 0 for tonal zh). */
  readonly pitchShiftSemitones?: number;
  /** Pitch/duration contour variability (0.0 flat deadpan -> 1.0 high-variance chaotic). */
  readonly contourVariance?: number;
  /** Pre-punchline suspension pause in ms (clamped 0 - 2000 ms per SHIP_LIMITS). */
  readonly prePunchBeatMs?: number;
  /** Clamped user slider overrides from sensor-humor. */
  readonly sliders?: ProsodySliders;
  /** Lossless backend-specific synthesis hints. */
  readonly engineHints?: ProsodyEngineHints;
}

export interface ComedicVoiceDirective {
  readonly schemaVersion: typeof COMEDIC_VOICE_DIRECTIVE_SCHEMA;
  readonly mood: HumorMood;
  /** Clean markup-free transcript for fallback rendering and spoken-content verification. */
  readonly plainText: string;
  /** SSML-lite and {emotion}-annotated script pre-validated against SHIP_LIMITS. */
  readonly ssmlLiteText: string;
  /** Covert internal reaction routed to voice_inner_monologue when --ambient is enabled. */
  readonly subtext?: string;
  readonly actingCue?: string;
  readonly deliveryBeat?: string;
  /** Optional SFX toggle recommended by comedic technique (e.g. false for understatement). */
  readonly sfx?: boolean;
  readonly prosody: ProsodyEnvelope;
}

export interface MoodAcousticProfile {
  readonly mood: HumorMood;
  readonly kokoroVoice: string;
  readonly kokoroFallbackVoice: string;
  readonly baseSpeed: number;
  readonly setupSpeed: number;
  readonly punchlineSpeed: number;
  readonly pitchShiftSemitones: number;
  readonly contourVariance: number;
  readonly prePunchBeatMs: number;
  readonly emotionSpan: PublicEmotionSpan;
  readonly piper: Required<PiperEngineHint>;
  readonly chatterbox: ChatterboxEngineHint;
}
