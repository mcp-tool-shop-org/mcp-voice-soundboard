/**
 * Offline security regression tests for HttpBackend:
 * - c25c3d73: Reject unvalidated local audio_path outside sandboxed output directory
 * - cfad4a67: Block SSRF, redirects, timeouts, and oversized responses on audio_url
 * - 79f6ea69: Reject path traversal / non-allowlisted body.format values
 *
 * Strictly offline: stubs globalThis.fetch; zero live sockets or child processes.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWavFile, buildSynthesisRequest } from "@mcptoolshop/voice-soundboard-core";
import { HttpBackend, HttpBackendError } from "../src/backends/httpBackend.js";
import { validateAudioDownloadUrl } from "../src/httpSecurity.js";
import { handleSpeak } from "../src/tools/voiceSpeak.js";

const BACKEND_URL = "http://127.0.0.1:41999/v1/speak";

function makeTinyWav(amplitude: number = 0.05): Buffer {
  const sampleRate = 24000;
  const numSamples = 2400; // 100ms
  const pcm = Buffer.alloc(numSamples * 2);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude;
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), i * 2);
  }
  return buildWavFile(pcm, sampleRate);
}

function jsonResponse(payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function makeRequest(outputDir?: string, mode: "path" | "base64" = "path") {
  return buildSynthesisRequest({
    text: "Offline security test.",
    voice: "bm_george",
    artifactMode: mode,
    ...(outputDir !== undefined ? { outputDir } : {}),
  });
}

describe("79f6ea69: HttpBackend audio format allowlist & path traversal protection", () => {
  let tempRoot: string | undefined;

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it.each([
    "../evil",
    "../../escape",
    "wav/../../escape",
    "wav\\..\\..\\escape",
    "wav.exe",
    "sh",
    "html",
    "",
    "wav\x00.png",
    "wav ",
  ])("rejects disallowed body.format %j in path mode without writing files", async (badFormat) => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-fmt-"));
    const outDir = join(tempRoot, "out");
    await mkdir(outDir, { recursive: true });
    const wav = makeTinyWav();

    const fetchMock = vi.fn(async () =>
      jsonResponse({
        audio_bytes_base64: wav.toString("base64"),
        duration_ms: 100,
        sample_rate: 24000,
        format: badFormat,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const backend = new HttpBackend({ url: BACKEND_URL });
    await expect(backend.synthesize(makeRequest(outDir, "path"))).rejects.toThrow(HttpBackendError);
  });

  it("rejects non-string body.format and traversal format in base64 mode", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-fmt-b64-"));
    const wav = makeTinyWav();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_bytes_base64: wav.toString("base64"),
          duration_ms: 100,
          sample_rate: 24000,
          format: 12345,
        }),
      ),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toThrow(HttpBackendError);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_bytes_base64: wav.toString("base64"),
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav/../../../tmp/canary",
        }),
      ),
    );
    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toThrow(HttpBackendError);
  });

  it.each(["wav", "mp3", "ogg", "raw", "WAV"])(
    "accepts allowlisted format %j and writes inside outputDir",
    async (fmt) => {
      tempRoot = await mkdtemp(join(tmpdir(), "vsb-fmt-ok-"));
      const outDir = join(tempRoot, "out");
      await mkdir(outDir, { recursive: true });
      const wav = makeTinyWav();

      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({
            audio_bytes_base64: wav.toString("base64"),
            duration_ms: 100,
            sample_rate: 24000,
            format: fmt,
          }),
        ),
      );

      const backend = new HttpBackend({ url: BACKEND_URL });
      const result = await backend.synthesize(makeRequest(outDir, "path"));
      expect(result.format).toBe(fmt.toLowerCase());
      expect(result.audioPath).toBeDefined();
      expect(result.audioPath!.startsWith(outDir)).toBe(true);
      expect(result.audioPath!.endsWith(`.${fmt.toLowerCase()}`)).toBe(true);
    },
  );

  it("falls back to request format when body.format is undefined or null", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-fmt-fallback-"));
    const wav = makeTinyWav();
    const backend = new HttpBackend({ url: BACKEND_URL });

    // Omitted (undefined) body.format
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_bytes_base64: wav.toString("base64"),
          duration_ms: 100,
          sample_rate: 24000,
        }),
      ),
    );
    const undefRes = await backend.synthesize(makeRequest(tempRoot, "base64"));
    expect(undefRes.format).toBe("wav");

    // Explicit null body.format
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_bytes_base64: wav.toString("base64"),
          duration_ms: 100,
          sample_rate: 24000,
          format: null,
        }),
      ),
    );
    const nullRes = await backend.synthesize(makeRequest(tempRoot, "base64"));
    expect(nullRes.format).toBe("wav");
  });

  it("writes audio_bytes_base64 into defaultOutputRoot when outputDir is omitted", async () => {
    const wav = makeTinyWav();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_bytes_base64: wav.toString("base64"),
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        }),
      ),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    const result = await backend.synthesize(makeRequest(undefined, "path"));
    try {
      expect(result.audioPath).toBeDefined();
      expect((await readFile(result.audioPath!)).equals(wav)).toBe(true);
    } finally {
      if (result.audioPath) {
        await rm(result.audioPath, { force: true });
      }
    }
  });
});

describe("c25c3d73: HttpBackend audio_path output directory containment", () => {
  let tempRoot: string | undefined;

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it("rejects audio_path outside outputDir and protects outside file from handleSpeak normalization", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-path-"));
    const outputRoot = join(tempRoot, "sandbox");
    const outsideDir = join(tempRoot, "outside");
    await mkdir(outputRoot, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const canaryWav = makeTinyWav(0.02);
    const outsideFile = join(outsideDir, "canary.wav");
    await writeFile(outsideFile, canaryWav);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_path: outsideFile,
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        }),
      ),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    const res = await handleSpeak(
      { text: "Should reject outside audio_path", artifactMode: "path" },
      backend,
      { outputRoot },
    );

    expect("error" in res && res.error).toBe(true);
    if ("error" in res) {
      expect(res.code).toBe("BACKEND_BAD_RESPONSE");
    }

    // Outside file must be completely untouched
    const afterBytes = await readFile(outsideFile);
    expect(afterBytes.equals(canaryWav)).toBe(true);
  });

  it("rejects relative paths, sibling prefix escapes, null bytes, directories, missing files, and oversized files", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-path-cases-"));
    const outDir = join(tempRoot, "out");
    const siblingDir = join(tempRoot, "out-evil");
    const subDir = join(outDir, "subdir");
    await mkdir(subDir, { recursive: true });
    await mkdir(siblingDir, { recursive: true });

    const siblingFile = join(siblingDir, "escape.wav");
    await writeFile(siblingFile, makeTinyWav());

    const bigFile = join(outDir, "too-big.wav");
    await writeFile(bigFile, Buffer.alloc(2048));

    const cases = [
      "",
      "../../outside.wav",
      "relative.wav",
      outDir,
      siblingFile,
      `${join(outDir, "file.wav")}\x00.txt`,
      subDir,
      join(outDir, "does-not-exist.wav"),
      bigFile,
    ];

    const backend = new HttpBackend({ url: BACKEND_URL, maxResponseSize: 1024 });
    for (const badPath of cases) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          jsonResponse({
            audio_path: badPath,
            duration_ms: 100,
            sample_rate: 24000,
            format: "wav",
          }),
        ),
      );
      await expect(backend.synthesize(makeRequest(outDir, "path"))).rejects.toThrow(
        HttpBackendError,
      );
    }
  });

  it("rejects directory symlink/junction escape resolving outside outputDir", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-path-link-"));
    const outDir = join(tempRoot, "out");
    const outsideDir = join(tempRoot, "outside");
    await mkdir(outDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const outsideFile = join(outsideDir, "secret.wav");
    await writeFile(outsideFile, makeTinyWav());

    const linkDir = join(outDir, "linkdir");
    await symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_path: join(linkDir, "secret.wav"),
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        }),
      ),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    await expect(backend.synthesize(makeRequest(outDir, "path"))).rejects.toThrow(HttpBackendError);
  });

  it("accepts a legitimate regular file contained inside outputDir", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-path-ok-"));
    const outDir = join(tempRoot, "out");
    await mkdir(outDir, { recursive: true });
    const validFile = join(outDir, "vsmcp_valid.wav");
    await writeFile(validFile, makeTinyWav());

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_path: validFile,
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        }),
      ),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    const result = await backend.synthesize(makeRequest(outDir, "path"));
    expect(result.audioPath).toBe(await realpath(validFile));
  });

  it("rejects audio_path when client requests base64 mode", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-path-b64-"));
    const validFile = join(tempRoot, "clip.wav");
    await writeFile(validFile, makeTinyWav());

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_path: validFile,
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        }),
      ),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toMatchObject({
      code: "BACKEND_BAD_RESPONSE",
    });
  });

  it("validates audio_path against defaultOutputRoot when outputDir is omitted", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-path-defroot-"));
    const outsideFile = join(tempRoot, "outside.wav");
    await writeFile(outsideFile, makeTinyWav());

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_path: outsideFile,
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        }),
      ),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    await expect(backend.synthesize(makeRequest(undefined, "path"))).rejects.toThrow(
      /outside allowed output directory/i,
    );
  });

  it("rejects a direct file symlink returned as audio_path", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-path-filelink-"));
    const outDir = join(tempRoot, "out");
    await mkdir(outDir, { recursive: true });
    const targetFile = join(outDir, "real.wav");
    const linkFile = join(outDir, "link.wav");
    await writeFile(targetFile, makeTinyWav());

    let symlinkCreated = false;
    try {
      await symlink(targetFile, linkFile, "file");
      symlinkCreated = true;
    } catch (err) {
      // Unprivileged Windows hosts may deny file symlinks (EPERM)
      if ((err as NodeJS.ErrnoException).code !== "EPERM") {
        throw err;
      }
    }

    if (!symlinkCreated) return;

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          audio_path: linkFile,
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        }),
      ),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    await expect(backend.synthesize(makeRequest(outDir, "path"))).rejects.toThrow(/symlink/i);
  });
});

describe("cfad4a67: HttpBackend audio_url SSRF, redirect, timeout, and size limits", () => {
  let tempRoot: string | undefined;

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
      tempRoot = undefined;
    }
  });

  it("validates audio_url strictly against backend origin and unsafe targets", () => {
    // Allowed same-origin URLs
    expect(
      validateAudioDownloadUrl("http://127.0.0.1:41999/audio/out.wav", BACKEND_URL).ok,
    ).toBe(true);
    expect(
      validateAudioDownloadUrl(
        "https://tts.example.com/files/clip.wav",
        "https://tts.example.com/v1/speak",
      ).ok,
    ).toBe(true);
    // Allowed: trailing dot FQDN, query/fragment/bare authority, safe IPv6 & IPv4-mapped IPv6
    expect(
      validateAudioDownloadUrl(
        "https://tts.example.com./files/clip.wav",
        "https://tts.example.com./v1/speak",
      ).ok,
    ).toBe(true);
    expect(validateAudioDownloadUrl("http://127.0.0.1:41999?clip=1", BACKEND_URL).ok).toBe(true);
    expect(validateAudioDownloadUrl("http://127.0.0.1:41999#part", BACKEND_URL).ok).toBe(true);
    expect(validateAudioDownloadUrl("http://127.0.0.1:41999", BACKEND_URL).ok).toBe(true);
    expect(
      validateAudioDownloadUrl("http://[::1]:41999/audio.wav", "http://[::1]:41999/v1/speak").ok,
    ).toBe(true);
    expect(
      validateAudioDownloadUrl(
        "http://[2001:db8::1]/audio.wav",
        "http://[2001:db8::1]/v1/speak",
      ).ok,
    ).toBe(true);
    expect(
      validateAudioDownloadUrl("http://[fec0::1]/audio.wav", "http://[fec0::1]/v1/speak").ok,
    ).toBe(true);
    expect(
      validateAudioDownloadUrl(
        "http://[::ffff:127.0.0.1]/audio.wav",
        "http://[::ffff:127.0.0.1]/v1/speak",
      ).ok,
    ).toBe(true);
    expect(
      validateAudioDownloadUrl(
        "http://[::ffff:169.253.0.1]/audio.wav",
        "http://[::ffff:169.253.0.1]/v1/speak",
      ).ok,
    ).toBe(true);

    const blockedCases: Array<[string, string]> = [
      [null as unknown as string, BACKEND_URL],
      ["", BACKEND_URL],
      ["   ", BACKEND_URL],
      ["/relative/audio.wav", BACKEND_URL],
      ["http://[invalid/audio.wav", BACKEND_URL],
      ["http://127.0.0.1:41999/audio.wav", "not-a-valid-backend-url"],
      ["file:///etc/passwd", BACKEND_URL],
      ["ftp://127.0.0.1:41999/audio.wav", BACKEND_URL],
      ["http://127.0.0.1:49999/canary", BACKEND_URL], // different port
      ["http://localhost:41999/canary", BACKEND_URL], // different host alias
      ["http://./audio.wav", "http://./tts"], // empty after trailing-dot strip
      ["http://169.254.169.254/latest/meta-data/", BACKEND_URL],
      ["http://169.254.169.254/latest/meta-data/", "http://169.254.169.254/tts"],
      ["http://0.0.0.0:8080/a.wav", "http://0.0.0.0:8080/tts"],
      ["http://[::]:8080/a.wav", "http://[::]:8080/tts"],
      ["http://[fe80::1]/a.wav", "http://[fe80::1]/tts"],
      ["http://[::ffff:0.0.0.1]/a.wav", "http://[::ffff:0.0.0.1]/tts"],
      ["http://[::ffff:169.254.169.254]/latest/meta-data/", "http://[::ffff:169.254.169.254]/tts"],
      ["http://tts.example.com/audio.wav", "https://tts.example.com/v1/speak"], // downgrade
      ["https://other.example.com/audio.wav", "https://tts.example.com/v1/speak"],
      ["http://user:pass@127.0.0.1:41999/audio.wav", BACKEND_URL],
      ["http://:secret@127.0.0.1:41999/audio.wav", BACKEND_URL],
      ["http://@127.0.0.1:41999/audio.wav", BACKEND_URL],
      ["http://127.0.0.1:41999/audio.wav\r\nX-Injected: 1", BACKEND_URL],
      ["http://127.0.0.1:41999/audio\x7f.wav", BACKEND_URL],
    ];

    for (const [audioUrl, backendUrl] of blockedCases) {
      expect(validateAudioDownloadUrl(audioUrl, backendUrl).ok).toBe(false);
    }
  });

  it("blocks cross-origin audio_url before making a second fetch", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-ssrf-"));
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        audio_url: "http://127.0.0.1:59999/internal-canary",
        duration_ms: 100,
        sample_rate: 24000,
        format: "wav",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const backend = new HttpBackend({ url: BACKEND_URL });
    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toThrow(
      HttpBackendError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("blocks redirects on same-origin audio_url and sends redirect: manual with AbortSignal", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-redir-"));
    let downloadInit: RequestInit | undefined;

    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") {
        return jsonResponse({
          audio_url: "http://127.0.0.1:41999/audio/redirect",
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        });
      }
      downloadInit = init;
      return new Response(null, {
        status: 302,
        headers: { Location: "http://169.254.169.254/latest/meta-data/" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = new HttpBackend({ url: BACKEND_URL });
    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toThrow(
      /redirect/i,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(downloadInit?.redirect).toBe("manual");
    expect(downloadInit?.signal).toBeDefined();
  });

  it("times out slow audio_url downloads with BACKEND_TIMEOUT", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-timeout-"));

    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") {
        return jsonResponse({
          audio_url: "http://127.0.0.1:41999/audio/slow.wav",
          duration_ms: 100,
          sample_rate: 24000,
          format: "wav",
        });
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const backend = new HttpBackend({ url: BACKEND_URL, timeout: 25 });
    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toMatchObject({
      code: "BACKEND_TIMEOUT",
    });
  });

  it("enforces maxResponseSize on both Content-Length and chunked streams", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-size-"));

    // 1. Content-Length pre-check
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return jsonResponse({
            audio_url: "http://127.0.0.1:41999/audio/cl.wav",
            duration_ms: 100,
            sample_rate: 24000,
            format: "wav",
          });
        }
        return new Response("small", {
          status: 200,
          headers: { "Content-Length": "4096" },
        });
      }),
    );

    const backend = new HttpBackend({ url: BACKEND_URL, maxResponseSize: 1024 });
    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toThrow(/too large/i);

    // 2. Streaming byte-count limit without Content-Length
    let streamCancelled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return jsonResponse({
            audio_url: "http://127.0.0.1:41999/audio/stream.wav",
            duration_ms: 100,
            sample_rate: 24000,
            format: "wav",
          });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(600));
            controller.enqueue(new Uint8Array(600));
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, { status: 200 });
      }),
    );

    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toThrow(/too large/i);
    expect(streamCancelled).toBe(true);
  });

  it("downloads valid same-origin audio_url in both base64 and path modes", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-url-ok-"));
    const wav = makeTinyWav();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return jsonResponse({
            audio_url: "http://127.0.0.1:41999/audio/ok.wav",
            duration_ms: 100,
            sample_rate: 24000,
            format: "wav",
          });
        }
        return new Response(new Uint8Array(wav), {
          status: 200,
          headers: { "Content-Type": "audio/wav" },
        });
      }),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    const b64Res = await backend.synthesize(makeRequest(tempRoot, "base64"));
    expect(b64Res.audioBytesBase64).toBe(wav.toString("base64"));

    const pathRes = await backend.synthesize(makeRequest(tempRoot, "path"));
    expect(pathRes.audioPath).toBeDefined();
    expect(pathRes.audioPath!.startsWith(tempRoot)).toBe(true);
    expect((await readFile(pathRes.audioPath!)).equals(wav)).toBe(true);
  });

  it("rejects non-OK HTTP status and network errors when downloading audio_url", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-url-err-"));
    const backend = new HttpBackend({ url: BACKEND_URL });

    // 1. Non-OK 404 response
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return jsonResponse({
            audio_url: "http://127.0.0.1:41999/audio/missing.wav",
            duration_ms: 100,
            sample_rate: 24000,
            format: "wav",
          });
        }
        return new Response("Not Found", { status: 404 });
      }),
    );
    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toMatchObject({
      code: "BACKEND_BAD_RESPONSE",
      statusCode: 404,
    });

    // 2. Non-AbortError network failure during GET
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return jsonResponse({
            audio_url: "http://127.0.0.1:41999/audio/reset.wav",
            duration_ms: 100,
            sample_rate: 24000,
            format: "wav",
          });
        }
        throw new Error("ECONNRESET");
      }),
    );
    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toThrow(
      /Failed to download audio: ECONNRESET/,
    );
  });

  it("handles bodyless Response fallback (arrayBuffer) and size limit in readBodyWithLimit", async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "vsb-url-nobody-"));
    const wav = makeTinyWav();
    const wavArrayBuf = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength);

    // 1. body: null within maxResponseSize
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return jsonResponse({
            audio_url: "http://127.0.0.1:41999/audio/nobody-ok.wav",
            duration_ms: 100,
            sample_rate: 24000,
            format: "wav",
          });
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            "Content-Type": "audio/wav",
            "Content-Length": String(wav.byteLength),
          }),
          body: null,
          arrayBuffer: async () => wavArrayBuf,
        } as unknown as Response;
      }),
    );

    const backend = new HttpBackend({ url: BACKEND_URL, maxResponseSize: wav.byteLength + 128 });
    const okRes = await backend.synthesize(makeRequest(tempRoot, "base64"));
    expect(okRes.audioBytesBase64).toBe(wav.toString("base64"));

    // 2. body: null exceeding maxResponseSize
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return jsonResponse({
            audio_url: "http://127.0.0.1:41999/audio/nobody-big.wav",
            duration_ms: 100,
            sample_rate: 24000,
            format: "wav",
          });
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: null,
          arrayBuffer: async () => new Uint8Array(wav.byteLength + 512).buffer,
        } as unknown as Response;
      }),
    );

    await expect(backend.synthesize(makeRequest(tempRoot, "base64"))).rejects.toThrow(/too large/i);
  });

  it("handles non-numeric Content-Length, empty stream chunks, and defaultOutputRoot on audio_url", async () => {
    const wav = makeTinyWav();

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") {
          return jsonResponse({
            audio_url: "http://127.0.0.1:41999/audio/chunked-ok.wav",
            duration_ms: 100,
            sample_rate: 24000,
            format: "wav",
          });
        }
        let step = 0;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "Content-Length": "not-a-number" }),
          body: {
            getReader() {
              return {
                async read() {
                  step += 1;
                  if (step === 1) return { done: false, value: undefined };
                  if (step === 2) return { done: false, value: new Uint8Array(wav) };
                  return { done: true, value: undefined };
                },
                async cancel() {},
              };
            },
          },
        } as unknown as Response;
      }),
    );

    const backend = new HttpBackend({ url: BACKEND_URL });
    const result = await backend.synthesize(makeRequest(undefined, "path"));
    try {
      expect(result.audioPath).toBeDefined();
      expect((await readFile(result.audioPath!)).equals(wav)).toBe(true);
    } finally {
      if (result.audioPath) {
        await rm(result.audioPath, { force: true });
      }
    }
  });
});
