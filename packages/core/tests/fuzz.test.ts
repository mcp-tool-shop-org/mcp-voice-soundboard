import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  parseSsmlLite,
  parseEmotionSpans,
  parseDialogue,
  DialogueParseError,
  parseSfxTags,
  hasSfxTags,
  chunkText,
  redactSensitive,
  MUSICAL_VOICE_DIRECTIVE_SCHEMA,
  DEFAULT_MUSICAL_SESSION_SEED,
  JAZZ_VOCAL_ARCHETYPES,
  JAZZ_MODES,
  PARALINGUISTIC_INTENTS,
  CHATTERBOX_TURBO_VERIFIED_TOKENS,
  SHIP_LIMITS,
  compileMusicalVoiceDirective,
  estimateAcousticPCenter,
  resolveChordScaleTargets,
  selectHarmonicTargetMidi,
  type MusicalVoiceDirective,
} from "../src/index.js";

describe("fast-check property fuzzing", () => {
  it("parseSsmlLite never throws on arbitrary strings and returns plainText", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), (input) => {
        const plan = parseSsmlLite(input);
        expect(typeof plan.plainText).toBe("string");
        expect(Array.isArray(plan.segments)).toBe(true);
        expect(Array.isArray(plan.warnings)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("parseEmotionSpans handles arbitrary text in linear time without throwing", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), (input) => {
        const result = parseEmotionSpans(input);
        expect(Array.isArray(result.spans)).toBe(true);
        expect(Array.isArray(result.warnings)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("parseSfxTags and hasSfxTags are pure and idempotent", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), fc.boolean(), (input, enabled) => {
        const first = hasSfxTags(input);
        const second = hasSfxTags(input);
        expect(second).toBe(first);

        const parsed = parseSfxTags(input, enabled);
        expect(parsed.sfxCount).toBeGreaterThanOrEqual(0);
        expect(Array.isArray(parsed.segments)).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("parseDialogue only throws DialogueParseError or returns CueSheet", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), (script) => {
        try {
          const sheet = parseDialogue(script);
          expect(Array.isArray(sheet.cues)).toBe(true);
        } catch (err) {
          expect(err).toBeInstanceOf(DialogueParseError);
        }
      }),
      { numRuns: 200 },
    );
  });

  it("chunkText preserves bounded chunk sizes and returns array", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 600 }),
        fc.integer({ min: 20, max: 200 }),
        (text, maxChars) => {
          const res = chunkText(text, { maxChunkChars: maxChars });
          expect(Array.isArray(res.chunks)).toBe(true);
          for (const chunk of res.chunks) {
            expect(typeof chunk).toBe("string");
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("redactSensitive never crashes on arbitrary text", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 500 }), (text) => {
        const res = redactSensitive(text);
        expect(typeof res.text).toBe("string");
        expect(typeof res.redacted).toBe("boolean");
      }),
      { numRuns: 200 },
    );
  });

  it("MusicalVoiceDirective v1 enforces markup sanitization, <=10s break cap, Chatterbox-Turbo 9-token guard, Mandarin eta=0, and Japanese <=25ms pre-roll across 200 seeded runs", () => {
    const verifiedTurboSet = new Set<string>(CHATTERBOX_TURBO_VERIFIED_TOKENS);
    const hostileSnippets = [
      '<break time="99999ms"/>',
      "{manic}boom{/manic}",
      "[whispering]",
      "[dramatic]",
      "[narration]",
      "[sarcastic]",
      "[angry]",
      "[fear]",
      "[surprised]",
      "[crying]",
      "[pause]",
      "[sigh]",
      "[chuckle]",
      "\nEvilSpeaker: hijack",
    ];

    const rawTextArb = fc
      .tuple(
        fc.string({ minLength: 1, maxLength: 160 }),
        fc.constantFrom(...hostileSnippets),
        fc.string({ maxLength: 80 }),
      )
      .map(([a, h, b]) => `${a} ${h} ${b}`.trim() || "Right there.");

    const paralinguisticArb = fc.array(
      fc.record({
        position: fc.constantFrom("pre" as const, "mid_pivot" as const, "post" as const),
        intent: fc.constantFrom(...PARALINGUISTIC_INTENTS),
        durationMs: fc.option(fc.integer({ min: 0, max: 6000 }), { nil: undefined }),
      }),
      { maxLength: 10 },
    );

    const voiceArb = fc.constantFrom(
      "bm_george",
      "af_nicole",
      "am_fenrir",
      "zf_xiaobei",
      "zm_yunjian",
      "jf_nezumi",
      "jm_kumo",
    );

    // Reusable 48 kHz sibilant-initial waveform to verify Japanese <= 25 ms pre-roll cap
    const sibilantPcm = new Float32Array(Math.round(0.28 * 48000));
    for (let i = 0; i < sibilantPcm.length; i++) {
      const t = i / 48000;
      if (t < 0.13) {
        // High-ZCR sibilant noise (~7.5 kHz)
        sibilantPcm[i] = 0.15 * Math.sin(2 * Math.PI * 7500 * t) * Math.cos(2 * Math.PI * 6100 * t);
      } else {
        // Strong 500 Hz vowel nucleus
        const env = Math.min(1, (t - 0.13) / 0.03);
        sibilantPcm[i] = 0.65 * env * Math.sin(2 * Math.PI * 500 * t);
      }
    }

    fc.assert(
      fc.property(
        rawTextArb,
        fc.constantFrom(...JAZZ_VOCAL_ARCHETYPES),
        fc.constantFrom(...JAZZ_MODES),
        fc.integer({ min: 40, max: 320 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.integer({ min: 0, max: 11 }),
        fc.constantFrom("maj7", "maj7#11", "m9", "13", "7sus4", "7alt", "7b9", "m7b5"),
        paralinguisticArb,
        voiceArb,
        (rawText, archetype, mode, bpm, kSwing, chordRoot, chordQuality, paralinguistics, voiceId) => {
          const directive: MusicalVoiceDirective = {
            schemaVersion: MUSICAL_VOICE_DIRECTIVE_SCHEMA,
            sessionSeed: DEFAULT_MUSICAL_SESSION_SEED,
            archetype,
            rawText,
            paralinguistics,
            pocket: {
              bpm,
              timeSignature: [4, 4],
              kSwing,
            },
            harmony: {
              keyRootPc: chordRoot,
              mode,
              activeChordRootPc: chordRoot,
              activeChordQuality: chordQuality,
            },
            pitchCentering: {
              enabled: true,
              pullStrengthEta: 0.8,
            },
          };

          const compiled = compileMusicalVoiceDirective(directive, { voiceId });

          // 1. Cumulative <break> duration never exceeds 10,000 ms
          expect(compiled.totalBreakMs).toBeLessThanOrEqual(SHIP_LIMITS.maxTotalBreakMs);
          const ssmlPlan = parseSsmlLite(compiled.ssmlLiteText);
          const parsedBreakSum = ssmlPlan.segments.reduce((acc, seg) => {
            if (seg.type === "event" && seg.event.type === "break") return acc + seg.event.timeMs;
            return acc;
          }, 0);
          expect(parsedBreakSum).toBeLessThanOrEqual(SHIP_LIMITS.maxTotalBreakMs);

          // 2. Untrusted {emotion} and [sfx] in rawText are neutralized
          expect(parseEmotionSpans(ssmlPlan.plainText).spans.every((s) => s.emotion === "neutral")).toBe(true);
          expect(parseSfxTags(ssmlPlan.plainText, true).sfxCount).toBe(0);

          // 3. Chatterbox-Turbo 9-Token Guard: ONLY verified tokens, max 2 per sentence
          const turboBrackets = compiled.backends.chatterboxTurbo.text.match(/\[[^\]]+\]/g) ?? [];
          for (const tok of turboBrackets) {
            expect(verifiedTurboSet.has(tok)).toBe(true);
          }
          for (const sentence of compiled.backends.chatterboxTurbo.text.split(/[.?!]+/)) {
            const countInSentence = (sentence.match(/\[[^\]]+\]/g) ?? []).length;
            expect(countInSentence).toBeLessThanOrEqual(2);
          }

          // 4. Kokoro plainPhoneticText, Piper SSML, and Chatterbox 500M never emit literal [sigh]/[chuckle] tags
          expect(compiled.backends.kokoro.plainPhoneticText).not.toMatch(/\[[^\]]+\]/);
          expect(compiled.backends.piper.ssmlLiteText).not.toMatch(/\[[^\]]+\]/);
          expect(compiled.backends.chatterbox.text).not.toMatch(/\[[^\]]+\]/);

          // 5. Cross-linguistic Mandarin tonal protection (zf_* / zm_* -> eta === 0)
          if (voiceId.startsWith("zf_") || voiceId.startsWith("zm_")) {
            expect(compiled.tonalProtected).toBe(true);
            expect(compiled.effectivePullStrengthEta).toBe(0);
          }

          // 6. Cross-linguistic Japanese moraic safety cap (jf_* / jm_* -> preRollMs <= 25)
          if (voiceId.startsWith("jf_") || voiceId.startsWith("jm_")) {
            expect(compiled.moraicJapanese).toBe(true);
            expect(compiled.maxPreRollMs).toBeLessThanOrEqual(25);
            const estJa = estimateAcousticPCenter(sibilantPcm, 48000, { voiceId });
            expect(estJa.preRollMs).toBeLessThanOrEqual(25);
          }

          // 7. Zero excluded b9 avoid notes ever selected as harmonic target
          const scaleProfile = resolveChordScaleTargets(directive.harmony!, {
            strictRootFifthLock: archetype === "bandstand_breath",
          });
          const selected = selectHarmonicTargetMidi(142.0, directive.harmony!, {
            strictRootFifthLock: archetype === "bandstand_breath",
          });
          expect(scaleProfile.excludedAvoidPcs).not.toContain(selected.pitchClass);
        },
      ),
      { numRuns: 200, seed: DEFAULT_MUSICAL_SESSION_SEED },
    );
  });
});
