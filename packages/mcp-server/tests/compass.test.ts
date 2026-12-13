import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPASS_CLIENTS,
  COMPASS_EMBEDDERS,
  COMPASS_HELP_TEXT,
  COMPASS_MODES,
  COMPASS_PRESET_SERVERS,
  COMPASS_RUNNERS,
  CompassOptionError,
  STUDIO_SERVER_IDS,
  VOICE_BACKEND_TYPES,
  VOICE_COMPASS_BACKEND,
  VOICE_COMPASS_KEYWORDS,
  buildCompassClientConfig,
  buildCompassConfig,
  parseCompassCliArgs,
  runCompassCliArgs,
  writeCompassConfigFile,
} from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_DIST = resolve(__dirname, "..", "dist", "cli.js");

const EXPECTED_VOICE_KEYWORDS = [
  "voice",
  "tts",
  "speech",
  "speak",
  "soundboard",
  "dialogue",
  "prosody",
  "ssml",
  "kokoro",
  "piper",
  "lufs",
  "mastering",
  "narrate",
  "sfx",
  "table-read",
  "comedic-voice",
];

describe("Tool Compass v2.6.0+ gateway config builder", () => {
  it("exports verified constants and keywords", () => {
    expect(COMPASS_MODES).toEqual([
      "jam-studio",
      "creative-worlds",
      "solo",
      "full-studio",
    ]);
    expect(COMPASS_EMBEDDERS).toEqual([
      "ollama",
      "npu",
      "openai-compatible",
      "hash",
    ]);
    expect(COMPASS_CLIENTS).toEqual([
      "claude",
      "antigravity",
      "cursor",
      "vscode",
    ]);
    expect(COMPASS_RUNNERS).toEqual(["npx", "uvx", "python", "docker"]);
    expect(STUDIO_SERVER_IDS).toEqual([
      "voice",
      "jam",
      "humor",
      "storyboard",
      "world",
      "intern",
      "knowledge",
      "polyglot",
    ]);
    expect(VOICE_BACKEND_TYPES).toEqual(["http", "python", "mock", "none"]);
    expect(VOICE_COMPASS_KEYWORDS).toEqual(EXPECTED_VOICE_KEYWORDS);
    expect(VOICE_COMPASS_BACKEND.command).toBe("npx");
    expect(VOICE_COMPASS_BACKEND.args).toEqual([
      "-y",
      "@mcptoolshop/voice-soundboard-mcp",
    ]);
  });

  it("defaults to jam-studio preset with ollama nomic-embed-text and CompassConfig.from_dict() fields", () => {
    const cfg = buildCompassConfig();
    expect(cfg.embedding_provider).toBe("ollama");
    expect(cfg.ollama_url).toBe("http://localhost:11434");
    expect(cfg.embedding_model).toBe("nomic-embed-text");
    expect(cfg.default_top_k).toBe(6);
    expect(cfg.min_confidence).toBe(0.25);
    expect(cfg.hybrid_search).toBe(true);
    expect(cfg.progressive_disclosure).toBe(true);
    expect(cfg.compass_inline_schemas_top_n).toBe(2);
    expect(cfg.auto_sync).toBe(true);
    expect(Object.keys(cfg.backends)).toEqual(["voice", "jam", "humor"]);
    expect(COMPASS_PRESET_SERVERS["jam-studio"]).toEqual([
      "voice",
      "jam",
      "humor",
    ]);
  });

  it("builds creative-worlds, solo, and full-studio presets with exact verified backend args", () => {
    const creative = buildCompassConfig({ mode: "creative-worlds" });
    expect(Object.keys(creative.backends)).toEqual([
      "voice",
      "storyboard",
      "world",
      "humor",
      "intern",
    ]);

    const solo = buildCompassConfig({ mode: "solo" });
    expect(Object.keys(solo.backends)).toEqual(["voice"]);

    const full = buildCompassConfig({ mode: "full-studio" });
    expect(Object.keys(full.backends)).toEqual([
      "voice",
      "jam",
      "humor",
      "storyboard",
      "world",
      "intern",
      "knowledge",
      "polyglot",
    ]);

    expect(full.backends.voice.command).toBe("npx");
    expect(full.backends.voice.args).toEqual([
      "-y",
      "@mcptoolshop/voice-soundboard-mcp",
    ]);
    expect(full.backends.voice.keywords).toEqual(EXPECTED_VOICE_KEYWORDS);

    expect(full.backends.jam.command).toBe("npx");
    expect(full.backends.jam.args).toEqual([
      "-y",
      "-p",
      "@mcptoolshop/ai-jam-sessions",
      "ai-jam-sessions-mcp",
    ]);

    expect(full.backends.humor.command).toBe("npx");
    expect(full.backends.humor.args).toEqual([
      "-y",
      "@mcptoolshop/sensor-humor",
    ]);

    expect(full.backends.storyboard.command).toBe("npx");
    expect(full.backends.storyboard.args).toEqual([
      "-y",
      "@storyboard-os/mcp",
    ]);

    expect(full.backends.world.command).toBe("npx");
    expect(full.backends.world.args).toEqual(["-y", "@world-forge/mcp"]);

    expect(full.backends.intern.command).toBe("npx");
    expect(full.backends.intern.args).toEqual(["-y", "ollama-intern-mcp"]);

    expect(full.backends.knowledge.command).toBe("npx");
    expect(full.backends.knowledge.args).toEqual([
      "-y",
      "-p",
      "@mcptoolshop/repo-knowledge",
      "rk",
      "mcp",
    ]);

    expect(full.backends.polyglot.command).toBe("npx");
    expect(full.backends.polyglot.args).toEqual([
      "-y",
      "@mcptoolshop/polyglot-mcp",
    ]);
  });

  it("supports npu, openai-compatible, and hash embedders plus custom URL/model overrides", () => {
    const npu = buildCompassConfig({ embedder: "npu" });
    expect(npu.embedding_provider).toBe("ollama");
    expect(npu.ollama_url).toBe("http://127.0.0.1:11491");
    expect(npu.embedding_model).toBe("bge-base-en-v1.5");
    expect(npu.embedding_query_prefix).toBe("");
    expect(npu.embedding_document_prefix).toBe("");

    const npuCustom = buildCompassConfig({
      embedder: "npu",
      embedUrl: "http://127.0.0.1:19991",
      embedModel: "bge-small-en-v1.5",
    });
    expect(npuCustom.ollama_url).toBe("http://127.0.0.1:19991");
    expect(npuCustom.embedding_model).toBe("bge-small-en-v1.5");

    const oai = buildCompassConfig({ embedder: "openai-compatible" });
    expect(oai.embedding_provider).toBe("openai-compatible");
    expect(oai.embedding_base_url).toBe("http://127.0.0.1:1234");
    expect(oai.embedding_model).toBe("text-embedding-3-small");
    expect(oai.ollama_url).toBeUndefined();

    const oaiCustom = buildCompassConfig({
      embedder: "openai-compatible",
      embedUrl: "http://127.0.0.1:8080/v1",
      embedModel: "custom-embed",
    });
    expect(oaiCustom.embedding_base_url).toBe("http://127.0.0.1:8080/v1");
    expect(oaiCustom.embedding_model).toBe("custom-embed");

    const hash = buildCompassConfig({
      embedder: "hash",
      inlineSchemasTopN: 0,
    });
    expect(hash.embedding_provider).toBe("hash");
    expect(hash.ollama_url).toBeUndefined();
    expect(hash.embedding_base_url).toBeUndefined();
    expect(hash.embedding_model).toBeUndefined();
    expect(hash.compass_inline_schemas_top_n).toBe(0);
  });

  it("supports --local, localServerPath, ttsUrl, voiceBackend, and explicit servers dedup", () => {
    const localDefault = buildCompassConfig({ mode: "solo", local: true });
    expect(localDefault.backends.voice.command).toBe("node");
    expect(localDefault.backends.voice.args).toEqual([CLI_DIST]);
    expect(localDefault.backends.voice.env).toEqual({});

    const localCustom = buildCompassConfig({
      servers: [" voice ", "humor", "voice", ""],
      localServerPath: "/custom/voice-cli.js",
      ttsUrl: "  http://127.0.0.1:19999  ",
      voiceBackend: "http",
      inlineSchemasTopN: 5,
    });
    expect(Object.keys(localCustom.backends)).toEqual(["voice", "humor"]);
    expect(localCustom.backends.voice.command).toBe("node");
    expect(localCustom.backends.voice.args).toEqual([
      "/custom/voice-cli.js",
      "--backend=http",
    ]);
    expect(localCustom.backends.voice.env).toEqual({
      VOICE_SOUNDBOARD_TTS_URL: "http://127.0.0.1:19999",
    });
    expect(localCustom.compass_inline_schemas_top_n).toBe(5);
  });

  it("validates invalid modes, embedders, inlineSchemasTopN, voiceBackend, and servers", () => {
    expect(() =>
      buildCompassConfig({ mode: "nope" as never }),
    ).toThrowError(CompassOptionError);
    expect(() =>
      buildCompassConfig({ embedder: "bogus" as never }),
    ).toThrowError(CompassOptionError);
    expect(() =>
      buildCompassConfig({ voiceBackend: "bogus" as never }),
    ).toThrowError(CompassOptionError);
    expect(() =>
      buildCompassConfig({ inlineSchemasTopN: -1 }),
    ).toThrowError(CompassOptionError);
    expect(() =>
      buildCompassConfig({ inlineSchemasTopN: 11 }),
    ).toThrowError(CompassOptionError);
    expect(() =>
      buildCompassConfig({ inlineSchemasTopN: 1.5 }),
    ).toThrowError(CompassOptionError);
    expect(() => buildCompassConfig({ servers: ["  "] })).toThrowError(
      CompassOptionError,
    );
    expect(() =>
      buildCompassConfig({ servers: ["voice", "unknown-srv"] }),
    ).toThrowError(CompassOptionError);
  });
});

describe("Tool Compass MCP client snippet builder & file writer", () => {
  it("builds claude, antigravity, cursor, and vscode configs across npx, uvx, python, and docker", () => {
    const claude = buildCompassClientConfig();
    expect(claude).toEqual({
      mcpServers: {
        "tool-compass": {
          command: "npx",
          args: ["-y", "@mcptoolshop/tool-compass", "serve"],
          env: { TOOL_COMPASS_CONFIG: "./compass_config.json" },
        },
      },
    });

    const agyUvx = buildCompassClientConfig({
      client: "antigravity",
      runner: "uvx",
      configPath: "/etc/compass.json",
      serverName: "studio-compass",
    });
    expect(agyUvx).toEqual({
      mcpServers: {
        "studio-compass": {
          command: "uvx",
          args: ["tool-compass", "serve"],
          env: { TOOL_COMPASS_CONFIG: "/etc/compass.json" },
        },
      },
    });

    const cursorPy = buildCompassClientConfig({
      client: "cursor",
      runner: "python",
      configPath: "E:/AI/compass_config.json",
    });
    expect(cursorPy).toEqual({
      mcpServers: {
        "tool-compass": {
          command: "tool-compass",
          args: ["serve"],
          env: { TOOL_COMPASS_CONFIG: "E:/AI/compass_config.json" },
        },
      },
    });

    const vscodeDocker = buildCompassClientConfig({
      client: "vscode",
      runner: "docker",
      configPath: "/opt/compass.json",
    });
    expect(vscodeDocker).toEqual({
      mcp: {
        servers: {
          "tool-compass": {
            command: "docker",
            args: [
              "run",
              "--rm",
              "-i",
              "-v",
              "/opt/compass.json:/app/compass_config.json:ro",
              "-e",
              "TOOL_COMPASS_CONFIG=/app/compass_config.json",
              "ghcr.io/mcp-tool-shop-org/tool-compass:gateway",
            ],
          },
        },
      },
    });
  });

  it("rejects invalid client or runner values", () => {
    expect(() =>
      buildCompassClientConfig({ client: "emacs" as never }),
    ).toThrowError(CompassOptionError);
    expect(() =>
      buildCompassClientConfig({ runner: "podman" as never }),
    ).toThrowError(CompassOptionError);
  });

  it("atomically writes BOM-free UTF-8 compass_config.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "vsmcp-compass-test-"));
    try {
      const target = join(dir, "nested", "compass_config.json");
      const cfg = buildCompassConfig({ mode: "solo", embedder: "hash" });
      const written = writeCompassConfigFile(target, cfg);
      expect(written).toBe(resolve(target));

      const rawBytes = readFileSync(written);
      // Verify BOM-free UTF-8 (first byte must be '{' = 0x7b, never 0xEF 0xBB 0xBF)
      expect(rawBytes[0]).toBe(0x7b);
      const parsed = JSON.parse(rawBytes.toString("utf8"));
      expect(parsed.embedding_provider).toBe("hash");
      expect(Object.keys(parsed.backends)).toEqual(["voice"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Tool Compass CLI parser and execution", () => {
  it("parses space-separated and equals-separated flags", () => {
    const parsed = parseCompassCliArgs([
      "--mode",
      "creative-worlds",
      "--servers=voice,jam,voice",
      "--embedder=npu",
      "--embed-url",
      "http://127.0.0.1:11491",
      "--embed-model=bge-base-en-v1.5",
      "--inline-schemas",
      "4",
      "--local-server-path=/srv/cli.js",
      "--tts-url",
      "http://127.0.0.1:18888",
      "--voice-backend=mock",
      "--client",
      "vscode",
      "--runner=uvx",
      "--config-path",
      "/srv/compass.json",
      "--server-name=my-compass",
    ]);

    expect(parsed.help).toBe(false);
    expect(parsed.mode).toBe("creative-worlds");
    expect(parsed.servers).toEqual(["voice", "jam"]);
    expect(parsed.embedder).toBe("npu");
    expect(parsed.inlineSchemasTopN).toBe(4);
    expect(parsed.local).toBe(true);
    expect(parsed.localServerPath).toBe("/srv/cli.js");
    expect(parsed.ttsUrl).toBe("http://127.0.0.1:18888");
    expect(parsed.voiceBackend).toBe("mock");
    expect(parsed.client).toBe("vscode");
    expect(parsed.runner).toBe("uvx");
    expect(parsed.configPath).toBe("/srv/compass.json");
    expect(parsed.serverName).toBe("my-compass");
  });

  it("handles --help and -h cleanly", () => {
    const helpRes = runCompassCliArgs(["--help"]);
    expect(helpRes.action).toBe("help");
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.message).toBe(COMPASS_HELP_TEXT);

    const shortHelp = parseCompassCliArgs(["-h"]);
    expect(shortHelp.help).toBe(true);
  });

  it("returns structured errors on invalid CLI arguments", () => {
    const badCases: string[][] = [
      ["--unknown-flag"],
      ["--mode"],
      ["--mode="],
      ["--mode", "--local"],
      ["--mode", "invalid"],
      ["--embedder", "invalid"],
      ["--runner", "invalid"],
      ["--client", "invalid"],
      ["--voice-backend", "invalid"],
      ["--inline-schemas", "abc"],
      ["--inline-schemas", "12"],
      ["--inline-schemas", "-1"],
      ["--servers", ",,,"],
      ["--servers", "voice,nope"],
    ];

    for (const argv of badCases) {
      const res = runCompassCliArgs(argv);
      expect(res.action, `argv=${argv.join(" ")}`).toBe("error");
      expect(res.exitCode).toBe(1);
      expect(res.message).toContain("voice-soundboard-mcp:");
    }
  });

  it("supports stdout JSON, --out file write, and --out + --client combo via runCompassCliArgs and CLI binary", () => {
    const stdoutRes = runCompassCliArgs(["--mode", "solo", "--embedder", "hash"]);
    expect(stdoutRes.action).toBe("compass");
    expect(stdoutRes.exitCode).toBe(0);
    const gatewayJson = JSON.parse(stdoutRes.message);
    expect(gatewayJson.embedding_provider).toBe("hash");
    expect(Object.keys(gatewayJson.backends)).toEqual(["voice"]);

    const dir = mkdtempSync(join(tmpdir(), "vsmcp-cli-compass-"));
    try {
      const outPath = join(dir, "compass_config.json");
      const outOnly = runCompassCliArgs(["--mode", "jam-studio", "--out", outPath]);
      expect(outOnly.exitCode).toBe(0);
      expect(outOnly.message).toContain("Wrote Tool Compass config (voice, jam, humor)");

      const outAndClient = runCompassCliArgs([
        "--mode",
        "solo",
        "--local",
        "--embedder",
        "hash",
        "--out",
        outPath,
        "--client",
        "antigravity",
      ]);
      expect(outAndClient.exitCode).toBe(0);
      const clientObj = JSON.parse(outAndClient.message);
      expect(
        clientObj.mcpServers["tool-compass"].env.TOOL_COMPASS_CONFIG,
      ).toBe(resolve(outPath));

      // Real shipped CLI entrypoint proof
      const cliOut = execFileSync(
        process.execPath,
        [CLI_DIST, "compass", "--mode", "full-studio", "--embedder", "npu"],
        { encoding: "utf8", timeout: 10_000 },
      );
      const cliParsed = JSON.parse(cliOut);
      expect(cliParsed.embedding_provider).toBe("ollama");
      expect(cliParsed.ollama_url).toBe("http://127.0.0.1:11491");
      expect(Object.keys(cliParsed.backends)).toHaveLength(8);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
