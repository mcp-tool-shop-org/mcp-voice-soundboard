/**
 * Tool Compass (v2.6.0+) progressive semantic MCP gateway & client snippet builders
 * for `@mcptoolshop/voice-soundboard-mcp`.
 *
 * Generates `compass_config.json` gateway manifests matching `CompassConfig.from_dict()`
 * and MCP client configuration snippets (`claude`, `antigravity`, `cursor`, `vscode`)
 * routing Voice Soundboard standalone (`solo`) or paired with sibling studio servers
 * (`jam-studio`, `creative-worlds`, `full-studio`) through `@mcptoolshop/tool-compass`.
 *
 * Pure in-memory builders:
 *   - Zero network egress, zero GPU/TTS startup, zero added MCP tools
 *     (existing 5 tools and 4-hint annotations remain intact).
 *   - Touches disk only when `writeCompassConfigFile` or `--out` is explicitly invoked.
 */

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BackendType } from "./backend.js";

export const COMPASS_MODES = [
  "jam-studio",
  "creative-worlds",
  "solo",
  "full-studio",
] as const;
export type CompassMode = (typeof COMPASS_MODES)[number];

export const COMPASS_EMBEDDERS = [
  "ollama",
  "npu",
  "openai-compatible",
  "hash",
] as const;
export type CompassEmbedder = (typeof COMPASS_EMBEDDERS)[number];

export const COMPASS_CLIENTS = [
  "claude",
  "antigravity",
  "cursor",
  "vscode",
] as const;
export type CompassClient = (typeof COMPASS_CLIENTS)[number];

export const COMPASS_RUNNERS = ["npx", "uvx", "python", "docker"] as const;
export type CompassRunner = (typeof COMPASS_RUNNERS)[number];

export const STUDIO_SERVER_IDS = [
  "voice",
  "jam",
  "humor",
  "storyboard",
  "world",
  "intern",
  "knowledge",
  "polyglot",
] as const;
export type StudioServerId = (typeof STUDIO_SERVER_IDS)[number];

export const VOICE_BACKEND_TYPES = [
  "http",
  "python",
  "mock",
  "none",
] as const satisfies readonly BackendType[];

export const COMPASS_PRESET_SERVERS: Readonly<
  Record<CompassMode, readonly StudioServerId[]>
> = Object.freeze({
  "jam-studio": Object.freeze(["voice", "jam", "humor"] as const),
  "creative-worlds": Object.freeze([
    "voice",
    "storyboard",
    "world",
    "humor",
    "intern",
  ] as const),
  solo: Object.freeze(["voice"] as const),
  "full-studio": Object.freeze([
    "voice",
    "jam",
    "humor",
    "storyboard",
    "world",
    "intern",
    "knowledge",
    "polyglot",
  ] as const),
});

/**
 * Curated domain keywords spanning Voice Soundboard's 52 Kokoro/Piper voices,
 * multi-speaker dialogue, ComedicVoiceDirective v2 prosody, SSML-lite, SFX tags,
 * and ITU-R BS.1770-4 (-18 LUFS) stem mastering.
 */
export const VOICE_COMPASS_KEYWORDS: readonly string[] = Object.freeze([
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
]);

export interface CompassStdioBackend {
  readonly type: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly default_timeout: number;
  readonly description: string;
  readonly category: string;
  readonly keywords: readonly string[];
}

export interface CompassGatewayConfig {
  readonly embedding_provider: "ollama" | "openai-compatible" | "hash";
  readonly ollama_url?: string;
  readonly embedding_base_url?: string;
  readonly embedding_model?: string;
  readonly embedding_query_prefix?: string;
  readonly embedding_document_prefix?: string;
  readonly default_top_k: number;
  readonly min_confidence: number;
  readonly hybrid_search: boolean;
  readonly progressive_disclosure: boolean;
  readonly compass_inline_schemas_top_n: number;
  readonly auto_sync: boolean;
  readonly backends: Readonly<Record<string, CompassStdioBackend>>;
}

export interface BuildCompassConfigOptions {
  /** Preset bundle (`jam-studio`, `creative-worlds`, `solo`, or `full-studio`). Default: `jam-studio`. */
  readonly mode?: CompassMode;
  /** Optional explicit subset of server IDs (`voice`, `jam`, `humor`, `storyboard`, `world`, `intern`, `knowledge`, `polyglot`). Overrides `mode` when provided. */
  readonly servers?: readonly string[];
  /** Embedding backend (`ollama`, `npu` on `127.0.0.1:11491`, `openai-compatible`, or `hash`). Default: `ollama`. */
  readonly embedder?: CompassEmbedder;
  /** Optional custom embedding endpoint URL. */
  readonly embedUrl?: string;
  /** Optional custom embedding model identifier. */
  readonly embedModel?: string;
  /** Number of top `compass()` matches that inline full JSON schemas automatically (`0..10`). Default: `2`. */
  readonly inlineSchemasTopN?: number;
  /** Point `voice` backend at local `dist/cli.js` via `node` instead of `npx -y @mcptoolshop/voice-soundboard-mcp`. Default: `false`. */
  readonly local?: boolean;
  /** Explicit path to local `cli.js` when `local: true`. */
  readonly localServerPath?: string;
  /** Optional `VOICE_SOUNDBOARD_TTS_URL` injected into `backends.voice.env`. */
  readonly ttsUrl?: string;
  /** Optional `--backend=<type>` flag appended to `backends.voice.args`. */
  readonly voiceBackend?: BackendType;
}

export interface BuildCompassClientConfigOptions {
  /** Target MCP client (`claude`, `antigravity`, `cursor`, or `vscode`). Default: `claude`. */
  readonly client?: CompassClient;
  /** Gateway launcher (`npx`, `uvx`, `python`, or `docker`). Default: `npx`. */
  readonly runner?: CompassRunner;
  /** Path to `compass_config.json` injected via `TOOL_COMPASS_CONFIG`. Default: `./compass_config.json`. */
  readonly configPath?: string;
  /** Server key registered in the client manifest. Default: `tool-compass`. */
  readonly serverName?: string;
}

export interface ParsedCompassCliArgs {
  readonly help: boolean;
  readonly mode: CompassMode;
  readonly servers?: StudioServerId[];
  readonly embedder: CompassEmbedder;
  readonly embedUrl?: string;
  readonly embedModel?: string;
  readonly inlineSchemasTopN: number;
  readonly local: boolean;
  readonly localServerPath?: string;
  readonly ttsUrl?: string;
  readonly voiceBackend?: BackendType;
  readonly outPath?: string;
  readonly client?: CompassClient;
  readonly runner: CompassRunner;
  readonly configPath?: string;
  readonly serverName?: string;
}

export class CompassOptionError extends Error {
  readonly exitCode = 1;

  constructor(message: string) {
    super(message);
    this.name = "CompassOptionError";
  }
}

export const VOICE_COMPASS_BACKEND: CompassStdioBackend = Object.freeze({
  type: "stdio",
  command: "npx",
  args: Object.freeze(["-y", "@mcptoolshop/voice-soundboard-mcp"]),
  env: Object.freeze({}),
  default_timeout: 30.0,
  category: "voice",
  description:
    "Voice Soundboard (5 tools, 52 Kokoro/Piper voices across 9 languages, 5 presets, 13 emotions, 6 humor moods): low-latency text-to-speech synthesis, multi-speaker dialogue table-reads, ComedicVoiceDirective v2 prosody, SSML-lite, procedural SFX tags, and -18 LUFS stem mastering.",
  keywords: VOICE_COMPASS_KEYWORDS,
});

export const COMPASS_HELP_TEXT = `Usage: voice-soundboard-mcp compass [options]

Generate a Tool Compass (v2.6.0+) progressive semantic MCP gateway configuration
or MCP client snippet for Voice Soundboard — standalone (--mode solo) or paired
with sibling studio servers (--mode jam-studio, creative-worlds, or full-studio).

Options:
  --mode <jam-studio|creative-worlds|solo|full-studio>
                                        Preset server bundle (default: jam-studio)
  --servers <id,id,...>                 Explicit server subset (voice,jam,humor,storyboard,world,intern,knowledge,polyglot)
  --embedder <ollama|npu|openai-compatible|hash>
                                        Embedding backend (default: ollama; npu targets
                                        Intel AI Boost npu-serve on 127.0.0.1:11491)
  --embed-url <url>                     Override embedding endpoint URL
  --embed-model <model>                 Override embedding model identifier
  --inline-schemas <0..10>              Top-N compass() matches with inlined schemas (default: 2)
  --local                               Point voice backend at local dist/cli.js via node
  --local-server-path <path>            Explicit path to local cli.js (implies --local)
  --tts-url <url>                       Set VOICE_SOUNDBOARD_TTS_URL in voice backend env
  --voice-backend <http|python|mock|none>
                                        Append --backend=<type> to voice backend args
  --out <file.json>                     Atomically write BOM-free UTF-8 compass_config.json to disk
  --client <claude|antigravity|cursor|vscode>
                                        Print MCP client config snippet pointing at tool-compass serve
  --runner <npx|uvx|python|docker>      Gateway launcher for --client (default: npx)
  --config-path <path>                  TOOL_COMPASS_CONFIG path for --client (default: --out path or ./compass_config.json)
  --server-name <name>                  Server key for --client (default: tool-compass)
  -h, --help                            Show this help text and exit 0

Examples:
  voice-soundboard-mcp compass --out compass_config.json
  voice-soundboard-mcp compass --mode creative-worlds --embedder npu --out compass_config.json
  voice-soundboard-mcp compass --out compass_config.json --client antigravity
  voice-soundboard-mcp compass --mode solo --local --embedder hash --client vscode`;

function defaultLocalCliPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(join(here, "..", "dist", "cli.js"));
}

function buildStudioBackendCatalog(opts: {
  local: boolean;
  localServerPath?: string;
  ttsUrl?: string;
  voiceBackend?: BackendType;
}): Record<StudioServerId, CompassStdioBackend> {
  const voiceCommand = opts.local ? "node" : VOICE_COMPASS_BACKEND.command;
  const baseVoiceArgs = opts.local
    ? [opts.localServerPath ?? defaultLocalCliPath()]
    : [...VOICE_COMPASS_BACKEND.args];
  if (opts.voiceBackend) {
    baseVoiceArgs.push(`--backend=${opts.voiceBackend}`);
  }

  const voiceEnv: Record<string, string> = {};
  if (opts.ttsUrl && opts.ttsUrl.trim().length > 0) {
    voiceEnv.VOICE_SOUNDBOARD_TTS_URL = opts.ttsUrl.trim();
  }

  return {
    voice: {
      ...VOICE_COMPASS_BACKEND,
      command: voiceCommand,
      args: baseVoiceArgs,
      env: voiceEnv,
      keywords: [...VOICE_COMPASS_KEYWORDS],
    },
    jam: {
      type: "stdio",
      command: "npx",
      args: ["-y", "-p", "@mcptoolshop/ai-jam-sessions", "ai-jam-sessions-mcp"],
      env: {},
      default_timeout: 60.0,
      category: "music",
      description:
        "AI Jam Sessions (56 tools across Learn, Play, Practice, Sing, Guitar, Build, Score, and Listen): piano, guitar & vocal synthesis, 109 annotated MIDI songs, SVG piano rolls, interactive HTML guitar tablature, CQT PNG spectrograms, and BS.1770-4 LUFS audio QA.",
      keywords: [
        "music",
        "piano",
        "guitar",
        "midi",
        "singing",
        "soundtrack",
        "spectrogram",
        "lufs",
        "ensemble",
      ],
    },
    humor: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@mcptoolshop/sensor-humor"],
      env: {},
      default_timeout: 30.0,
      category: "creative",
      description:
        "Sensor Humor: character-first comedic commentary, writers-room sidekick reactions, playful critiques, mood direction, and ComedicVoiceDirective v2 prosody cues.",
      keywords: [
        "humor",
        "comedy",
        "joke",
        "roast",
        "sidekick",
        "improv",
        "banter",
        "character",
        "mood",
      ],
    },
    storyboard: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@storyboard-os/mcp"],
      env: {},
      default_timeout: 30.0,
      category: "creative",
      description:
        "Storyboard OS (9 C3-safe tools across RPG, Marketing, Cinematic, and Screenplay verticals): inspect, validate, signals, structural diff, 12 Gold templates, C4 Handoff export, Post-C4 compilers, and contrastive patch proposals.",
      keywords: [
        "storyboard",
        "narrative",
        "quest",
        "screenplay",
        "cinematic",
        "marketing",
        "fountain",
        "fdx",
        "handoff",
        "patch",
      ],
    },
    world: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@world-forge/mcp"],
      env: {},
      default_timeout: 30.0,
      category: "creative",
      description:
        "World Forge (7 pure in-memory tools): 2D/2.5D RPG world scaffolding, 89-rule schema validation, export readiness inspection, Unreal pack migration/diffing, and deterministic AI RPG Engine, Godot 4, and UE5 compilation.",
      keywords: [
        "world",
        "world-forge",
        "worldbuilding",
        "rpg",
        "dungeon",
        "godot",
        "unreal",
        "ai-rpg-engine",
        "map",
        "spawn",
      ],
    },
    intern: {
      type: "stdio",
      command: "npx",
      args: ["-y", "ollama-intern-mcp"],
      env: {},
      default_timeout: 120.0,
      category: "analysis",
      description:
        "Ollama Intern (44 job-shaped local-LLM tools): log triage, incident/change/repo briefs & durable packs, hybrid corpus RAG, code review & citations, multi-file refactor plans, and claim verification.",
      keywords: [
        "ollama",
        "intern",
        "local-llm",
        "summarize",
        "batch",
        "analyze",
        "delegate",
        "brief",
        "rag",
      ],
    },
    knowledge: {
      type: "stdio",
      command: "npx",
      args: ["-y", "-p", "@mcptoolshop/repo-knowledge", "rk", "mcp"],
      env: {},
      default_timeout: 30.0,
      category: "search",
      description:
        "Repo Knowledge (30 tools): SQLite + FTS5 relational repository knowledge base, thesis & architecture notes, 80-control security/quality audit evidence, and dogfood intelligence.",
      keywords: [
        "repo",
        "knowledge",
        "fts5",
        "audit",
        "architecture",
        "posture",
        "findings",
        "dogfood",
        "inventory",
      ],
    },
    polyglot: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@mcptoolshop/polyglot-mcp"],
      env: {},
      default_timeout: 180.0,
      category: "translation",
      description:
        "Polyglot MCP: local TranslateGemma multi-language README and Markdown translation with segment-level caching and span pinning.",
      keywords: [
        "translate",
        "translation",
        "readme",
        "i18n",
        "polyglot",
        "languages",
        "markdown",
        "translategemma",
      ],
    },
  };
}

/**
 * Build a `tool-compass` v2.6.0+ gateway configuration object matching `CompassConfig.from_dict()`.
 */
export function buildCompassConfig(
  options: BuildCompassConfigOptions = {},
): CompassGatewayConfig {
  const mode = options.mode ?? "jam-studio";
  if (!(COMPASS_MODES as readonly string[]).includes(mode)) {
    throw new CompassOptionError(
      `Unknown compass --mode "${String(mode)}". Available: ${COMPASS_MODES.join(", ")}.`,
    );
  }

  const embedder = options.embedder ?? "ollama";
  if (!(COMPASS_EMBEDDERS as readonly string[]).includes(embedder)) {
    throw new CompassOptionError(
      `Unknown compass --embedder "${String(embedder)}". Available: ${COMPASS_EMBEDDERS.join(", ")}.`,
    );
  }

  if (
    options.voiceBackend !== undefined &&
    !(VOICE_BACKEND_TYPES as readonly string[]).includes(options.voiceBackend)
  ) {
    throw new CompassOptionError(
      `Unknown --voice-backend "${String(options.voiceBackend)}". Available: ${VOICE_BACKEND_TYPES.join(", ")}.`,
    );
  }

  const inlineSchemasTopN = options.inlineSchemasTopN ?? 2;
  if (
    !Number.isInteger(inlineSchemasTopN) ||
    inlineSchemasTopN < 0 ||
    inlineSchemasTopN > 10
  ) {
    throw new CompassOptionError(
      `Invalid --inline-schemas "${String(inlineSchemasTopN)}". Must be an integer between 0 and 10.`,
    );
  }

  let selectedIds: StudioServerId[];
  if (options.servers !== undefined) {
    const cleaned = options.servers.map((s) => s.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      throw new CompassOptionError(
        `--servers must include at least one server (${STUDIO_SERVER_IDS.join(", ")}).`,
      );
    }
    selectedIds = [];
    for (const raw of cleaned) {
      if (!(STUDIO_SERVER_IDS as readonly string[]).includes(raw)) {
        throw new CompassOptionError(
          `Unknown studio server "${raw}" in --servers. Available: ${STUDIO_SERVER_IDS.join(", ")}.`,
        );
      }
      const typed = raw as StudioServerId;
      if (!selectedIds.includes(typed)) {
        selectedIds.push(typed);
      }
    }
  } else {
    selectedIds = [...COMPASS_PRESET_SERVERS[mode]];
  }

  const local = Boolean(options.local || options.localServerPath);
  const catalog = buildStudioBackendCatalog({
    local,
    localServerPath: options.localServerPath,
    ttsUrl: options.ttsUrl,
    voiceBackend: options.voiceBackend,
  });

  const backends: Record<string, CompassStdioBackend> = {};
  for (const id of selectedIds) {
    backends[id] = catalog[id];
  }

  const base = {
    default_top_k: 6,
    min_confidence: 0.25,
    hybrid_search: true,
    progressive_disclosure: true,
    compass_inline_schemas_top_n: inlineSchemasTopN,
    auto_sync: true,
    backends,
  };

  if (embedder === "ollama") {
    return {
      embedding_provider: "ollama",
      ollama_url: options.embedUrl ?? "http://localhost:11434",
      embedding_model: options.embedModel ?? "nomic-embed-text",
      ...base,
    };
  }

  if (embedder === "npu") {
    return {
      embedding_provider: "ollama",
      ollama_url: options.embedUrl ?? "http://127.0.0.1:11491",
      embedding_model: options.embedModel ?? "bge-base-en-v1.5",
      embedding_query_prefix: "",
      embedding_document_prefix: "",
      ...base,
    };
  }

  if (embedder === "openai-compatible") {
    return {
      embedding_provider: "openai-compatible",
      embedding_base_url: options.embedUrl ?? "http://127.0.0.1:1234",
      embedding_model: options.embedModel ?? "text-embedding-3-small",
      ...base,
    };
  }

  return {
    embedding_provider: "hash",
    ...base,
  };
}

/**
 * Build an MCP client configuration snippet (`mcpServers` or VS Code `mcp.servers`)
 * pointing at `tool-compass serve`.
 */
export function buildCompassClientConfig(
  options: BuildCompassClientConfigOptions = {},
): Record<string, unknown> {
  const client = options.client ?? "claude";
  if (!(COMPASS_CLIENTS as readonly string[]).includes(client)) {
    throw new CompassOptionError(
      `Unknown --client "${String(client)}". Available: ${COMPASS_CLIENTS.join(", ")}.`,
    );
  }

  const runner = options.runner ?? "npx";
  if (!(COMPASS_RUNNERS as readonly string[]).includes(runner)) {
    throw new CompassOptionError(
      `Unknown --runner "${String(runner)}". Available: ${COMPASS_RUNNERS.join(", ")}.`,
    );
  }

  const configPath = options.configPath ?? "./compass_config.json";
  const serverName = options.serverName ?? "tool-compass";

  let serverEntry: Record<string, unknown>;
  if (runner === "npx") {
    serverEntry = {
      command: "npx",
      args: ["-y", "@mcptoolshop/tool-compass", "serve"],
      env: { TOOL_COMPASS_CONFIG: configPath },
    };
  } else if (runner === "uvx") {
    serverEntry = {
      command: "uvx",
      args: ["tool-compass", "serve"],
      env: { TOOL_COMPASS_CONFIG: configPath },
    };
  } else if (runner === "python") {
    serverEntry = {
      command: "tool-compass",
      args: ["serve"],
      env: { TOOL_COMPASS_CONFIG: configPath },
    };
  } else {
    serverEntry = {
      command: "docker",
      args: [
        "run",
        "--rm",
        "-i",
        "-v",
        `${configPath}:/app/compass_config.json:ro`,
        "-e",
        "TOOL_COMPASS_CONFIG=/app/compass_config.json",
        "ghcr.io/mcp-tool-shop-org/tool-compass:gateway",
      ],
    };
  }

  const serversBlock = { [serverName]: serverEntry };
  if (client === "vscode") {
    return { mcp: { servers: serversBlock } };
  }
  return { mcpServers: serversBlock };
}

/**
 * Atomically write a BOM-free UTF-8 `compass_config.json` to `outPath` and return the resolved path.
 */
export function writeCompassConfigFile(
  outPath: string,
  config: CompassGatewayConfig,
): string {
  const resolved = resolve(outPath);
  mkdirSync(dirname(resolved), { recursive: true });
  const tmpPath = `${resolved}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(config, null, 2) + "\n", {
    encoding: "utf8",
  });
  renameSync(tmpPath, resolved);
  return resolved;
}

const VALUE_FLAGS = new Set([
  "--mode",
  "--servers",
  "--embedder",
  "--embed-url",
  "--embed-model",
  "--inline-schemas",
  "--local-server-path",
  "--tts-url",
  "--voice-backend",
  "--out",
  "--client",
  "--runner",
  "--config-path",
  "--server-name",
]);

/**
 * Parse `voice-soundboard-mcp compass` CLI flags (supports both `--flag value` and `--flag=value`).
 */
export function parseCompassCliArgs(
  argv: readonly string[],
): ParsedCompassCliArgs {
  if (argv.includes("--help") || argv.includes("-h")) {
    return {
      help: true,
      mode: "jam-studio",
      embedder: "ollama",
      inlineSchemasTopN: 2,
      local: false,
      runner: "npx",
    };
  }

  const values = new Map<string, string>();
  let local = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token) continue;
    if (token === "--local") {
      local = true;
      continue;
    }

    const eqIdx = token.indexOf("=");
    if (eqIdx > 0) {
      const flag = token.slice(0, eqIdx);
      const val = token.slice(eqIdx + 1);
      if (VALUE_FLAGS.has(flag)) {
        if (!val) {
          throw new CompassOptionError(
            `Missing value for ${flag}. Run "voice-soundboard-mcp compass --help" for usage.`,
          );
        }
        values.set(flag, val);
        continue;
      }
    }

    if (VALUE_FLAGS.has(token)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new CompassOptionError(
          `Missing value for ${token}. Run "voice-soundboard-mcp compass --help" for usage.`,
        );
      }
      values.set(token, next);
      i += 1;
      continue;
    }

    throw new CompassOptionError(
      `Unknown compass option "${token}". Run "voice-soundboard-mcp compass --help" for usage.`,
    );
  }

  const mode = (values.get("--mode") ?? "jam-studio") as CompassMode;
  if (!(COMPASS_MODES as readonly string[]).includes(mode)) {
    throw new CompassOptionError(
      `Unknown compass --mode "${String(mode)}". Available: ${COMPASS_MODES.join(", ")}.`,
    );
  }

  const embedder = (values.get("--embedder") ?? "ollama") as CompassEmbedder;
  if (!(COMPASS_EMBEDDERS as readonly string[]).includes(embedder)) {
    throw new CompassOptionError(
      `Unknown compass --embedder "${String(embedder)}". Available: ${COMPASS_EMBEDDERS.join(", ")}.`,
    );
  }

  const runner = (values.get("--runner") ?? "npx") as CompassRunner;
  if (!(COMPASS_RUNNERS as readonly string[]).includes(runner)) {
    throw new CompassOptionError(
      `Unknown --runner "${String(runner)}". Available: ${COMPASS_RUNNERS.join(", ")}.`,
    );
  }

  let client: CompassClient | undefined;
  const rawClient = values.get("--client");
  if (rawClient !== undefined) {
    if (!(COMPASS_CLIENTS as readonly string[]).includes(rawClient)) {
      throw new CompassOptionError(
        `Unknown --client "${rawClient}". Available: ${COMPASS_CLIENTS.join(", ")}.`,
      );
    }
    client = rawClient as CompassClient;
  }

  let voiceBackend: BackendType | undefined;
  const rawVoiceBackend = values.get("--voice-backend");
  if (rawVoiceBackend !== undefined) {
    if (
      !(VOICE_BACKEND_TYPES as readonly string[]).includes(rawVoiceBackend)
    ) {
      throw new CompassOptionError(
        `Unknown --voice-backend "${rawVoiceBackend}". Available: ${VOICE_BACKEND_TYPES.join(", ")}.`,
      );
    }
    voiceBackend = rawVoiceBackend as BackendType;
  }

  let inlineSchemasTopN = 2;
  const rawInline = values.get("--inline-schemas");
  if (rawInline !== undefined) {
    if (!/^-?\d+$/.test(rawInline.trim())) {
      throw new CompassOptionError(
        `Invalid --inline-schemas "${rawInline}". Must be an integer between 0 and 10.`,
      );
    }
    inlineSchemasTopN = Number.parseInt(rawInline.trim(), 10);
    if (inlineSchemasTopN < 0 || inlineSchemasTopN > 10) {
      throw new CompassOptionError(
        `Invalid --inline-schemas "${rawInline}". Must be an integer between 0 and 10.`,
      );
    }
  }

  let servers: StudioServerId[] | undefined;
  const rawServers = values.get("--servers");
  if (rawServers !== undefined) {
    const parts = rawServers
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) {
      throw new CompassOptionError(
        `--servers must include at least one server (${STUDIO_SERVER_IDS.join(", ")}).`,
      );
    }
    servers = [];
    for (const part of parts) {
      if (!(STUDIO_SERVER_IDS as readonly string[]).includes(part)) {
        throw new CompassOptionError(
          `Unknown studio server "${part}" in --servers. Available: ${STUDIO_SERVER_IDS.join(", ")}.`,
        );
      }
      const typed = part as StudioServerId;
      if (!servers.includes(typed)) {
        servers.push(typed);
      }
    }
  }

  const localServerPath = values.get("--local-server-path");
  if (localServerPath !== undefined) {
    local = true;
  }

  return {
    help: false,
    mode,
    servers,
    embedder,
    embedUrl: values.get("--embed-url"),
    embedModel: values.get("--embed-model"),
    inlineSchemasTopN,
    local,
    localServerPath,
    ttsUrl: values.get("--tts-url"),
    voiceBackend,
    outPath: values.get("--out"),
    client,
    runner,
    configPath: values.get("--config-path"),
    serverName: values.get("--server-name"),
  };
}

/**
 * Execute `voice-soundboard-mcp compass [options]` without calling `process.exit`,
 * returning `{ action, message, writtenPath, exitCode }`.
 */
export function runCompassCliArgs(argv: readonly string[]): {
  action: "compass" | "help" | "error";
  message: string;
  writtenPath?: string;
  exitCode: number;
} {
  try {
    const parsed = parseCompassCliArgs(argv);
    if (parsed.help) {
      return { action: "help", message: COMPASS_HELP_TEXT, exitCode: 0 };
    }

    const gatewayConfig = buildCompassConfig({
      mode: parsed.mode,
      servers: parsed.servers,
      embedder: parsed.embedder,
      embedUrl: parsed.embedUrl,
      embedModel: parsed.embedModel,
      inlineSchemasTopN: parsed.inlineSchemasTopN,
      local: parsed.local,
      localServerPath: parsed.localServerPath,
      ttsUrl: parsed.ttsUrl,
      voiceBackend: parsed.voiceBackend,
    });

    let writtenPath: string | undefined;
    if (parsed.outPath) {
      writtenPath = writeCompassConfigFile(parsed.outPath, gatewayConfig);
    }

    const resolvedConfigPath =
      parsed.configPath ?? writtenPath ?? "./compass_config.json";

    if (parsed.client) {
      const snippet = buildCompassClientConfig({
        client: parsed.client,
        runner: parsed.runner,
        configPath: resolvedConfigPath,
        serverName: parsed.serverName,
      });
      return {
        action: "compass",
        message: JSON.stringify(snippet, null, 2),
        writtenPath,
        exitCode: 0,
      };
    }

    if (writtenPath) {
      return {
        action: "compass",
        message: `Wrote Tool Compass config (${Object.keys(gatewayConfig.backends).join(", ")}) to ${writtenPath}`,
        writtenPath,
        exitCode: 0,
      };
    }

    return {
      action: "compass",
      message: JSON.stringify(gatewayConfig, null, 2),
      exitCode: 0,
    };
  } catch (err) {
    if (err instanceof CompassOptionError) {
      return {
        action: "error",
        message: `voice-soundboard-mcp: ${err.message}`,
        exitCode: err.exitCode,
      };
    }
    throw err;
  }
}
