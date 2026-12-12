/** Conservative limits for synthesis requests. */

export const LIMITS = {
  /** Maximum text length in characters. */
  maxTextLength: 12_000,
  /** Maximum speed multiplier. */
  maxSpeed: 2.0,
  /** Minimum speed multiplier. */
  minSpeed: 0.5,
  /** Default speed multiplier. */
  defaultSpeed: 1.0,
} as const;

/** Consolidated ship-ready limits for the entire stack. */
export const SHIP_LIMITS = {
  /** Maximum total characters across all inputs. */
  maxTotalChars: 12_000,
  /** Maximum chunks per request. */
  maxChunks: 50,
  /** Maximum emotion spans per request. */
  maxSpans: 100,
  /** Maximum SSML element nodes. */
  maxSsmlNodes: 400,
  /** Maximum SFX events per text. */
  maxSfxEvents: 30,
  /** Maximum break duration in ms. */
  maxBreakMs: 2_000,
  /** Maximum cumulative break duration across an entire request in ms (prevents silent-WAV amplification). */
  maxTotalBreakMs: 10_000,
  /** Maximum concurrent synthesis requests. */
  maxConcurrentSynth: 1,
  /** Per-request timeout in ms. */
  requestTimeoutMs: 20_000,
  /** Per-chunk timeout in ms. */
  chunkTimeoutMs: 10_000,
  /** Health check timeout in ms. */
  healthTimeoutMs: 2_000,
} as const;

import { SoundboardError } from "./errors.js";

export class LimitError extends SoundboardError {
  readonly context?: Record<string, unknown>;

  constructor(
    message: string,
    code: string,
    context?: Record<string, unknown>,
  ) {
    super(code, message, "Reduce input size or adjust parameters");
    this.name = "LimitError";
    this.context = context;
  }
}

/** Validate text is non-empty and within length limits. */
export function validateText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new LimitError("Text must not be empty", "TEXT_EMPTY");
  }
  if (trimmed.length > LIMITS.maxTextLength) {
    throw new LimitError(
      `Text exceeds maximum length of ${LIMITS.maxTextLength} characters (got ${trimmed.length})`,
      "TEXT_TOO_LONG",
      { maxLength: LIMITS.maxTextLength, actualLength: trimmed.length },
    );
  }
  return trimmed;
}

/** Validate speed is within allowed range. */
export function validateSpeed(speed: number | undefined): number {
  if (speed === undefined) return LIMITS.defaultSpeed;
  if (speed < LIMITS.minSpeed || speed > LIMITS.maxSpeed) {
    throw new LimitError(
      `Speed must be between ${LIMITS.minSpeed} and ${LIMITS.maxSpeed} (got ${speed})`,
      "SPEED_OUT_OF_RANGE",
      { min: LIMITS.minSpeed, max: LIMITS.maxSpeed, actual: speed },
    );
  }
  return speed;
}
