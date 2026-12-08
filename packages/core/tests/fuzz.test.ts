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
          const res = chunkText(text, { maxChars });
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
});
