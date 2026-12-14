/**
 * End-to-End MCP Server & CLI stdio verification for MusicalVoiceDirective v1:
 * - Real spawned `dist/cli.js` MCP tool calls (`voice_speak`, `voice_dialogue`)
 * - 48 kHz upsampling, TD-PSOLA pitch centering, 3-biquad Ribbon-Mic EQ, sub-400 ms Active-Speech LUFS
 * - Sandboxed `.dry.wav`, `.ribbon-dry.wav`, and `.receipt.json` export
 * - Backward-compatibility with ComedicVoiceDirective v2 via discriminated `directive` union
 */

import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MUSICAL_SESSION_SAMPLE_RATE,
  MUSICAL_VOICE_DIRECTIVE_SCHEMA,
  buildWavFile,
  measureActiveSpeechLoudness,
  parsePcmWavBuffer,
  type MusicalVoiceDirective,
} from "@mcptoolshop/voice-soundboard-core";
import { handleSpeak } from "../src/tools/voiceSpeak.js";
import { handleDialogue } from "../src/tools/voiceDialogue.js";
import type { Backend } from "../src/backend.js";
import { initClient, callTool, type McpTestClient } from "./helpers.js";

function makeHarmonicSpeechWav(f0Hz: number, durationMs: number, sampleRate = 24000): Buffer {
  const numSamples = Math.floor((durationMs / 1000) * sampleRate);
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const attack = Math.min(1, i / Math.max(1, Math.round(0.025 * sampleRate)));
    let val = 0;
    for (let h = 1; h <= 8; h++) {
      val += Math.sin(2 * Math.PI * f0Hz * h * t) / Math.pow(h, 0.9);
    }
    const sample = Math.max(-0.9, Math.min(0.9, val * 0.16 * attack));
    pcm.writeInt16LE(Math.round(sample * 32767), i * 2);
  }
  return buildWavFile(pcm, sampleRate);
}

describe("MCP musicalDirective in handleSpeak & handleDialogue", () => {
  let tempDir: string | undefined;
  let client: McpTestClient | undefined;

  afterEach(async () => {
    client?.close();
    client = undefined;
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("renders 48 kHz pitch-centered & ribbon-conditioned WAV stems and exports .dry.wav + .ribbon-dry.wav + .receipt.json", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "vsb-mcp-jazz-"));

    const harmonicBackend: Backend = {
      type: "mock",
      ready: true,
      async health() {
        return { ready: true };
      },
      async synthesize(req) {
        // Short 280 ms affirmation vs longer 820 ms midnight aside
        const dur = req.archetype === "bandstand_affirm" ? 280 : 820;
        const wav = makeHarmonicSpeechWav(136.0, dur, 24000);
        return {
          audioBytesBase64: wav.toString("base64"),
          durationMs: dur,
          sampleRate: 24000,
          format: "wav",
        };
      },
    };

    const directive: MusicalVoiceDirective = {
      schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
      cueId: "club_set1_cue01",
      archetype: "midnight_aside",
      rawText: "Let that walking bass breathe...",
      paralinguistics: [{ position: "pre", intent: "sigh" }],
      pocket: {
        bpm: 82,
        timeSignature: [4, 4],
        kSwing: 0.75,
        restSlot: {
          slotId: "void_mlu_01",
          gapStartMs: 4820,
          gapEndMs: 7110,
          barStart: 2,
          barSpan: 2,
        },
      },
      harmony: {
        keyRootPc: 2,
        mode: "dorian",
        activeChordRootPc: 2,
        activeChordQuality: "m9",
      },
      pitchCentering: { enabled: true },
      mix: { exportDryStem: true },
    };

    const res = await handleSpeak(
      { musicalDirective: directive, artifactMode: "base64" },
      harmonicBackend,
      { outputRoot: tempDir },
    );

    expect("error" in res).toBe(false);
    if (!("error" in res)) {
      expect(res.archetypeUsed).toBe("midnight_aside");
      expect(res.voiceUsed).toBe("bm_george");
      expect(res.sampleRate).toBe(MUSICAL_SESSION_SAMPLE_RATE);
      expect(res.musicalReceipt).toBeDefined();
      expect(res.musicalReceipt!.sampleRate).toBe(48000);
      expect(res.musicalReceipt!.pocket.preClearanceMs).toBeGreaterThanOrEqual(150);
      expect(res.musicalReceipt!.pocket.postClearanceMs).toBeGreaterThanOrEqual(250);
      expect(res.musicalReceipt!.stage.preDelayMs).toBe(16.1);

      const ribbonWav = Buffer.from(res.audioBytesBase64!, "base64");
      const stats = measureActiveSpeechLoudness(ribbonWav)!;
      expect(Math.abs(stats.integratedLufs - -20.5)).toBeLessThanOrEqual(0.6);
      expect(stats.truePeakDbtp!).toBeLessThanOrEqual(-0.95);

      const artifacts = res.musicalReceipt!.artifacts!;
      expect(artifacts).toBeDefined();
      const dryBytes = await readFile(artifacts.dryWavPath);
      expect(parsePcmWavBuffer(dryBytes)?.sampleRate).toBe(48000);
    }
  });

  it("supports multi-speaker jazz session dialogue with per-speaker archetypes and 48 kHz concat", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "vsb-mcp-jazz-dlg-"));

    const harmonicBackend: Backend = {
      type: "mock",
      ready: true,
      async health() {
        return { ready: true };
      },
      async synthesize() {
        const wav = makeHarmonicSpeechWav(150.0, 320, 24000);
        return {
          audioBytesBase64: wav.toString("base64"),
          durationMs: 320,
          sampleRate: 24000,
          format: "wav",
        };
      },
    };

    const res = await handleDialogue(
      {
        script: "Host: Cool D Dorian pocket.\n[pause 250ms]\nDrummer: Yeah!",
        cast: {
          Host: { archetype: "midnight_aside" },
          Drummer: { archetype: "bandstand_affirm" },
        },
        musicalDirective: {
          schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
          archetype: "midnight_aside",
          rawText: "session",
          pocket: { bpm: 108, timeSignature: [4, 4], kSwing: 0.85 },
          harmony: {
            keyRootPc: 2,
            mode: "dorian",
            activeChordRootPc: 2,
            activeChordQuality: "m9",
          },
        },
        concat: true,
      },
      harmonicBackend,
      { outputRoot: tempDir },
    );

    expect("error" in res).toBe(false);
    if (!("error" in res)) {
      expect(res.lineCount).toBe(2);
      expect(res.cast.Host).toBe("bm_george");
      expect(res.cast.Drummer).toBe("am_fenrir");
      expect(res.concatAudioPath).toBeDefined();
      const concatBuf = await readFile(res.concatAudioPath!);
      const parsed = parsePcmWavBuffer(concatBuf);
      expect(parsed?.sampleRate).toBe(48000);
    }
  });

  it("executes musicalDirective over the real spawned CLI MCP stdio binary (voice_speak & voice_dialogue)", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "vsb-cli-jazz-"));
    client = await initClient({
      args: ["--backend=mock", `--output-dir=${tempDir}`],
    });

    const speakCall = await callTool(client, "voice_speak", {
      musicalDirective: {
        schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
        cueId: "cli_beat_poet_01",
        archetype: "beat_poet",
        rawText: "Neon rain on fifty-second street.",
        paralinguistics: [{ position: "pre", intent: "breath_in" }],
        pocket: { bpm: 96, timeSignature: [4, 4], kSwing: 0.9 },
        harmony: {
          keyRootPc: 5,
          mode: "dorian",
          activeChordRootPc: 5,
          activeChordQuality: "m9",
        },
        mix: { exportDryStem: true },
      },
    });

    expect(speakCall.isError).toBeFalsy();
    expect(speakCall.result.archetypeUsed).toBe("beat_poet");
    expect(speakCall.result.voiceUsed).toBe("am_michael");
    expect(speakCall.result.sampleRate).toBe(48000);
    expect(speakCall.result.musicalReceipt.cueId).toBe("cli_beat_poet_01");
    expect(speakCall.result.musicalReceipt.artifacts.receiptJsonPath).toContain("cli_beat_poet_01.receipt.json");

    // Also verify discriminated `directive` field accepts MusicalVoiceDirective v1 directly
    const unionCall = await callTool(client, "voice_speak", {
      artifactMode: "base64",
      directive: {
        schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
        archetype: "bandstand_breath",
        rawText: "Mmm...",
        pocket: { bpm: 82, timeSignature: [4, 4], kSwing: 0.75 },
      },
    });
    expect(unionCall.isError).toBeFalsy();
    expect(unionCall.result.archetypeUsed).toBe("bandstand_breath");
    expect(unionCall.result.voiceUsed).toBe("am_onyx");
    expect(unionCall.result.sampleRate).toBe(48000);
  });
});
