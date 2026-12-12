/** voice_dialogue tool — synthesize multi-speaker dialogue with per-speaker mood, SFX, and optional concatenation. */

import {
  parseDialogue,
  errorResponse,
  fromError,
  defaultOutputRoot,
  resolveOutputDir,
  concatWavFiles,
  concatWavBase64,
  buildSilenceWav,
  type ArtifactMode,
  type CastMap,
  type ChunkArtifact,
  type HumorMood,
} from "@mcptoolshop/voice-soundboard-core";
import type { Backend } from "../backend.js";
import { handleSpeak } from "./voiceSpeak.js";

export interface DialogueArgs {
  script: string;
  cast?: CastMap;
  mood?: HumorMood;
  sfx?: boolean;
  speed?: number;
  concat?: boolean;
  debug?: boolean;
  artifactMode?: string;
  outputDir?: string;
}

export interface DialogueDefaults {
  defaultArtifactMode?: ArtifactMode;
  outputRoot?: string;
}

export interface DialogueLineResult {
  readonly speaker: string;
  readonly voiceId: string;
  readonly mood?: HumorMood;
  readonly text: string;
  readonly audioPath?: string;
  readonly audioBytesBase64?: string;
  readonly durationMs: number;
}

export interface DialoguePauseResult {
  readonly type: "pause";
  readonly durationMs: number;
}

export interface DialogueResponse {
  readonly lineCount: number;
  readonly speakers: readonly string[];
  readonly cast: Record<string, string>;
  readonly artifacts: readonly (DialogueLineResult | DialoguePauseResult)[];
  readonly totalDurationMs: number;
  readonly concatAudioPath?: string;
  readonly concatAudioBytesBase64?: string;
  readonly cueSheet?: readonly Record<string, unknown>[];
  readonly warnings?: readonly Record<string, unknown>[];
}

export async function handleDialogue(
  args: DialogueArgs,
  backend: Backend,
  defaults?: DialogueDefaults,
): Promise<DialogueResponse | ReturnType<typeof errorResponse>> {
  let cueSheet;
  try {
    cueSheet = parseDialogue(args.script, {
      cast: args.cast,
      defaultMood: args.mood,
    });
  } catch (e) {
    return fromError(e);
  }

  const artifactMode = (args.artifactMode as ArtifactMode)
    ?? defaults?.defaultArtifactMode
    ?? "path";

  let resolvedOutputDir: string | undefined;
  if (artifactMode !== "base64") {
    const root = defaults?.outputRoot ?? defaultOutputRoot();
    try {
      resolvedOutputDir = await resolveOutputDir(args.outputDir, root);
    } catch (e) {
      return fromError(e);
    }
  }

  if (!backend.ready) {
    return errorResponse("BACKEND_UNAVAILABLE", "Backend is not ready");
  }

  const artifacts: (DialogueLineResult | DialoguePauseResult)[] = [];
  const concatChunks: ChunkArtifact[] = [];
  let totalDurationMs = 0;

  for (const cue of cueSheet.cues) {
    if (cue.type === "pause") {
      artifacts.push({ type: "pause", durationMs: cue.durationMs });
      totalDurationMs += cue.durationMs;
      if (args.concat && cue.durationMs > 0) {
        const silence = buildSilenceWav(cue.durationMs, 24000);
        concatChunks.push({
          audioBytesBase64: silence.toString("base64"),
          durationMs: cue.durationMs,
          sampleRate: 24000,
          format: "wav",
        });
      }
      continue;
    }

    const lineResult = await handleSpeak(
      {
        text: cue.text,
        voice: cue.voiceId,
        mood: cue.mood ?? args.mood,
        speed: args.speed,
        sfx: args.sfx,
        artifactMode,
        outputDir: args.outputDir,
      },
      backend,
      defaults,
    );

    if ("error" in lineResult && lineResult.error === true) {
      return lineResult;
    }

    const speakRes = lineResult as Exclude<typeof lineResult, { error: true }>;
    const lineDuration = speakRes.durationMs ?? 0;

    artifacts.push({
      speaker: cue.speaker,
      voiceId: cue.voiceId,
      ...(cue.mood ? { mood: cue.mood } : {}),
      text: cue.text,
      audioPath: speakRes.audioPath,
      audioBytesBase64: speakRes.audioBytesBase64,
      durationMs: lineDuration,
    });
    totalDurationMs += lineDuration;

    if (args.concat) {
      concatChunks.push({
        audioPath: speakRes.audioPath,
        audioBytesBase64: speakRes.audioBytesBase64,
        durationMs: lineDuration,
        sampleRate: speakRes.sampleRate ?? 24000,
        format: speakRes.format,
      });
    }
  }

  const castObj: Record<string, string> = {};
  for (const [speaker, voice] of cueSheet.cast) {
    castObj[speaker] = voice;
  }

  const lineCount = cueSheet.cues.filter((c) => c.type === "line").length;

  let concatAudioPath: string | undefined;
  let concatAudioBytesBase64: string | undefined;
  if (args.concat && concatChunks.length > 0) {
    if (artifactMode === "base64") {
      const merged = await concatWavBase64(concatChunks);
      concatAudioBytesBase64 = merged.base64;
    } else if (resolvedOutputDir) {
      const merged = await concatWavFiles(concatChunks, resolvedOutputDir);
      concatAudioPath = merged.path;
    }
  }

  const response: DialogueResponse = {
    lineCount,
    speakers: cueSheet.speakers,
    cast: castObj,
    artifacts,
    totalDurationMs,
    ...(concatAudioPath ? { concatAudioPath } : {}),
    ...(concatAudioBytesBase64 ? { concatAudioBytesBase64 } : {}),
  };

  if (args.debug) {
    (response as unknown as Record<string, unknown>).cueSheet = cueSheet.cues.map((c) => {
      if (c.type === "pause") return { type: "pause", durationMs: c.durationMs };
      return {
        type: "line",
        speaker: c.speaker,
        voiceId: c.voiceId,
        ...(c.mood ? { mood: c.mood } : {}),
        text: c.text,
      };
    });
    if (cueSheet.warnings.length > 0) {
      (response as unknown as Record<string, unknown>).warnings = cueSheet.warnings;
    }
  }

  return response;
}
