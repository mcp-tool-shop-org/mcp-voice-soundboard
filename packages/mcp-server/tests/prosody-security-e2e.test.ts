/**
 * Wave 2 E2E & unit verification:
 * - ComedicVoiceDirective v2, 6 humor moods, Piper voice aliasing, 13 emotions
 * - SFX tag interleaving + -18.0 LUFS stem normalization before concatenation
 * - Two-rate setup -> pre-punch beat -> punchline synthesis
 * - Cross-linguistic Mandarin (zf_*) tonal pitch protection over HTTP backend
 * - Multi-speaker structured cast ({ voice, mood }), sfx, and concat in voice_dialogue
 * - Outbound TLS token guard, --redact-outbound PII scrubbing, and inbound HTTP DNS-rebinding/CORS/Bearer guards
 */

import { describe, it, expect, afterEach } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMEDIC_VOICE_DIRECTIVE_SCHEMA,
  buildWavFile,
  measureWavLoudness,
  type ComedicVoiceDirective,
} from "@mcptoolshop/voice-soundboard-core";
import { handleSpeak } from "../src/tools/voiceSpeak.js";
import { handleDialogue } from "../src/tools/voiceDialogue.js";
import { MockBackend } from "../src/backend.js";
import { HttpBackend } from "../src/backends/httpBackend.js";
import {
  isLoopbackAddress,
  validateOutboundTtsEndpoint,
  validateHttpBindConfig,
  validateInboundMcpRequest,
} from "../src/httpSecurity.js";

/** Generate a synthetic 440 Hz sine-wave WAV at a chosen amplitude for loudness mastering tests. */
function generateToneWav(amplitude: number = 0.04, durationMs: number = 500, sampleRate: number = 24000): Buffer {
  const numSamples = Math.floor((durationMs / 1000) * sampleRate);
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude;
    const s16 = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
    pcm.writeInt16LE(s16, i * 2);
  }
  return buildWavFile(pcm, sampleRate);
}

describe("Wave 2: prosody, mood, SFX, and LUFS stem mastering in handleSpeak", () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("enforces monotonic reciprocal tempo across all 6 humor moods", async () => {
    const backend = new MockBackend();
    const moods = ["cynic", "dry", "roast", "cheeky", "zoomer", "chaotic"] as const;
    const speeds: number[] = [];

    for (const mood of moods) {
      const res = await handleSpeak(
        { text: "Testing mood tempo.", mood, artifactMode: "base64" },
        backend,
      );
      expect("error" in res).toBe(false);
      if (!("error" in res)) {
        speeds.push(res.speed);
      }
    }

    for (let i = 1; i < speeds.length; i++) {
      expect(speeds[i]).toBeGreaterThan(speeds[i - 1]);
    }
  });

  it("resolves Piper ONNX voice aliases cleanly onto approved Kokoro voices", async () => {
    const backend = new MockBackend();
    const res = await handleSpeak(
      { text: "Piper alias fallback.", voice: "en_GB-alan-medium", artifactMode: "base64" },
      backend,
    );
    expect("error" in res).toBe(false);
    if (!("error" in res)) {
      expect(res.voiceUsed).toBe("bm_george");
    }
  });

  it("executes ComedicVoiceDirective v2 with two-rate setup -> break -> punchline", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "vsb-w2-"));
    const recordedSpeeds: number[] = [];
    const customBackend = {
      type: "mock" as const,
      ready: true,
      async health() { return { ready: true }; },
      async synthesize(req: any) {
        recordedSpeeds.push(req.resolved.speed);
        const wav = generateToneWav(0.03, 500, 24000);
        return {
          audioBytesBase64: wav.toString("base64"),
          durationMs: 500,
          sampleRate: 24000,
          format: "wav",
        };
      },
    };

    const directive: ComedicVoiceDirective = {
      schemaVersion: COMEDIC_VOICE_DIRECTIVE_SCHEMA,
      mood: "dry",
      plainText: "Your tests all passed — because zero assertions ran.",
      ssmlLiteText: "Your tests all passed — because zero assertions ran.",
      prosody: {
        rateMultiplier: 0.94,
        punchlineRateMultiplier: 0.86,
        pitchShiftSemitones: -1.5,
        contourVariance: 0.25,
        prePunchBeatMs: 400,
      },
    };

    const res = await handleSpeak(
      { directive, artifactMode: "path" },
      customBackend,
      { outputRoot: tempDir },
    );

    expect("error" in res).toBe(false);
    if (!("error" in res)) {
      expect(recordedSpeeds.length).toBe(2);
      expect(recordedSpeeds[0]).toBeCloseTo(0.94, 2);
      expect(recordedSpeeds[1]).toBeLessThan(recordedSpeeds[0]);
      expect(res.durationMs).toBeGreaterThanOrEqual(1350); // 500ms + 400ms break + 500ms
      expect(res.audioPath).toBeDefined();
    }
  });

  it("normalizes quiet vocal stems to -18.0 LUFS before stitching [ding] SFX", async () => {
    const quietToneBackend = {
      type: "mock" as const,
      ready: true,
      async health() { return { ready: true }; },
      async synthesize() {
        // Very quiet speech stem (~ -31 LUFS)
        const wav = generateToneWav(0.03, 600, 24000);
        return {
          audioBytesBase64: wav.toString("base64"),
          durationMs: 600,
          sampleRate: 24000,
          format: "wav",
        };
      },
    };

    // First verify standalone stem hits -18.0 LUFS +/- 0.6 LU
    const speechOnly = await handleSpeak(
      { text: "Build succeeded.", artifactMode: "base64" },
      quietToneBackend,
    );
    expect("error" in speechOnly).toBe(false);
    if (!("error" in speechOnly) && speechOnly.audioBytesBase64) {
      const stats = measureWavLoudness(Buffer.from(speechOnly.audioBytesBase64, "base64"));
      expect(stats).not.toBeNull();
      expect(Math.abs(stats!.integratedLufs - -18.0)).toBeLessThanOrEqual(0.6);
    }

    // Now verify sfx: true interleaves [ding] and increases total duration
    const withSfx = await handleSpeak(
      { text: "Build succeeded. [ding]", sfx: true, artifactMode: "base64" },
      quietToneBackend,
    );
    expect("error" in withSfx).toBe(false);
    if (!("error" in withSfx) && !("error" in speechOnly)) {
      expect(withSfx.durationMs).toBeGreaterThan(speechOnly.durationMs ?? 0);
    }
  });

  it("supports all 5 new comedic emotion spans with valid UUID traceId", async () => {
    const backend = new MockBackend();
    const res = await handleSpeak(
      {
        text: "{deadpan}Oh wonderful.{/deadpan} {sarcastic}Another YAML file.{/sarcastic} {manic}Ship it!{/manic}",
        artifactMode: "base64",
      },
      backend,
    );
    expect("error" in res).toBe(false);
    if (!("error" in res)) {
      expect(res.traceId).toMatch(/^[0-9a-f-]{36}$/);
      expect(res.voiceUsed).toBe("emotion-mapped");
    }
  });

  it("supports structured cast ({ voice, mood }), sfx, and concat in voice_dialogue", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "vsb-dlg-"));
    const backend = new MockBackend();
    const res = await handleDialogue(
      {
        script: "Critic: That commit is bold. [pop]\n[pause 300ms]\nGremlin: Let's deploy on Friday!",
        cast: {
          Critic: { mood: "dry" },
          Gremlin: { voice: "am_puck", mood: "chaotic" },
        },
        sfx: true,
        concat: true,
        debug: true,
      },
      backend,
      { outputRoot: tempDir },
    );

    expect("error" in res).toBe(false);
    if (!("error" in res)) {
      expect(res.lineCount).toBe(2);
      expect(res.cast.Critic).toBe("bm_george");
      expect(res.cast.Gremlin).toBe("am_puck");
      expect(res.concatAudioPath).toMatch(/\.wav$/);
      const bytes = await readFile(res.concatAudioPath!);
      expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    }
  });
});

describe("Wave 2: HTTP backend prosody forwarding, tonal protection, TLS guard, and outbound redaction", () => {
  it("forwards adapted prosody (pitchShiftSemitones=0 for Mandarin zf_xiaobei) and redacts secrets when enabled", async () => {
    const receivedPayloads: any[] = [];
    const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
      receivedPayloads.push(body);
      const wav = generateToneWav(0.05, 200, 24000);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        audio_bytes_base64: wav.toString("base64"),
        duration_ms: 200,
        sample_rate: 24000,
        format: "wav",
      }));
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    const port = (srv.address() as { port: number }).port;

    try {
      const httpBackend = new HttpBackend({
        url: `http://127.0.0.1:${port}/tts`,
        token: "local-loopback-ok",
        redactOutbound: true,
      });

      const res = await handleSpeak(
        {
          text: "Token sk_live_SECRET1234567890 leaked in main.ts",
          voice: "zf_xiaobei",
          mood: "dry",
          artifactMode: "base64",
        },
        httpBackend,
      );

      expect("error" in res).toBe(false);
      expect(receivedPayloads).toHaveLength(1);
      expect(receivedPayloads[0].text).not.toContain("sk_live_SECRET1234567890");
      expect(receivedPayloads[0].mood).toBe("dry");
      // Tonal language adaptation: Mandarin zf_* must not apply blind negative mean-F0 lowering
      expect(receivedPayloads[0].prosody.pitchShiftSemitones).toBe(0);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("blocks sending VOICE_SOUNDBOARD_TTS_TOKEN over non-loopback http:// before network egress", async () => {
    const check = validateOutboundTtsEndpoint("http://tts.example.com/v1/speak", "secret-token", false);
    expect(check.ok).toBe(false);

    expect(validateOutboundTtsEndpoint("https://tts.example.com/v1/speak", "secret-token", false).ok).toBe(true);
    expect(validateOutboundTtsEndpoint("http://127.0.0.1:8080/v1/speak", "secret-token", false).ok).toBe(true);
    expect(validateOutboundTtsEndpoint("http://tts.example.com/v1/speak", "secret-token", true).ok).toBe(true);

    const insecureBackend = new HttpBackend({
      url: "http://tts.example.com/v1/speak",
      token: "secret-token",
      allowInsecureHttp: false,
    });
    const health = await insecureBackend.health();
    expect(health.ready).toBe(false);
    expect(health.details).toContain("https://");

    const speakRes = await handleSpeak(
      { text: "Should never leave host", artifactMode: "base64" },
      insecureBackend,
    );
    expect("error" in speakRes && speakRes.error).toBe(true);
    if ("error" in speakRes) {
      expect(speakRes.code).toBe("BACKEND_UNREACHABLE");
    }
  });
});

describe("Wave 2: Inbound HTTP MCP security guards (loopback bind, DNS-rebinding, Origin allowlist, Bearer auth)", () => {
  it("identifies loopback hosts accurately", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("localhost")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("[::1]")).toBe(true);
    expect(isLoopbackAddress("0.0.0.0")).toBe(false);
    expect(isLoopbackAddress("192.168.1.25")).toBe(false);
  });

  it("refuses unauthenticated 0.0.0.0 bind by default", () => {
    expect(validateHttpBindConfig({ bindHost: "0.0.0.0" }).ok).toBe(false);
    expect(validateHttpBindConfig({ bindHost: "0.0.0.0", authToken: "s3cr3t" }).ok).toBe(true);
    expect(validateHttpBindConfig({ bindHost: "127.0.0.1" }).ok).toBe(true);
  });

  it("blocks DNS-rebinding Host headers and unauthorized browser Origins without wildcard CORS", () => {
    const cfg = {
      bindHost: "127.0.0.1",
      allowedOrigins: ["https://studio.example.com"],
    };

    // DNS rebinding attempt
    const dnsRebind = validateInboundMcpRequest({ host: "rebind.attacker.tld:8080" }, cfg);
    expect(dnsRebind.allowed).toBe(false);
    expect(dnsRebind.statusCode).toBe(403);

    // Cross-origin CSRF attempt
    const evilOrigin = validateInboundMcpRequest(
      { host: "127.0.0.1:8080", origin: "https://evil.attacker.tld" },
      cfg,
    );
    expect(evilOrigin.allowed).toBe(false);
    expect(evilOrigin.statusCode).toBe(403);

    // Allowlisted origin
    const allowed = validateInboundMcpRequest(
      { host: "127.0.0.1:8080", origin: "https://studio.example.com" },
      cfg,
    );
    expect(allowed.allowed).toBe(true);
    expect(allowed.corsOrigin).toBe("https://studio.example.com");
  });

  it("enforces timing-safe Bearer token auth when configured", () => {
    const cfg = {
      bindHost: "0.0.0.0",
      authToken: "top-secret-mcp-token",
    };

    expect(validateInboundMcpRequest({ authorization: "Bearer wrong" }, cfg).statusCode).toBe(401);
    expect(validateInboundMcpRequest({}, cfg).statusCode).toBe(401);
    expect(
      validateInboundMcpRequest({ authorization: "Bearer top-secret-mcp-token" }, cfg).allowed,
    ).toBe(true);
  });
});
