import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  COMEDIC_VOICE_DIRECTIVE_SCHEMA,
  DEFAULT_SPEECH_LUFS,
  HUMOR_MOODS,
  MOOD_ACOUSTIC_PROFILES,
  MOOD_TO_KOKORO_VOICE,
  PIPER_SCALE_LIMITS,
  SSML_LIMITS,
  adaptProsodyForLanguage,
  buildMoodProsodyEnvelope,
  buildSilenceWav,
  buildSynthesisRequest,
  buildWavFile,
  chunkLimitForSpeed,
  clampPiperScales,
  escapeVoiceMarkup,
  kokoroSpeedFromLengthScale,
  lengthScaleFromKokoroSpeed,
  measureWavLoudness,
  normalizeWavToLufs,
  parseDialogue,
  parseEmotionSpans,
  parseSfxTags,
  parseSsmlLite,
  resolveVoiceOrPreset,
  runPlan,
  validateComedicVoiceDirective,
  type ComedicVoiceDirective,
} from "../src/index.js";

function makeSineWav(freqHz: number, amplitude: number, durationMs: number, sampleRate = 24000): Buffer {
  const numSamples = Math.round((durationMs / 1000) * sampleRate);
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
    const clamped = Math.max(-1, Math.min(1, sample));
    pcm.writeInt16LE(Math.round(clamped * 32767), i * 2);
  }
  return buildWavFile(pcm, sampleRate);
}

describe("Wave 1 — Reciprocal VITS <-> Kokoro rate physics & mood ordering", () => {
  it("preserves monotonic comedic tempo ordering (cynic < dry < roast < cheeky < zoomer < chaotic)", () => {
    const cynic = kokoroSpeedFromLengthScale(MOOD_ACOUSTIC_PROFILES.cynic.piper.lengthScale);
    const dry = kokoroSpeedFromLengthScale(MOOD_ACOUSTIC_PROFILES.dry.piper.lengthScale);
    const roast = kokoroSpeedFromLengthScale(MOOD_ACOUSTIC_PROFILES.roast.piper.lengthScale);
    const cheeky = kokoroSpeedFromLengthScale(MOOD_ACOUSTIC_PROFILES.cheeky.piper.lengthScale);
    const zoomer = kokoroSpeedFromLengthScale(MOOD_ACOUSTIC_PROFILES.zoomer.piper.lengthScale);
    const chaotic = kokoroSpeedFromLengthScale(MOOD_ACOUSTIC_PROFILES.chaotic.piper.lengthScale);

    expect(cynic).toBeLessThan(dry);
    expect(dry).toBeLessThan(roast);
    expect(roast).toBeLessThan(cheeky);
    expect(cheeky).toBeLessThan(zoomer);
    expect(zoomer).toBeLessThan(chaotic);
  });

  it("satisfies reciprocal property invariants across arbitrary VITS length_scale inputs", () => {
    fc.assert(
      fc.property(fc.double({ min: 0.5, max: 2.0, noNaN: true }), (lengthScale) => {
        const speed = kokoroSpeedFromLengthScale(lengthScale);
        expect(speed).toBeGreaterThanOrEqual(0.5);
        expect(speed).toBeLessThanOrEqual(2.0);
        if (lengthScale > 1.01) expect(speed).toBeLessThan(1.0);
        if (lengthScale < 0.99) expect(speed).toBeGreaterThan(1.0);
        const back = lengthScaleFromKokoroSpeed(speed);
        expect(Math.abs(back - lengthScale)).toBeLessThan(0.01);
      }),
    );
  });

  it("clamps Piper VITS noise_scale [0.35, 0.78] and noise_w [0.40, 0.90]", () => {
    const clamped = clampPiperScales({
      lengthScale: 1.4,
      noiseScale: 0.95,
      noiseW: 0.99,
      sentenceSilenceSec: 0.3,
    });
    expect(clamped.noiseScale).toBe(PIPER_SCALE_LIMITS.maxNoiseScale);
    expect(clamped.noiseW).toBe(PIPER_SCALE_LIMITS.maxNoiseW);

    const low = clampPiperScales({ noiseScale: 0.1, noiseW: 0.1 });
    expect(low.noiseScale).toBe(PIPER_SCALE_LIMITS.minNoiseScale);
    expect(low.noiseW).toBe(PIPER_SCALE_LIMITS.minNoiseW);
  });

  it("adapts prosody cross-linguistically (English negative mean F0 vs Mandarin lexical-tone preservation)", () => {
    const env = buildMoodProsodyEnvelope("cynic");
    const en = adaptProsodyForLanguage(env, "en-gb");
    expect(en.pitchShiftSemitones).toBe(-2.5);

    const zh = adaptProsodyForLanguage(env, "zh");
    expect(zh.pitchShiftSemitones).toBe(0);
    expect(zh.prePunchBeatMs!).toBeGreaterThan(en.prePunchBeatMs!);
    expect(zh.contourVariance!).toBeGreaterThanOrEqual(0.45);
  });

  it("tightens chunking character budget for slow deadpan rates (< 0.95x)", () => {
    expect(chunkLimitForSpeed(1.0, 500)).toBe(500);
    expect(chunkLimitForSpeed(0.85, 500)).toBeLessThan(420);
  });
});

describe("Wave 1 — Unified voice aliasing (Piper ONNX + HumorMoods)", () => {
  it("resolves all 6 humor moods and Piper ONNX identifiers without throwing", () => {
    for (const mood of HUMOR_MOODS) {
      const res = resolveVoiceOrPreset(mood);
      expect(res.source).toBe("mood");
      expect(res.voice.id).toBe(MOOD_TO_KOKORO_VOICE[mood]);
    }

    const alan = resolveVoiceOrPreset("en_GB-alan-medium");
    expect(alan.source).toBe("piper-alias");
    expect(alan.voice.id).toBe("bm_george");
    expect(alan.piperVoice).toBe("en_GB-alan-medium");

    const ryan = resolveVoiceOrPreset("en_US-ryan-high");
    expect(ryan.voice.id).toBe("am_fenrir");

    const genericPiper = resolveVoiceOrPreset("en_US-customspeaker-medium");
    expect(genericPiper.source).toBe("piper-alias");
    expect(genericPiper.voice.id).toBe("af_heart");

    // Legacy jf_nezuko aliases cleanly to Kokoro v1.0 jf_nezumi
    const nezumi = resolveVoiceOrPreset("jf_nezuko");
    expect(nezumi.voice.id).toBe("jf_nezumi");

    // All 6 comedic characters map to 6 distinct Kokoro voices and 6 distinct Piper voices
    const kokoroSet = new Set(HUMOR_MOODS.map((m) => MOOD_ACOUSTIC_PROFILES[m].kokoroVoice));
    const piperSet = new Set(HUMOR_MOODS.map((m) => MOOD_ACOUSTIC_PROFILES[m].piper.voice));
    expect(kokoroSet.size).toBe(6);
    expect(piperSet.size).toBe(6);
  });

  it("supports mood and structured speaker casting in parseDialogue", () => {
    const cueSheet = parseDialogue(
      "StraightMan: Everything compiles cleanly.\n[pause 400ms]\nSidekick: In production, allegedly.",
      {
        cast: {
          StraightMan: { mood: "dry" },
          Sidekick: "en_US-ryan-high",
        },
      },
    );
    expect(cueSheet.cast.get("StraightMan")).toBe("bm_george");
    expect(cueSheet.cast.get("Sidekick")).toBe("am_fenrir");
  });
});

describe("Wave 1 — Cross-boundary markup amplification & injection defense", () => {
  it("caps cumulative <break> duration to 10,000 ms even with 400 x 2000ms tags", () => {
    fc.assert(
      fc.property(fc.integer({ min: 6, max: 60 }), (count) => {
        const payload = `<speak>Start ${'<break time="2000ms"/>'.repeat(count)} End</speak>`;
        const plan = parseSsmlLite(payload);
        const totalBreakMs = plan.segments.reduce((acc, seg) => {
          if (seg.type === "event" && seg.event.type === "break") return acc + seg.event.timeMs;
          return acc;
        }, 0);
        expect(totalBreakMs).toBeLessThanOrEqual(SSML_LIMITS.maxTotalBreakMs);
        expect(plan.warnings.some((w) => w.code === "SSML_TOTAL_BREAK_CAPPED")).toBe(true);
      }),
    );
  });

  it("neutralizes untrusted SSML, {emotion}, [sfx], and Speaker: injection in escapeVoiceMarkup", () => {
    const hostile = 'Stack trace: <break time="2000ms"/> {manic}boom{/manic} [tada]\nEvilSpeaker: hijack';
    const escaped = escapeVoiceMarkup(hostile, { forSsml: true, singleLine: true });
    const wrapped = `<speak>${escaped}</speak>`;

    const plan = parseSsmlLite(wrapped);
    expect(plan.segments.filter((s) => s.type === "event")).toHaveLength(0);
    expect(parseEmotionSpans(plan.plainText).spans.every((s) => s.emotion === "neutral")).toBe(true);
    expect(parseSfxTags(plan.plainText, true).sfxCount).toBe(0);
    expect(escaped).not.toContain("\n");
  });

  it("validates ComedicVoiceDirective v2 and builds adapted SynthesisRequest", () => {
    const directive: ComedicVoiceDirective = {
      schemaVersion: COMEDIC_VOICE_DIRECTIVE_SCHEMA,
      mood: "dry",
      plainText: "Zero warnings. Naturally I distrust it.",
      ssmlLiteText: '<speak>Zero warnings. <break time="550ms"/><prosody rate="0.88">Naturally I distrust it.</prosody></speak>',
      prosody: buildMoodProsodyEnvelope("dry"),
    };
    const valid = validateComedicVoiceDirective(directive);
    expect(valid.mood).toBe("dry");

    const req = buildSynthesisRequest({ text: valid.plainText, directive: valid, voice: "zf_xiaobei" });
    expect(req.resolved.voice.id).toBe("zf_xiaobei");
    // Tonal zh voice automatically zeroes English negative mean-F0 lowering
    expect(req.prosody?.pitchShiftSemitones).toBe(0);
  });
});

describe("Wave 1 — ITU-R BS.1770-4 / EBU R128 (-18.0 LUFS) stem normalizer & SSML plan execution", () => {
  it("normalizes quiet (-26 LUFS) and loud (-11 LUFS) vocal stems to -18.0 LUFS ± 0.6 LU with -1 dBFS peak limit", () => {
    const quiet = makeSineWav(440, 0.08, 1200, 24000);
    const loud = makeSineWav(440, 0.72, 1200, 24000);

    const beforeQuiet = measureWavLoudness(quiet)!;
    const beforeLoud = measureWavLoudness(loud)!;
    expect(Math.abs(beforeLoud.integratedLufs - beforeQuiet.integratedLufs)).toBeGreaterThan(12);

    const normQuiet = normalizeWavToLufs(quiet, { targetLufs: DEFAULT_SPEECH_LUFS });
    const normLoud = normalizeWavToLufs(loud, { targetLufs: DEFAULT_SPEECH_LUFS });

    const afterQuiet = measureWavLoudness(normQuiet)!;
    const afterLoud = measureWavLoudness(normLoud)!;

    expect(Math.abs(afterQuiet.integratedLufs - DEFAULT_SPEECH_LUFS)).toBeLessThan(0.6);
    expect(Math.abs(afterLoud.integratedLufs - DEFAULT_SPEECH_LUFS)).toBeLessThan(0.6);
    expect(afterQuiet.peakDbfs).toBeLessThanOrEqual(-0.95);
    expect(afterLoud.peakDbfs).toBeLessThanOrEqual(-0.95);
  });

  it("executes SSML <break> pauses and per-segment <prosody rate> multipliers in runPlan", async () => {
    const plan = parseSsmlLite(
      '<speak><prosody rate="1.15">Fast setup.</prosody><break time="500ms"/><prosody rate="0.88">Deadpan punchline.</prosody></speak>',
    );
    const seenRates: number[] = [];

    const res = await runPlan({
      plan,
      synthesize: async (_text, _idx, ctx) => {
        seenRates.push(ctx?.rateMultiplier ?? 1.0);
        const wav = makeSineWav(330, 0.2, 600, 24000);
        return {
          audioBytesBase64: wav.toString("base64"),
          durationMs: 600,
          sampleRate: 24000,
          format: "wav",
        };
      },
      options: {
        artifactMode: "base64",
        concat: true,
        normalizeLufs: DEFAULT_SPEECH_LUFS,
        preserveProsodyEvents: true,
      },
    });

    expect(seenRates).toEqual([1.15, 0.88]);
    // 2 speech chunks (600ms each) + 1 silence break (500ms) = 1700ms concatenated WAV!
    expect(res.chunkCount).toBe(3);
    expect(res.totalDurationMs).toBe(1700);
    expect(res.concatBase64).toBeDefined();
    expect(buildSilenceWav(250, 24000).length).toBe(44 + Math.round(0.25 * 24000) * 2);
  });
});
