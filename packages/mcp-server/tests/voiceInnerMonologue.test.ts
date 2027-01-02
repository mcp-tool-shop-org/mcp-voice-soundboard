/** Unit tests for voice_inner_monologue tool handler. */

import { describe, it, expect, vi } from "vitest";
import { AmbientEmitter } from "@mcptoolshop/voice-soundboard-core";
import { handleInnerMonologue } from "../src/tools/voiceInnerMonologue.js";

describe("handleInnerMonologue", () => {
  it("falls back to 'general' category when category is omitted", () => {
    const emitter = new AmbientEmitter({ enabled: true, globalCooldownMs: 0, categoryCooldownMs: 0 });
    const spy = vi.spyOn(emitter, "emitThought");

    const result = handleInnerMonologue({ text: "Checking build logs." }, emitter);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("Checking build logs.", "general");
    expect(result.accepted).toBe(true);
    if (result.accepted) {
      expect(result.entry.category).toBe("general");
      expect(result.entry.text).toBe("Checking build logs.");
    }
  });

  it("forwards explicit categories ('thinking', 'observation', 'debug') to AmbientEmitter", () => {
    const emitter = new AmbientEmitter({ enabled: true, globalCooldownMs: 0, categoryCooldownMs: 0 });
    const spy = vi.spyOn(emitter, "emitThought");

    const categories = ["thinking", "observation", "debug"] as const;
    for (const category of categories) {
      const result = handleInnerMonologue({ text: `Note for ${category}`, category }, emitter);
      expect(result.accepted).toBe(true);
      if (result.accepted) {
        expect(result.entry.category).toBe(category);
      }
    }

    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenNthCalledWith(1, "Note for thinking", "thinking");
    expect(spy).toHaveBeenNthCalledWith(2, "Note for observation", "observation");
    expect(spy).toHaveBeenNthCalledWith(3, "Note for debug", "debug");
  });

  it("returns accepted=false when ambient emitter is disabled", () => {
    const emitter = new AmbientEmitter({ enabled: false });
    const result = handleInnerMonologue({ text: "Should be ignored" }, emitter);

    expect(result.accepted).toBe(false);
    if (!result.accepted) {
      expect(result.reason).toBeDefined();
    }
  });

  it("redacts sensitive values via AmbientEmitter", () => {
    const emitter = new AmbientEmitter({ enabled: true, globalCooldownMs: 0, categoryCooldownMs: 0 });
    const secret = "sk_" + "live_testsecret1234567890";
    const result = handleInnerMonologue(
      { text: `Saw ${secret} in log`, category: "debug" },
      emitter,
    );

    expect(result.accepted).toBe(true);
    if (result.accepted) {
      expect(result.entry.redacted).toBe(true);
      expect(result.entry.text).not.toContain(secret);
      expect(result.entry.text).toContain("[REDACTED]");
    }
  });
});
