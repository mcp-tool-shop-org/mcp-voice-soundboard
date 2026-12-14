/** Orchestrator types — multi-chunk synthesis pipeline. */

import type { SpeechPlan, SsmlWarning } from "../ssml/types.js";
import type { ChunkWarning } from "../chunking/types.js";
import type { ArtifactMode } from "../schemas.js";
import type { MusicalCueReceipt, MusicalVoiceDirective } from "../prosody/musical-types.js";

export interface PlanSegmentContext {
  /** Per-segment SSML `<prosody rate="...">` multiplier (1.0 when unmodified). */
  readonly rateMultiplier: number;
  /** Active SSML `<emphasis level="...">` hint. */
  readonly emphasisLevel?: "strong" | "moderate" | "reduced" | "none";
}

/** A function that synthesizes a single text chunk. */
export type SynthesizeFn = (
  text: string,
  chunkIndex: number,
  context?: PlanSegmentContext,
) => Promise<ChunkArtifact>;

/** Result from synthesizing a single chunk. */
export interface ChunkArtifact {
  readonly audioPath?: string;
  readonly audioBytesBase64?: string;
  readonly durationMs: number;
  readonly sampleRate: number;
  readonly format: string;
}

/** Options for running a speech plan. */
export interface RunPlanOptions {
  /** Artifact delivery mode. */
  readonly artifactMode: ArtifactMode;
  /** Whether to concatenate multi-chunk audio into a single file. */
  readonly concat?: boolean;
  /** Output directory for path-mode artifacts. */
  readonly outputDir?: string;
  /** Signal to abort remaining chunks. */
  readonly signal?: AbortSignal;
  /** Normalize synthesized WAV stems to target LUFS (e.g. -18.0) before concatenation. */
  readonly normalizeLufs?: number | false;
  /** Engage sub-500 ms Active-Speech 20 ms K-weighted VAD loudness gating when normalizing WAV chunks. */
  readonly activeSpeechLufsGate?: boolean;
  /** Execute SSML `<break>` silence buffers and per-segment `<prosody rate>` multipliers instead of flattening plainText. */
  readonly preserveProsodyEvents?: boolean;
  /** Optional MusicalVoiceDirective v1 post-concatenation 48 kHz stem conditioning configuration. */
  readonly musicalDirective?: MusicalVoiceDirective;
  /** Voice ID used for musical prosody conditioning metadata & cross-linguistic guards. */
  readonly voiceUsed?: string;
}

/** Full result of running a speech plan through the orchestrator. */
export interface SpeechResult {
  /** Individual chunk artifacts (omitted when concat=true). */
  readonly chunks: readonly ChunkArtifact[];
  /** Concatenated artifact (only present when concat=true and mode=path). */
  readonly concatPath?: string;
  /** Concatenated base64 (only present when concat=true and mode=base64). */
  readonly concatBase64?: string;
  /** Total duration across all chunks (ms). */
  readonly totalDurationMs: number;
  /** Number of chunks synthesized. */
  readonly chunkCount: number;
  /** Whether synthesis was interrupted. */
  readonly interrupted: boolean;
  /** All warnings from SSML parsing + chunking + synthesis. */
  readonly warnings: readonly (SsmlWarning | ChunkWarning | OrchestratorWarning)[];
  /** Optional cue receipt when `musicalDirective` conditioning is applied. */
  readonly musicalReceipt?: MusicalCueReceipt;
}

export interface OrchestratorWarning {
  readonly code: string;
  readonly message: string;
}
