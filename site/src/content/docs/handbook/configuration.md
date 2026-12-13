---
title: Configuration
description: CLI flags, backends, and guardrails.
sidebar:
  order: 5
---

## CLI flags

| Flag | Default | Description |
|------|---------|-------------|
| `--artifact=path\|base64` | `path` | Audio delivery mode |
| `--output-dir=<path>` | `<tmpdir>/voice-soundboard/` | Output directory |
| `--backend=mock\|http\|python\|none` | auto-detect | Backend selection (`http` → `python` → `mock`) |
| `--ambient` | off | Enable inner-monologue system |
| `--max-concurrent=<n>` | `1` | Max concurrent synthesis requests |
| `--timeout=<ms>` | `20000` | Per-request timeout |
| `--retention-minutes=<n>` | `240` | Auto-cleanup age (0 to disable) |
| `--host=<addr>` | `127.0.0.1` | HTTP bind host when `PORT` is set |
| `--redact-outbound` | off | Scrub secrets/PII before sending text to HTTP TTS backends |

## Tool Compass subcommand (`voice-soundboard-mcp compass`)

Generate a `compass_config.json` manifest matching `CompassConfig.from_dict()` (`tool-compass >= 2.6.0`) or print an MCP client snippet:

| Flag | Default | Description |
|------|---------|-------------|
| `--mode <preset>` | `jam-studio` | `jam-studio` (`voice`, `jam`, `humor`), `creative-worlds` (`voice`, `storyboard`, `world`, `humor`, `intern`), `solo` (`voice`), or `full-studio` (all 8) |
| `--servers <csv>` | — | Explicit server subset overriding `--mode` (`voice,jam,humor,storyboard,world,intern,knowledge,polyglot`) |
| `--embedder <backend>` | `ollama` | `ollama` (`nomic-embed-text`), `npu` (`127.0.0.1:11491`, `bge-base-en-v1.5`), `openai-compatible`, or `hash` |
| `--inline-schemas <0..10>` | `2` | Top-N `compass()` matches that inline full JSON schemas automatically |
| `--local` | off | Point `voice` backend at local `dist/cli.js` via `node` |
| `--tts-url <url>` | — | Set `VOICE_SOUNDBOARD_TTS_URL` in `backends.voice.env` |
| `--out <file.json>` | — | Atomically write BOM-free UTF-8 `compass_config.json` |
| `--client <client>` | — | Emit MCP client config (`claude`, `antigravity`, `cursor`, or `vscode`) |
| `--runner <runner>` | `npx` | Gateway launcher for `--client` (`npx`, `uvx`, `python`, or `docker`) |
| `--config-path <path>` | `./compass_config.json` | `TOOL_COMPASS_CONFIG` path for `--client` |

## Environment variables

Environment variables have lower precedence than explicit CLI flags.

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | — | Set to enable HTTP transport mode |
| `VOICE_SOUNDBOARD_HOST` | `127.0.0.1` | HTTP bind host (same as `--host`) |
| `VOICE_SOUNDBOARD_ALLOWED_ORIGINS` | — | Comma-separated CORS Origin allowlist for HTTP mode |
| `VOICE_SOUNDBOARD_MCP_AUTH_TOKEN` | — | Bearer token required on `/mcp` (mandatory off-loopback) |
| `VOICE_SOUNDBOARD_TTS_URL` | — | HTTP backend URL (`https://` required off-loopback with token) |
| `VOICE_SOUNDBOARD_TTS_TOKEN` | — | HTTP backend auth token |
| `VOICE_SOUNDBOARD_REDACT_OUTBOUND` | `0` | Set to `1` to redact secrets/PII before HTTP TTS calls |
| `VOICE_SOUNDBOARD_HTTP_TIMEOUT` | `15000` | HTTP backend timeout in ms |
| `VOICE_SOUNDBOARD_OUTPUT_DIR` | OS temp dir | Output directory for Python bridge |
| `VOICE_SOUNDBOARD_AMBIENT_ENABLED` | `0` | Set to `1` to enable ambient mode |
| `VOICE_SOUNDBOARD_PYTHON` | `python` | Python command for python backend |
| `VOICE_SOUNDBOARD_PYTHON_MODULE` | `soundboard_bridge` | Python bridge module path |

## Backends

**Mock** (default) — Built-in backend that generates silent WAV files. Zero setup, useful for development and testing.

**HTTP proxy** — Forward synthesis requests to an external TTS API. Set `--backend=http` and the `VOICE_SOUNDBOARD_TTS_URL` environment variable.

**Python bridge** — Connect to a Python-based TTS engine (Kokoro, Coqui, etc.) via a bridge process. Set `--backend=python`. The server auto-detects Python availability when no explicit backend is set.

## Guardrails

Built-in safety features that cannot be disabled:

- **Rate limiting** — Sliding window rate limiter per tool
- **Concurrency semaphore** — Controls max concurrent synthesis requests
- **Request timeouts** — Per-request timeout with configurable duration
- **Path traversal protection** — Output directory sandboxing
- **Secret redaction** — PII and secret patterns are redacted from inner monologue output

## Privacy

No telemetry. This tool collects no usage data, sends no analytics, and makes no network requests except to the TTS backend you configure. All processing is local.
