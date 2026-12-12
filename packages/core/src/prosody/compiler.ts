/**
 * Cross-engine prosody compiler, reciprocal VITS <-> Kokoro rate math,
 * tonal-language adaptation (EMNLP 2026), and untrusted markup escaping.
 */

import { LIMITS, SHIP_LIMITS, LimitError } from "../limits.js";
import { CHUNK_LIMITS } from "../chunking/limits.js";
import {
  COMEDIC_VOICE_DIRECTIVE_SCHEMA,
  HUMOR_MOODS,
  type ComedicVoiceDirective,
  type HumorMood,
  type MoodAcousticProfile,
  type PiperEngineHint,
  type ProsodyEnvelope,
} from "./types.js";

/** Empirical Piper VITS stability bounds — prevents swallowed liquid consonants at extreme sliders. */
export const PIPER_SCALE_LIMITS = {
  minLengthScale: 0.5,
  maxLengthScale: 2.0,
  minNoiseScale: 0.35,
  maxNoiseScale: 0.78,
  minNoiseW: 0.40,
  maxNoiseW: 0.90,
  minSentenceSilenceSec: 0.0,
  maxSentenceSilenceSec: 2.0,
} as const;

const HUMOR_MOOD_SET: ReadonlySet<string> = new Set(HUMOR_MOODS);

export function isHumorMood(value: string): value is HumorMood {
  return HUMOR_MOOD_SET.has(value);
}

/**
 * Modeled cross-engine acoustic parameter matrix across all 6 comedic moods.
 * Note: baseSpeed === round3(1 / piper.lengthScale) so Kokoro and Piper VITS keep identical tempo polarity.
 */
export const MOOD_ACOUSTIC_PROFILES: Readonly<Record<HumorMood, MoodAcousticProfile>> = Object.freeze({
  dry: {
    mood: "dry",
    kokoroVoice: "bm_george",
    kokoroFallbackVoice: "bm_fable",
    baseSpeed: 0.909,
    setupSpeed: 0.94,
    punchlineSpeed: 0.88,
    pitchShiftSemitones: -2.0,
    contourVariance: 0.22,
    prePunchBeatMs: 550,
    emotionSpan: "deadpan",
    piper: {
      voice: "en_GB-alan-medium",
      lengthScale: 1.10,
      noiseScale: 0.45,
      noiseW: 0.50,
      sentenceSilenceSec: 0.35,
    },
    chatterbox: { exaggeration: 0.25, cfgWeight: 0.35, paralinguisticTag: "[clear throat]" },
  },
  roast: {
    mood: "roast",
    kokoroVoice: "am_fenrir",
    kokoroFallbackVoice: "am_puck",
    baseSpeed: 1.02,
    setupSpeed: 1.02,
    punchlineSpeed: 0.92,
    pitchShiftSemitones: -1.5,
    contourVariance: 0.52,
    prePunchBeatMs: 420,
    emotionSpan: "sarcastic",
    piper: {
      voice: "en_US-ryan-high",
      lengthScale: 0.98,
      noiseScale: 0.70,
      noiseW: 0.82,
      sentenceSilenceSec: 0.25,
    },
    chatterbox: { exaggeration: 0.68, cfgWeight: 0.35, paralinguisticTag: "[chuckle]" },
  },
  chaotic: {
    mood: "chaotic",
    kokoroVoice: "af_bella",
    kokoroFallbackVoice: "af_nicole",
    baseSpeed: 1.22,
    setupSpeed: 1.18,
    punchlineSpeed: 1.28,
    pitchShiftSemitones: 1.5,
    contourVariance: 0.88,
    prePunchBeatMs: 180,
    emotionSpan: "manic",
    piper: {
      voice: "en_US-lessac-high",
      lengthScale: 0.82,
      noiseScale: 0.78,
      noiseW: 0.90,
      sentenceSilenceSec: 0.18,
    },
    chatterbox: { exaggeration: 0.85, cfgWeight: 0.55, paralinguisticTag: "[gasp]" },
  },
  cheeky: {
    mood: "cheeky",
    kokoroVoice: "bf_emma",
    kokoroFallbackVoice: "bf_isabella",
    baseSpeed: 1.053,
    setupSpeed: 1.05,
    punchlineSpeed: 0.96,
    pitchShiftSemitones: 1.0,
    contourVariance: 0.62,
    prePunchBeatMs: 350,
    emotionSpan: "smug",
    piper: {
      voice: "en_GB-cori-high",
      lengthScale: 0.95,
      noiseScale: 0.72,
      noiseW: 0.84,
      sentenceSilenceSec: 0.22,
    },
    chatterbox: { exaggeration: 0.62, cfgWeight: 0.42, paralinguisticTag: "[chuckle]" },
  },
  cynic: {
    mood: "cynic",
    kokoroVoice: "am_michael",
    kokoroFallbackVoice: "bm_fable",
    baseSpeed: 0.862,
    setupSpeed: 0.90,
    punchlineSpeed: 0.84,
    pitchShiftSemitones: -2.5,
    contourVariance: 0.18,
    prePunchBeatMs: 650,
    emotionSpan: "exasperated",
    piper: {
      voice: "en_US-norman-medium",
      lengthScale: 1.16,
      noiseScale: 0.48,
      noiseW: 0.55,
      sentenceSilenceSec: 0.45,
    },
    chatterbox: { exaggeration: 0.30, cfgWeight: 0.30, paralinguisticTag: "[sigh]" },
  },
  zoomer: {
    mood: "zoomer",
    kokoroVoice: "af_heart",
    kokoroFallbackVoice: "af_kore",
    baseSpeed: 1.19,
    setupSpeed: 1.22,
    punchlineSpeed: 1.08,
    pitchShiftSemitones: 1.2,
    contourVariance: 0.80,
    prePunchBeatMs: 240,
    emotionSpan: "manic",
    piper: {
      voice: "en_US-kristin-medium",
      lengthScale: 0.84,
      noiseScale: 0.75,
      noiseW: 0.88,
      sentenceSilenceSec: 0.15,
    },
    chatterbox: { exaggeration: 0.75, cfgWeight: 0.50, paralinguisticTag: "[laugh]" },
  },
});

/** Deterministic mood -> Kokoro voice ID registry. */
export const MOOD_TO_KOKORO_VOICE: Readonly<Record<HumorMood, string>> = Object.freeze({
  dry: MOOD_ACOUSTIC_PROFILES.dry.kokoroVoice,
  roast: MOOD_ACOUSTIC_PROFILES.roast.kokoroVoice,
  chaotic: MOOD_ACOUSTIC_PROFILES.chaotic.kokoroVoice,
  cheeky: MOOD_ACOUSTIC_PROFILES.cheeky.kokoroVoice,
  cynic: MOOD_ACOUSTIC_PROFILES.cynic.kokoroVoice,
  zoomer: MOOD_ACOUSTIC_PROFILES.zoomer.kokoroVoice,
});

/**
 * Exact Piper ONNX voice identifiers -> acoustic Kokoro counterparts.
 * Normalized in lowercase with hyphens or underscores accepted.
 */
export const PIPER_TO_KOKORO_FALLBACK: Readonly<Record<string, string>> = Object.freeze({
  "en_gb-alan-medium": "bm_george",
  "en_gb_alan_medium": "bm_george",
  "en_gb-alba-medium": "bf_isabella",
  "en_gb_alba_medium": "bf_isabella",
  "en_gb-cori-high": "bf_emma",
  "en_gb_cori_high": "bf_emma",
  "en_gb-cori-medium": "bf_emma",
  "en_gb_cori_medium": "bf_emma",
  "en_gb-jenny_dioco-medium": "bf_lily",
  "en_gb_jenny_dioco_medium": "bf_lily",
  "en_gb-northern_english_male-medium": "bm_daniel",
  "en_gb_northern_english_male_medium": "bm_daniel",
  "en_us-ryan-high": "am_fenrir",
  "en_us_ryan_high": "am_fenrir",
  "en_us-ryan-medium": "am_michael",
  "en_us_ryan_medium": "am_michael",
  "en_us-norman-medium": "am_michael",
  "en_us_norman_medium": "am_michael",
  "en_us-hfc_male-medium": "am_michael",
  "en_us_hfc_male_medium": "am_michael",
  "en_us-lessac-high": "af_bella",
  "en_us_lessac_high": "af_bella",
  "en_us-lessac-medium": "af_bella",
  "en_us_lessac_medium": "af_bella",
  "en_us-ljspeech-high": "af_bella",
  "en_us_ljspeech_high": "af_bella",
  "en_us-kristin-medium": "af_heart",
  "en_us_kristin_medium": "af_heart",
  "en_us-hfc_female-medium": "af_heart",
  "en_us_hfc_female_medium": "af_heart",
  "en_us-bryce-medium": "am_puck",
  "en_us_bryce_medium": "am_puck",
  "en_us-joe-medium": "am_puck",
  "en_us_joe_medium": "am_puck",
  "en_us-john-medium": "am_puck",
  "en_us_john_medium": "am_puck",
  "en_us-sam-medium": "am_echo",
  "en_us_sam_medium": "am_echo",
  "en_us-reza_ibrahim-medium": "am_echo",
  "en_us_reza_ibrahim_medium": "am_echo",
  "en_us-kathleen-medium": "af_nicole",
  "en_us_kathleen_medium": "af_nicole",
  "en_us-amy-medium": "af_nova",
  "en_us_amy_medium": "af_nova",
  "en_us-libritts-high": "af_alloy",
  "en_us_libritts_high": "af_alloy",
  "en_us-libritts_r-medium": "af_alloy",
  "en_us_libritts_r_medium": "af_alloy",
});

/**
 * Resolve a Piper ONNX voice identifier (e.g. `en_GB-alan-medium` or generic `en_US-*`)
 * to an approved Kokoro voice ID, or return null if not a Piper identifier.
 */
export function resolvePiperToKokoro(voiceId: string): string | null {
  const lower = voiceId.trim().toLowerCase();
  if (PIPER_TO_KOKORO_FALLBACK[lower]) {
    return PIPER_TO_KOKORO_FALLBACK[lower];
  }
  // Pattern fallback for arbitrary Piper ONNX checkpoints (`en_US-<speaker>-<quality>`, `en_GB-...`, etc.)
  if (/^en[-_]gb[-_][a-z0-9_-]+(?:-(?:low|medium|high|x_low))?$/.test(lower)) {
    return "bm_george";
  }
  if (/^en[-_]us[-_][a-z0-9_-]+(?:-(?:low|medium|high|x_low))?$/.test(lower)) {
    return "af_heart";
  }
  if (/^ja[-_]jp[-_][a-z0-9_-]+$/.test(lower)) return "jf_alpha";
  if (/^zh[-_]cn[-_][a-z0-9_-]+$/.test(lower)) return "zf_xiaobei";
  if (/^es[-_](?:es|mx)[-_][a-z0-9_-]+$/.test(lower)) return "ef_dora";
  if (/^fr[-_]fr[-_][a-z0-9_-]+$/.test(lower)) return "ff_siwis";
  if (/^it[-_]it[-_][a-z0-9_-]+$/.test(lower)) return "if_sara";
  if (/^pt[-_]br[-_][a-z0-9_-]+$/.test(lower)) return "pf_dora";
  return null;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.min(max, Math.max(min, v));
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/**
 * Reciprocal VITS length_scale -> Kokoro speed conversion.
 * VITS length_scale > 1.0 slows phoneme duration; Kokoro speed > 1.0 accelerates speech.
 */
export function kokoroSpeedFromLengthScale(lengthScale: number): number {
  if (!Number.isFinite(lengthScale) || lengthScale <= 0) {
    return LIMITS.defaultSpeed;
  }
  return round3(clamp(1.0 / lengthScale, LIMITS.minSpeed, LIMITS.maxSpeed));
}

/** Reciprocal Kokoro speed -> VITS length_scale conversion. */
export function lengthScaleFromKokoroSpeed(speed: number): number {
  if (!Number.isFinite(speed) || speed <= 0) {
    return 1.0;
  }
  return round3(clamp(1.0 / speed, PIPER_SCALE_LIMITS.minLengthScale, PIPER_SCALE_LIMITS.maxLengthScale));
}

/** Clamp Piper VITS synthesis parameters to empirically stable consonant-clarity bounds. */
export function clampPiperScales(hint: Partial<PiperEngineHint>): PiperEngineHint {
  return {
    ...(hint.voice ? { voice: hint.voice } : {}),
    lengthScale: round3(
      clamp(hint.lengthScale ?? 1.0, PIPER_SCALE_LIMITS.minLengthScale, PIPER_SCALE_LIMITS.maxLengthScale),
    ),
    noiseScale: round3(
      clamp(hint.noiseScale ?? 0.667, PIPER_SCALE_LIMITS.minNoiseScale, PIPER_SCALE_LIMITS.maxNoiseScale),
    ),
    noiseW: round3(
      clamp(hint.noiseW ?? 0.80, PIPER_SCALE_LIMITS.minNoiseW, PIPER_SCALE_LIMITS.maxNoiseW),
    ),
    sentenceSilenceSec: round3(
      clamp(
        hint.sentenceSilenceSec ?? 0.25,
        PIPER_SCALE_LIMITS.minSentenceSilenceSec,
        PIPER_SCALE_LIMITS.maxSentenceSilenceSec,
      ),
    ),
  };
}

/**
 * Adapt prosody envelope for the resolved voice's language (EMNLP 2026 cross-linguistic finding).
 *
 * English sarcasm/deadpan lowers mean F0 (-1.5 to -2.5 st) and compresses F0 SD, whereas
 * Mandarin (`zh`: `zf_*` / `zm_*`) preserves lexical tones by keeping mean F0 shift at 0
 * and expressing comedic contrast through pause duration (`d = 0.80`) and contour peaks (`d = 0.74`).
 */
export function adaptProsodyForLanguage(
  prosody: ProsodyEnvelope,
  language: string,
): ProsodyEnvelope {
  const normLang = language.trim().toLowerCase();
  const baseRate = round3(clamp(prosody.rateMultiplier, LIMITS.minSpeed, LIMITS.maxSpeed));
  const punchRate = prosody.punchlineRateMultiplier !== undefined
    ? round3(clamp(prosody.punchlineRateMultiplier, LIMITS.minSpeed, LIMITS.maxSpeed))
    : undefined;
  const baseBeat = prosody.prePunchBeatMs !== undefined
    ? Math.round(clamp(prosody.prePunchBeatMs, 0, SHIP_LIMITS.maxBreakMs))
    : undefined;

  if (normLang.startsWith("zh")) {
    const zhBeat = baseBeat !== undefined
      ? Math.round(clamp(baseBeat * 1.12, 0, SHIP_LIMITS.maxBreakMs))
      : undefined;
    const zhContour = prosody.contourVariance !== undefined
      ? round3(clamp(Math.max(prosody.contourVariance, 0.45), 0, 1))
      : 0.55;
    return {
      ...prosody,
      rateMultiplier: baseRate,
      ...(punchRate !== undefined ? { punchlineRateMultiplier: punchRate } : {}),
      pitchShiftSemitones: 0,
      contourVariance: zhContour,
      ...(zhBeat !== undefined ? { prePunchBeatMs: zhBeat } : {}),
    };
  }

  return {
    ...prosody,
    rateMultiplier: baseRate,
    ...(punchRate !== undefined ? { punchlineRateMultiplier: punchRate } : {}),
    ...(prosody.pitchShiftSemitones !== undefined
      ? { pitchShiftSemitones: round3(clamp(prosody.pitchShiftSemitones, -4.0, 4.0)) }
      : {}),
    ...(prosody.contourVariance !== undefined
      ? { contourVariance: round3(clamp(prosody.contourVariance, 0, 1)) }
      : {}),
    ...(baseBeat !== undefined ? { prePunchBeatMs: baseBeat } : {}),
  };
}

/**
 * Compute speed-adjusted maxChunkChars so slow deadpan rates (< 0.92x) split clauses earlier
 * and never overflow fixed phoneme-token buckets in streaming Kokoro ONNX exports.
 */
export function chunkLimitForSpeed(
  speed: number,
  baseMaxChars: number = CHUNK_LIMITS.maxChunkChars,
): number {
  const safeSpeed = clamp(speed, LIMITS.minSpeed, LIMITS.maxSpeed);
  if (safeSpeed >= 0.95) return baseMaxChars;
  // Scale down proportionally for slow speech, keeping a practical floor of 160 chars.
  return Math.max(160, Math.floor(baseMaxChars * safeSpeed * 0.92));
}

export interface EscapeVoiceMarkupOptions {
  /** Encode `&`, `<`, `>` as XML entities for wrapping inside SSML-lite `<speak>`. Default: true. */
  readonly forSsml?: boolean;
  /** Collapse line breaks to single spaces to block `\nSpeaker:` dialogue injection. Default: false. */
  readonly singleLine?: boolean;
}

/**
 * Neutralize untrusted caller or raw LLM substrings before wrapping in SSML-lite, `{emotion}`,
 * `[sfx]`, or `Speaker:` dialogue scripts.
 *
 * - `{` / `}` and `[` / `]` become `(` / `)` so `{joy}` / `[ding]` / `[pause 2000ms]` cannot
 *   hijack emotion spans, SFX stitching, or dialogue cues, without producing spoken HTML entity noise.
 * - In SSML mode (default), `&`, `<`, `>` are XML-escaped so `<break time="2000ms"/>` is decoded back
 *   as harmless literal characters after SSML tag scanning.
 */
export function escapeVoiceMarkup(raw: string, options?: EscapeVoiceMarkupOptions): string {
  const forSsml = options?.forSsml ?? true;
  let out = raw;

  if (options?.singleLine) {
    out = out.replace(/[\r\n\u2028\u2029]+/g, " ");
  }

  // Neutralize emotion `{...}` and SFX/pause `[...]` control delimiters
  out = out
    .replace(/\{/g, "(")
    .replace(/\}/g, ")")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")");

  if (forSsml) {
    out = out
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  } else {
    out = out.replace(/[<>]/g, "");
  }

  return out;
}

/** Build a baseline ProsodyEnvelope from a HumorMood profile. */
export function buildMoodProsodyEnvelope(mood: HumorMood, speedOverride?: number): ProsodyEnvelope {
  const profile = MOOD_ACOUSTIC_PROFILES[mood];
  const rate = speedOverride !== undefined
    ? round3(clamp(speedOverride, LIMITS.minSpeed, LIMITS.maxSpeed))
    : profile.baseSpeed;
  return {
    rateMultiplier: rate,
    punchlineRateMultiplier: profile.punchlineSpeed,
    pitchShiftSemitones: profile.pitchShiftSemitones,
    contourVariance: profile.contourVariance,
    prePunchBeatMs: profile.prePunchBeatMs,
    engineHints: {
      piper: { ...profile.piper, lengthScale: lengthScaleFromKokoroSpeed(rate) },
      kokoro: { voice: profile.kokoroVoice, speed: rate },
      chatterbox: { ...profile.chatterbox },
    },
  };
}

/** Validate an incoming ComedicVoiceDirective v2 object against SHIP_LIMITS and rate bounds. */
export function validateComedicVoiceDirective(raw: unknown): ComedicVoiceDirective {
  const directive = raw as ComedicVoiceDirective | undefined | null;
  if (!directive || typeof directive !== "object" || directive.schemaVersion !== COMEDIC_VOICE_DIRECTIVE_SCHEMA) {
    throw new LimitError(
      `Unsupported directive schemaVersion "${String((directive as unknown as Record<string, unknown>)?.schemaVersion)}"; expected "${COMEDIC_VOICE_DIRECTIVE_SCHEMA}"`,
      "VALIDATION_FAILED",
    );
  }
  if (!isHumorMood(directive.mood)) {
    throw new LimitError(`Invalid directive mood "${String(directive.mood)}"`, "VALIDATION_FAILED");
  }
  const plainText = typeof directive.plainText === "string" ? directive.plainText.trim() : "";
  if (!plainText) {
    throw new LimitError("Directive plainText must not be empty", "TEXT_EMPTY");
  }
  if (plainText.length > LIMITS.maxTextLength) {
    throw new LimitError(
      `Directive plainText exceeds ${LIMITS.maxTextLength} characters`,
      "TEXT_TOO_LONG",
    );
  }
  const ssmlLiteText = (typeof directive.ssmlLiteText === "string" ? directive.ssmlLiteText.trim() : "") || plainText;
  if (ssmlLiteText.length > SHIP_LIMITS.maxTotalChars * 2) {
    throw new LimitError("Directive ssmlLiteText exceeds maximum safe payload length", "TEXT_TOO_LONG");
  }

  const p = directive.prosody;
  if (!p || typeof p !== "object" || typeof p.rateMultiplier !== "number") {
    throw new LimitError("Directive prosody.rateMultiplier is required", "VALIDATION_FAILED");
  }
  const rateMultiplier = round3(clamp(p.rateMultiplier, LIMITS.minSpeed, LIMITS.maxSpeed));
  const punchlineRateMultiplier = p.punchlineRateMultiplier !== undefined
    ? round3(clamp(p.punchlineRateMultiplier, LIMITS.minSpeed, LIMITS.maxSpeed))
    : undefined;
  const prePunchBeatMs = p.prePunchBeatMs !== undefined
    ? Math.round(clamp(p.prePunchBeatMs, 0, SHIP_LIMITS.maxBreakMs))
    : undefined;
  const pitchShiftSemitones = p.pitchShiftSemitones !== undefined
    ? round3(clamp(p.pitchShiftSemitones, -4.0, 4.0))
    : undefined;
  const contourVariance = p.contourVariance !== undefined
    ? round3(clamp(p.contourVariance, 0, 1))
    : undefined;

  const piperHint = p.engineHints?.piper ? clampPiperScales(p.engineHints.piper) : undefined;
  const kokoroHint = p.engineHints?.kokoro
    ? {
        voice: p.engineHints.kokoro.voice,
        speed: round3(clamp(p.engineHints.kokoro.speed, LIMITS.minSpeed, LIMITS.maxSpeed)),
      }
    : undefined;

  return {
    ...directive,
    plainText,
    ssmlLiteText,
    prosody: {
      ...p,
      rateMultiplier,
      ...(punchlineRateMultiplier !== undefined ? { punchlineRateMultiplier } : {}),
      ...(prePunchBeatMs !== undefined ? { prePunchBeatMs } : {}),
      ...(pitchShiftSemitones !== undefined ? { pitchShiftSemitones } : {}),
      ...(contourVariance !== undefined ? { contourVariance } : {}),
      ...(p.engineHints
        ? {
            engineHints: {
              ...p.engineHints,
              ...(piperHint ? { piper: piperHint } : {}),
              ...(kokoroHint ? { kokoro: kokoroHint } : {}),
            },
          }
        : {}),
    },
  };
}
