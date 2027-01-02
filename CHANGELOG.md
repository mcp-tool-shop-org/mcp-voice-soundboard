# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.6.0] - 2027-01-02

### Added
- **Graduated VS Code Extension (`packages/vscode-voice-soundboard` v1.1.0, `#75`):** Graduated `vscode-voice-soundboard` into the monorepo with all 12 commands wired (`Switch Preset`, `Quick Menu`, `SecretStorage` cloud API key management, `Diagnostics`, `Reconnect`), linear Markdown/code speech sanitization, Workspace Trust restrictions, shell-free `execFile` subprocess transport, cryptographic CSP nonces, WCAG 2.2 AA `tablist` sidebar navigation, `@vscode/vsce@^4.1.1` clean packaging (`256x256` `92.3 KB` Marketplace icon), and 127 unit tests.

### Security & Hardening
- **Fail-Closed Untrusted Plugin Refusal, Webhook SSRF & Visualizer Escaping (`voice-soundboard` 2.6.0, `#65`, `#69`, `#70`, `#71`, `#72`):** Refused untrusted plugin source execution without OS-level isolation (`PluginSandbox.execute_code`), validated `SynthesisQueue` webhook URLs against SSRF, hardened Python SSML validation and Orca `espeak` `argv` boundaries, and escaped HTML injection vectors in graph diff and debug visualizer outputs.
- **Streamable HTTP Session Caps, `HttpBackend` Validation & JSON-RPC 2.0 Contracts (`@mcptoolshop/voice-soundboard-mcp` 1.4.2, `#67`, `#69`, `#71`, `#73`, `#74`):** Bounded Streamable HTTP sessions with concurrent caps and TTL eviction, hardened CORS/JSON-RPC 2.0 error framing and `HttpBackend` format/path/URL checks, kept Python bridge `--help` stdout clean prior to setup, and enforced Python MCP JSON-RPC 2.0 protocol compliance.

### Tooling & CI
- **Mypy, Ruff, Test-Inclusive Typecheck, Python Coverage & Docker Gates (`#66`, `#68`, `#72`, `#74`):** Added `mypy` and expanded `ruff` checks across `voice_soundboard`, enforced workspace and test `tsc --noEmit` plus script syntax verification, added Python coverage thresholds, and wired Docker build + dependency audit gates in CI.

## [2.5.12] - 2026-12-29

### Security
- **`PluginSandbox` RestrictedPython + Subprocess Isolation (`voice-soundboard` 2.5.12, `#60`):** Replaced raw CPython `compile()`/`exec()` in `voice_soundboard/security/sandbox.py` with `RestrictedPython.compile_restricted` running inside a `multiprocessing.get_context("spawn")` worker with wall-clock termination, POSIX `RLIMIT_CPU`/`RLIMIT_AS` limits, `_RestrictedUnpickler`, and fail-closed enforcement when `RestrictedPython` is absent or unimplemented strategies (`WASM`, `CONTAINER`) are requested.
- **Output Path Confinement & Embedded Python `MCPServer` Auth/Policy (`#61`):** Confined `VoiceEngine._save_audio` strictly inside `config.output_dir` and validated voice identifiers across `api.py`, `compile.py`, and `mcp/tools.py`; hardened Python `MCPServer` with constant-time bearer token auth, `Origin` checks, fail-closed `MCPPolicy.allows_tool`, `"__anonymous__"` rate-limit bucketing, full `PolicyEnforcer.check_all` + stream tracking, and `CapabilityFlags.ADMIN`-gated `shutdown`.
- **Serverless Callback SSRF, Storage Confinement, VoiceOver `argv` & Audit Severity (`#60`):** Added HTTPS-only DNS-validated IP-pinned no-redirect callback validation and GCS/Azure bucket/prefix confinement in `voice_soundboard/serverless/`; replaced AppleScript string interpolation with static `on run argv` + `--` in `voiceover.py`; fixed `AuditSeverity` numeric rank comparison in `audit.py` so `ERROR`/`CRITICAL` events are never dropped.
- **TypeScript MCP Server Redaction & Guarded Handlers (`@mcptoolshop/voice-soundboard-mcp` 1.4.1, `#62`):** Routed `voice_speak` and `voice_dialogue` `fromError()` / `HttpBackendError` payloads through hardened `redactForLog()` (preserving `traceId` and golden JSON envelope) and wrapped `voice_status`, `voice_interrupt`, and `voice_inner_monologue` in structured error guards.

### Fixed & Changed
- **TypeScript MCP Server Teardown, Interrupt & Env Config (`@mcptoolshop/voice-soundboard-mcp` 1.4.1, `#62`):** Exposed `PythonBackend.close()`, wired idempotent stdio EOF / `transport.onclose` / `SIGINT` / `SIGTERM` teardown, fixed HTTP session retention timer leaks, wired `voice_interrupt` to `backend.interrupt()`, honored `VOICE_SOUNDBOARD_BACKEND` (with `--backend` precedence), and migrated CLI option parsing to strict `node:util` `parseArgs`.
- **Python `ListVoicesTool`, Debug Visualizer & Realtime Buffer (`#61`, `#63`):** Fixed inverted language prefix filter in `ListVoicesTool.execute()`, replaced `HTML_TEMPLATE.format()` in `debug/visualizer.py` with CSS-safe literal replacement + `</script>` escaping, fixed `RealtimeBuffer.write` zero-sample guard when full with `allow_drop=False`, and repaired `voice_soundboard/testing/fixtures.py`.
- **Full Python CI Matrix, Real Node V8 Coverage & Bridge Dedup (`#63`):** Removed stray `--` separator so Node CI emits real V8 `lcov` reports (`packages/mcp-server` coverage raised to `83.27%`, ratcheted at `78/70/78/78`); switched Python CI to full discovery across Python `3.11`, `3.12`, and `3.13` with `pytest-cov` (`1,052` non-soak tests, `0` quarantined, `63%` coverage); deleted orphaned `packages/backend-python/` and synced `atlas/`.

## [2.5.11] - 2026-12-14

### Added
- **Musical & Jazz Prosody Lane (`MusicalVoiceDirective` v1, `@mcptoolshop/voice-soundboard-core` 1.3.0 / `@mcptoolshop/voice-soundboard-mcp` 1.4.0 / `voice-soundboard` 2.5.11):** Zero-dependency TypeScript compiler and 48 kHz post-synthesis DSP pipeline (`schemaVersion: "musical-voice-directive/v1"`, discriminated union `VoiceProsodyDirective`) bridging `ai-jam-sessions` and `dogfood-jazz-sessions` across Kokoro-82M, Piper ONNX VITS, and Chatterbox / Chatterbox-Turbo with deterministic `mulberry32` seeding (`20260710`).
- **Swung-Pocket, 4-Step Acoustic P-Center Pre-Roll & Void-MLU Rest-Slot Scheduler:** KTH tempo-dependent ride-cymbal swing ratios paired with WJD soloist downbeat lag multipliers, Björklund Euclidean `E(5,16)` bossa clave and `E(3,8)` tresillo filters, zero-phase `300–1200 Hz` vowel-band P-center pre-roll estimation (with Japanese `jf_*`/`jm_*` `<= 25 ms` moraic cap), and `150 ms` / `250 ms` guarded Void-MLU rest-slot scheduling.
- **Key/Mode-Aware YIN + TD-PSOLA Formant-Preserving F0 Pitch Centering:** Chord-scale target resolution across 13 jazz modes (`b9` avoid-note exclusion, `bandstand_breath` strict Root/5th lock, Schellenberg two-factor I-R stanza voice-leading), FFT-accelerated YIN CMNDF voiced median F0 tracking, Mandarin (`zf_*`/`zm_*`) lexical-tone protection (`eta = 0`), and Pure-TS `2 * T0` Hann-grain TD-PSOLA pitch shifting.
- **Four Jazz-Club Vocal Archetypes & Chatterbox-Turbo 9-Token Guard:** Coordinated timing, harmonic, timbral, and spatial profiles (`midnight_aside`, `bandstand_affirm`, `bandstand_breath`, `beat_poet`) with `escapeVoiceMarkup` sanitization, `10,000 ms` cumulative `<break>` cap, reciprocal VITS ↔ Kokoro rates, and Chatterbox-Turbo's 9-token acoustic allowlist (`<= 2` per sentence, zero literal bracket leakage to Kokoro/Piper).
- **48 kHz 3-Biquad Figure-8 Ribbon-Mic EQ, Sub-400 ms Active-Speech LUFS & Club Room Staging:** Audio EQ Cookbook DF-II-T cascade (`110 Hz` Butterworth HPF, spherical-wave `190 Hz` distance-scaled proximity lift, `7350 Hz` Bessel LPF yielding `-3.65 dB @ 6.5 kHz`), `< 500 ms` `20 ms` K-weighted VAD loudness normalization + 4x oversampled `-1.0 dBTP` true-peak limiting, equal-power stereo panning, geometric club pre-delays (`16.1 / 12.6 / 9.1 / 7.8 ms`), shared `RT60 = 0.72 s` club reverb bus, and sandboxed `.dry.wav` / `.ribbon-dry.wav` / `.receipt.json` stem export in `voice_speak` and `voice_dialogue`.

## [2.5.10] - 2026-12-13

### Added
- **Tool Compass (`v2.6.0+`) Progressive Semantic Gateway (`@mcptoolshop/voice-soundboard-mcp` 1.3.0 / `voice-soundboard` 2.5.10):** Added `voice-soundboard-mcp compass` and `voice-soundboard compass` CLI subcommands plus exported TypeScript/Python builders (`buildCompassConfig`, `buildCompassClientConfig`, `writeCompassConfigFile` / `build_compass_config`, `build_compass_client_config`, `write_compass_config_file`) matching `CompassConfig.from_dict()`.
- **4 Studio Presets & 8 Verified Backends:** Supports `--mode jam-studio` (default: `voice`, `jam`, `humor`), `--mode creative-worlds` (`voice`, `storyboard`, `world`, `humor`, `intern`), `--mode solo` (`voice`), `--mode full-studio` (all 8 studio MCP servers), and `--servers <csv>`.
- **Pluggable Embedders & Client Snippets:** Supports `--embedder <ollama|npu|openai-compatible|hash>` (including Intel AI Boost `npu-serve` on `127.0.0.1:11491` with `bge-base-en-v1.5`), atomic BOM-free UTF-8 `--out` manifest generation, and `--client <claude|antigravity|cursor|vscode>` across `--runner <npx|uvx|python|docker>`.

## [2.5.9] - 2026-12-12

### Added
- **`ComedicVoiceDirective` v2 & Cross-Engine Prosody (`@mcptoolshop/voice-soundboard-core` 1.2.0 / `voice-soundboard-mcp` 1.2.0):** Shared zero-dependency contract bridging `@mcptoolshop/sensor-humor` and `voice-soundboard-mcp` with reciprocal VITS `length_scale` ↔ Kokoro `speed` conversion, empirical VITS clarity clamps (`noise_scale ∈ [0.35, 0.78]`, `noise_w ∈ [0.40, 0.90]`), Piper ONNX voice alias resolution, slow-rate Kokoro sentence-chunk safety, and cross-linguistic Mandarin (`zf_*`/`zm_*`) tonal F0 protection.
- **13 Public Emotions & 6 Humor Moods:** Added `deadpan`, `sarcastic`, `manic`, `smug`, and `exasperated` emotion spans across TypeScript (`PUBLIC_EMOTIONS`) and Python (`voice_soundboard.compiler.emotion`), plus first-class `mood`, `prosody`, `directive`, and structured `cast: { voice, mood }` support in `voice_speak` and `voice_dialogue`.
- **Pure-TS ITU-R BS.1770-4 / EBU R128 (`-18.0 LUFS`) Stem Mastering:** Normalizes vocal WAV stems (`-18.0 LUFS`, `-1.0 dBTP` ceiling) prior to procedural `[ding]` / `[pop]` / `[tada]` SFX concatenation (`LOUDNESS_TARGETS["agent_speech"] = -18.0` in Python).
- **CI Doc-Drift Gate (`scripts/check-doc-drift.mjs`):** Automated verification locking live voice count (`52`), emotion spans (`13`), SFX tags, and guardrail defaults across `README*.md`, `HANDBOOK.md`, and `site/`.

### Security & Fixed
- Fixed dropped `sfx` execution in `voice_speak`, added W3C percentage (`90%`, `+10%`, `-15%`) `<prosody rate>` parsing and real `<break>`/`<prosody>` synthesis execution in `runPlan`, wired `concat: true` in `voice_dialogue`, and dynamically bound `McpServer` version from `package.json`.
- Hardened HTTP MCP mode (`127.0.0.1` default bind, DNS-rebinding `Host` guard, explicit `VOICE_SOUNDBOARD_ALLOWED_ORIGINS` replacing wildcard `*`, and timing-safe `VOICE_SOUNDBOARD_MCP_AUTH_TOKEN` Bearer auth).
- Enforced `https://` for off-loopback `VOICE_SOUNDBOARD_TTS_TOKEN` HTTP backends, added `--redact-outbound` (`VOICE_SOUNDBOARD_REDACT_OUTBOUND=1`), added `escapeVoiceMarkup` + `10,000 ms` cumulative `<break>`/`[pause]` DoS cap, enforced POSIX `0700`/`0600` artifact permissions, and updated `SECURITY.md` & `PRIVACY.md` disclosures.

## [2.5.8] - 2026-12-08

### Security & Hardening
- Hardened GitHub Actions workflows with minimal `permissions: {}`, `persist-credentials: false`, and full 40-char SHA action pinning, plus weekly OpenSSF Scorecard analysis and OpenSSF Best Practices passing badge ([#50](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/pull/50), [#51](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/pull/51), [#52](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/pull/52), [#53](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/pull/53)).
- Pinned base container digests and `pnpm`/`uv` versions in `Dockerfile` and `Dockerfile.mcp`, added `uv.lock` for locked Python builds, and expanded Dependabot coverage.
- Added property-based fuzz testing (`fuzz/fuzz_soundboard.py`, `tests/test_fuzz_properties.py`, `packages/core/tests/fuzz.test.ts`) and hardened Python input validation and format conversion.

### Fixed
- Fixed stateful global regex in `hasSfxTags` in `@mcptoolshop/voice-soundboard-core` 1.0.5 (with `@mcptoolshop/voice-soundboard-mcp` 1.0.6).

## [2.5.7] - 2026-12-06

### Fixed
- Added explicit 4-hint MCP `ToolAnnotations` across all 5 voice tools in `@mcptoolshop/voice-soundboard-mcp` 1.0.5 ([#48](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/pull/48)).
- Added M8ven Live Score badge ([#47](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/pull/47)), bumped `packages/core` deps ([#46](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/pull/46)), and pinned Atlas 1.28.0 ([#45](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/pull/45)).

## [2.5.6] - 2026-12-01

- fix(deps): resolve all 86 pnpm audit advisories incl. critical cross-spawn and proxy-addr (#42)
- fix(deps): resolve all 8 npm audit vulnerabilities in site/ (lockfile-only) (#43)

## [2.5.5] - 2026-10-14

### Security

- **Three text scans take linear time, and entity decoding no longer double-decodes.** The emotion-span, dialogue speaker-line and SSML tag-stripping patterns backtracked quadratically on long runs of `<`, tags or whitespace. They are now forward-only scans with the same results on valid input, and the new tests, which time each scan on 80,000 to 100,000 characters, fail on the old code. `decodeEntities` decoded `&amp;` first, so `&amp;lt;` came out as `<`; it now decodes `&amp;` last and gives `&lt;`. (CodeQL `js/polynomial-redos`, `js/double-escaping` and `js/incomplete-multi-character-sanitization`.)

### npm packages 1.0.3

The first npm release of both packages (`1.0.2` was never published to npm).

- `@mcptoolshop/voice-soundboard-core` and `@mcptoolshop/voice-soundboard-mcp` publish from CI through npm Trusted Publishing, with provenance.
- Each package has its own README. The core package's README described the server; both now match the code: 52 voices (not 48), the eight emotions and their `{emotion}` syntax, the six sound-effect tags, the presets, and how the server picks its speech backend.
- `voice-soundboard-mcp --help` lists the environment variables the server reads (`VOICE_SOUNDBOARD_TTS_URL`, not `_HTTP_URL`) and its real defaults (backend chosen automatically, 1 concurrent synthesis, a 20,000 ms timeout).
- `LICENSE` and `CHANGELOG.md` are in each package, as `files` already listed.
- Includes the 2.5.5 security fixes in `@mcptoolshop/voice-soundboard-core`.

## [2.5.4] - 2026-10-15

### Changed

- **A GitHub release no longer re-publishes the npm packages.** `npm.yml` runs on every published release, and the releases here are for the Python package, so it re-published `@mcptoolshop/voice-soundboard-core` and `-mcp` at their unchanged 1.0.2 and failed. It now publishes only a package version npm does not have yet, packed with pnpm (so `workspace:*` resolves) and published through npm Trusted Publishing instead of an `NPM_TOKEN` secret.

## [2.5.3] - 2026-10-14

### Changed

- Test fixtures build fake credentials at runtime so secret scanners do not flag them.

## [1.0.2] - 2026-03-25

### Added
- `--version` / `-V` flag to print version and exit
- `--help` / `-h` flag with full CLI usage documentation
- CHANGELOG.md and LICENSE included in npm tarballs

### Fixed
- Health endpoint version was hardcoded at 0.1.2 — now reads from package.json
- SECURITY.md version table updated from 0.x to 1.0.x

## [1.0.0] - 2026-02-27

### Overview

**First stable release.** Structured error contract, Ship Gate audit (46/50), version alignment, and v1 README.

### Added

- **Structured error contract** — all errors now carry `hint` (actionable guidance) and `retryable` (safe to retry?) fields
- `SoundboardError` base class in core — extends `Error` with `code`, `hint`, `retryable`, `cause`
- `fromError()` helper — converts any caught error into a `VoiceErrorResponse`, extracting hint + retryable from `SoundboardError` subclasses
- `toToolError()` pattern in MCP server — converts errors into MCP tool error responses with structured fields, never exposes stack traces
- `wrapError()` utility — wraps unknown thrown values into `SoundboardError`
- `pnpm verify` script (build + test in one command)
- Explicit "No telemetry" privacy statement in README
- SHIP_GATE.md and SCORECARD.md for product quality tracking

### Changed

- All 11 error classes across core and server now extend `SoundboardError`
- `VoiceErrorResponse` schema now includes `hint: string` and `retryable: boolean`
- `voiceSpeak` and `voiceDialogue` handlers migrated from manual `instanceof` chains to `fromError()`
- Golden-contract tests now verify `hint` and `retryable` fields in error responses
- MCP server version string aligned with package version
- Repo description and topics updated (48 voices, 9 languages)

### Fixed

- MCP handshake version was stuck at `0.2.1` — now aligned at `1.0.0`
- Error responses from `BusyError`, `RateLimitError`, `TimeoutError` now correctly report `retryable: true`
- Stale v2.x git tags deleted
- Dependabot cleaned (removed stale pip ecosystem entry)

## [0.2.1] - 2026-02-18

### Fixed

- README in `@mcptoolshop/voice-soundboard-core` npm tarball still showed 12 voices — corrected to 48 voices, 9 languages
- Broken Development section in root README (stray `> Part of MCP Tool Shop` line inside code block)

## [0.2.0] - 2026-02-18

### Overview

**Multilingual expansion** — 48 voices across 9 languages.

### Added

- **48 voices** — expanded from 12 English-only to 48 across 9 languages
- **9 languages** — English US, English UK, Japanese, Mandarin Chinese, Spanish, French, Hindi, Italian, Brazilian Portuguese
- **`getVoicesByLanguage(language)`** — new helper in `@mcptoolshop/voice-soundboard-core` to filter voices by language code
- Language is auto-inferred by the synthesis backend from the voice ID prefix — no caller changes required

### Changed

- `VoiceInfo.accent` field widened from `"american" | "british"` to `string` to accommodate new languages
- `VoiceInfo.language` values now use BCP-47 style codes (`"en-us"`, `"en-gb"`, `"ja"`, `"zh"`, etc.) instead of `"en"`
- Server version string updated to `0.2.0`
- Package descriptions updated to reflect 48 voices and 9 languages

---

## [0.1.0] - 2026-02-13

### Overview

**Initial release** &mdash; Node.js/TypeScript MCP server for text-to-speech.

Complete rewrite from the original Python prototype into a pnpm monorepo with two
publishable npm packages: `@mcp-tool-shop/voice-soundboard-core` and
`@mcp-tool-shop/voice-soundboard-mcp`.

### Packages

- **@mcp-tool-shop/voice-soundboard-core** (v0.1.0) &mdash; Backend-agnostic core library
- **@mcp-tool-shop/voice-soundboard-mcp** (v0.1.0) &mdash; MCP server with CLI

### Added

#### MCP Tools
- `voice_speak` &mdash; Synthesize speech from text with voice, speed, format options
- `voice_dialogue` &mdash; Multi-speaker dialogue synthesis with cast mapping
- `voice_status` &mdash; Engine health, available voices, presets, backend info
- `voice_interrupt` &mdash; Stop/rollback active synthesis
- `voice_inner_monologue` &mdash; Ephemeral micro-utterances (ambient system, opt-in)

#### Core Features
- 12 approved voices (4 American female, 4 American male, 3 British female, 2 British male)
- 5 voice presets (narrator, announcer, whisper, storyteller, assistant)
- 8 emotion spans via `[happy]...[/happy]` inline markup
- SSML-lite parser (`<break>`, `<emphasis>`, `<prosody>`)
- SFX tags (`[ding]`, `[chime]`, `[whoosh]`, `[tada]`, `[error]`, `[click]`)
- Text chunking with sentence/paragraph boundaries
- WAV concatenation for multi-segment output
- Base64 and file-path artifact delivery modes
- Output directory sandboxing with path traversal protection

#### Security & Guardrails
- `SynthesisSemaphore` &mdash; configurable max concurrent synthesis (default 1)
- `ToolRateLimiter` &mdash; per-tool sliding window rate limit (30 calls/60s)
- `withTimeout` &mdash; per-request timeout (default 20s)
- Path traversal protection (resolveOutputDir with symlink checks)
- Secret/PII redaction in logs and error messages
- Synthesis result validation (WAV header, duration, file size)
- Output file retention cleanup (default 4 hours)

#### Backend System
- `Backend` interface with `synthesize()`, `voices()`, `health()`
- MockBackend (built-in, deterministic WAV generation)
- HTTP proxy backend (delegate to external TTS service)
- Python bridge backend (connect to Python Kokoro/Piper engines)

#### Developer Experience
- 342 tests (252 core + 90 server)
- Abuse battery (adversarial input testing)
- CI pipeline: Node.js 20+22 matrix, type-check, npm pack dry-run
- Dependabot for npm dependency updates
- Architecture invariant enforcement (engine never imports compiler)

### Architecture

```
@mcp-tool-shop/voice-soundboard-core
  limits.ts       SHIP_LIMITS consolidation
  schemas.ts      VoiceRequest, VoiceResponse, error codes
  voices.ts       Approved voice registry + presets
  emotion.ts      Emotion span parser
  ssml/           SSML-lite parser
  chunking/       Text chunker
  sfx/            SFX tag parser
  artifact.ts     Output directory sandboxing
  sandbox.ts      Safe filenames, symlink checks
  ambient.ts      AmbientEmitter
  redact.ts       PII/secret redaction

@mcp-tool-shop/voice-soundboard-mcp
  server.ts       MCP tool registration + guardrails
  cli.ts          CLI entrypoint (stdio transport)
  backend.ts      Backend abstraction
  concurrency.ts  SynthesisSemaphore
  rateLimit.ts    ToolRateLimiter
  timeout.ts      withTimeout
  retention.ts    Output cleanup timer
  validation.ts   Result validation
  redact.ts       Server-level redaction
```

---

## Pre-0.1.0 (Python)

The original Python implementation (`voice_soundboard/`) with Compiler-Graph-Engine
architecture is preserved in the repository but is not part of the npm packages.
See git history for the full Python changelog.
