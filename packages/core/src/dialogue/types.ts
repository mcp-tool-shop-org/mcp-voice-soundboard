/** Dialogue types — multi-speaker script parsing and casting. */

import type { HumorMood } from "../prosody/types.js";
import type { JazzVocalArchetype } from "../prosody/musical-types.js";

export interface DialogueLine {
  readonly type: "line";
  readonly speaker: string;
  readonly text: string;
  readonly voiceId: string;
  readonly mood?: HumorMood;
  readonly archetype?: JazzVocalArchetype;
}

export interface DialoguePause {
  readonly type: "pause";
  readonly durationMs: number;
}

export type DialogueCue = DialogueLine | DialoguePause;

export interface CueSheet {
  /** Ordered cues (lines and pauses). */
  readonly cues: readonly DialogueCue[];
  /** Speaker → voice mapping used. */
  readonly cast: ReadonlyMap<string, string>;
  /** Speaker → humor mood mapping when configured. */
  readonly speakerMoods?: ReadonlyMap<string, HumorMood>;
  /** Unique speakers found in the script. */
  readonly speakers: readonly string[];
  /** Parse warnings. */
  readonly warnings: readonly DialogueWarning[];
}

export interface DialogueWarning {
  readonly code: string;
  readonly message: string;
}

export interface DialogueSpeakerCast {
  readonly voice?: string;
  readonly mood?: HumorMood;
  readonly archetype?: JazzVocalArchetype;
}

/** Explicit speaker → voice/preset/mood or structured cast entry. */
export type CastEntry = string | DialogueSpeakerCast;
export type CastMap = Record<string, CastEntry>;
