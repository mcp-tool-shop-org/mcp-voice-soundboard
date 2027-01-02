# Changelog: @mcptoolshop/voice-soundboard-mcp

The full history of the repository, including the Python package, is in the [repository CHANGELOG](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/CHANGELOG.md).

## [1.4.2] - 2027-01-02

- Bounded Streamable HTTP sessions with concurrent session caps, idle TTL eviction, CORS origin validation, and strict JSON-RPC 2.0 error framing (`#69`, `#73`).
- Hardened `HttpBackend` audio format, output path, and remote URL validation alongside Python bridge JSON-RPC contract and `--help` stdout cleanliness (`#67`, `#71`, `#73`, `#74`).
- Enforced test-inclusive TypeScript `typecheck` (`tests/tsconfig.json`) and zero-high-advisory dependency audit in CI (`#68`, `#74`).

## [1.4.1] - 2026-12-29

- Routed `voice_speak` and `voice_dialogue` error payloads through `redactForLog()`, wrapped `voice_status`, `voice_interrupt`, and `voice_inner_monologue` in structured error guards, exposed `PythonBackend.close()` on stdio/signal teardown, honored `VOICE_SOUNDBOARD_BACKEND`, and migrated CLI flag parsing to `node:util` `parseArgs` (`#62`).

## [1.4.0] - 2026-12-14

- Wired `musicalDirective` (`MusicalVoiceDirective` v1) and discriminated `directive` (`ComedicVoiceDirective | MusicalVoiceDirective`) into `voice_speak` and `voice_dialogue`, plus `{ archetype }` speaker casting (`midnight_aside`, `bandstand_affirm`, `bandstand_breath`, `beat_poet`) and `archetype` forwarding on HTTP and Python backends.
- Added post-synthesis 48 kHz stem conditioning (`conditionMusicalStem`) in `voice_speak` and `voice_dialogue`, returning `archetypeUsed`, `musicalReceipt`, sub-400 ms Active-Speech LUFS parity, 3-biquad Figure-8 Ribbon-Mic EQ staging, and optional sandboxed `<cueId>.dry.wav`, `<cueId>.ribbon-dry.wav`, and `<cueId>.receipt.json` exports.

## [1.3.0] - 2026-12-13

- Added `voice-soundboard-mcp compass` CLI subcommand and exported `tool-compass` v2.6.0+ builders (`buildCompassConfig`, `buildCompassClientConfig`, `writeCompassConfigFile`, `parseCompassCliArgs`, `runCompassCliArgs`).
- Added `--mode <jam-studio|creative-worlds|solo|full-studio>` presets, `--servers <csv>` selection across all 8 verified studio MCP backends, `--embedder <ollama|npu|openai-compatible|hash>`, `--local` / `--tts-url` / `--voice-backend` overrides, and `--client <claude|antigravity|cursor|vscode>` x `--runner <npx|uvx|python|docker>` snippet generation while keeping the 5 registered MCP tools and 4-hint annotations unchanged.

## [1.2.0] - 2026-12-12

- Wired `mood`, `prosody`, `directive` (`ComedicVoiceDirective` v2), two-rate setup→punchline timing, `-18.0 LUFS` stem normalization, and `sfx` tag interleaving in `voice_speak`.
- Wired structured `{ voice, mood }` cast entries, `mood`, `sfx`, and `concat` output generation in `voice_dialogue`, and bound `McpServer` version dynamically from `package.json`.
- Forwarded `mood` and `prosody` across `HttpBackend` and `PythonBackend` (including offline flags `VOICE_SOUNDBOARD_DISABLE_AUTO_PIP=1` / `VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD=1` and non-tonal pitch shaping).
- Hardened HTTP transport (`127.0.0.1` default bind, DNS-rebinding `Host` check, `VOICE_SOUNDBOARD_ALLOWED_ORIGINS` CORS scoping, `VOICE_SOUNDBOARD_MCP_AUTH_TOKEN` Bearer auth) and outbound HTTP TTS (`https://` token enforcement + `--redact-outbound`).

## [1.0.3] - 2026-10-15

The first npm release of both packages (`1.0.2` was never published to npm).

- `@mcptoolshop/voice-soundboard-core` and `@mcptoolshop/voice-soundboard-mcp` publish from CI through npm Trusted Publishing, with provenance.
- Each package has its own README. The core package's README described the server; both now match the code: 52 voices (not 48), the eight emotions and their `{emotion}` syntax, the six sound-effect tags, the presets, and how the server picks its speech backend.
- `voice-soundboard-mcp --help` lists the environment variables the server reads (`VOICE_SOUNDBOARD_TTS_URL`, not `_HTTP_URL`) and its real defaults (backend chosen automatically, 1 concurrent synthesis, a 20,000 ms timeout).
- `LICENSE` and `CHANGELOG.md` are in each package, as `files` already listed.
- Includes the 2.5.5 security fixes in `@mcptoolshop/voice-soundboard-core`.
