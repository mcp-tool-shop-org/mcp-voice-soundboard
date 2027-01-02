# Changelog

All notable changes to the **Voice Soundboard** VS Code extension (`vscode-voice-soundboard`) are documented in this file.

## [1.1.0] - 2027-01-02

### Added
- **Graduated into `mcp-tool-shop-org/mcp-voice-soundboard` monorepo** (`packages/vscode-voice-soundboard`) alongside `@mcptoolshop/voice-soundboard-core` and `@mcptoolshop/voice-soundboard-mcp` (52 voices across 9 languages).
- **6 new commands (12 total):** `Switch Preset` (`voiceSoundboard.setPreset`), `Quick Menu` (`voiceSoundboard.showQuickMenu`, wired to Status Bar click), `Set Cloud API Key (Secure SecretStorage)` (`voiceSoundboard.setApiKey`), `Clear Cloud API Key` (`voiceSoundboard.clearApiKey`), `Show Backend Diagnostics` (`voiceSoundboard.diagnostics`), and `Start / Reconnect Backend` (`voiceSoundboard.reconnect`), plus editor right-click context menu integration for `Speak Selection`.
- **Code & Markdown speech sanitizer** (`voiceSoundboard.cleanMarkdownAndComments`, enabled by default) stripping fenced blocks, Markdown syntax, JSDoc tags, docstrings, and inline comment markers before speaking editor selections.
- **VS Code `SecretStorage` API key management** with automatic one-way migration and cleanup of legacy plaintext `voiceSoundboard.openaiApiKey` entries from `settings.json`.
- **VS Code Workspace Trust capabilities** (`untrustedWorkspaces: "limited"`) gating local Python subprocess spawning and workspace `pythonPath` / `autoStart` overrides until trusted.
- **WCAG 2.2 AA accessibility overhaul:** keyboard-navigable ARIA `tablist`/`tab`/`tabpanel` sidebar (`ArrowLeft`, `ArrowRight`, `Home`, `End`), polite live status and voice-count announcements, `:focus-visible` focus rings, `prefers-reduced-motion` rules, dynamic language/accent/gender filter chips, and accessible Status Bar state labels.

### Fixed
- **Critical `.vsix` webview asset bundling fix:** relocated sidebar stylesheet and client script from `src/views/webview/` (excluded by `.vscodeignore`) into `media/webview/` with narrow `localResourceRoots` and contract test coverage.
- **Command registration parity:** registered `voiceSoundboard.exportDialogue` in `src/extension.ts` and added a manifest-to-handler contract test covering all 12 contributed commands.
- **Process & CSP hardening:** replaced shell-interpolating `exec()` in Python setup probing with `execFile()`, isolated Windows PowerShell audio playback paths via environment variables, replaced `Math.random()` webview nonces with `crypto.randomBytes(24).toString("base64url")`, and removed inline styles under strict webview CSP.

## [1.0.2] - 2026-03-25

### Added
- 5 additional version consistency tests (semver, >= 1.0.0, CHANGELOG, publisher, engine)

## [1.0.1] - 2026-03-25

### Fixed
- SHA-pin CI workflow actions (checkout, setup-node, codecov, gh-release, pages actions) for supply chain security

### Added
- Version alignment test suite (3 tests)

## [1.0.0] - 2026-02-27

### Added
- SECURITY.md with real data scope (TTS backends, audio playback, API key handling)
- README threat model paragraph (Security & Data Scope section)
- `verify` script for one-command test + lint + build + package
- Dependency audit job in CI
- CI coverage reporting with Codecov upload
- SHIP_GATE.md and SCORECARD.md (Shipcheck compliance)

### Changed
- Bumped to 1.0.0 — production ready

## [0.3.1] - 2026-02-27

### Added
- **Unit tests:** 102 tests across 7 files — config, MCP client/lifecycle, audio player, commands, backend setup, SidebarProvider
- Vitest configuration with vscode module mock
- Exported `parseToolResult` and `formatVttTime` for testability

## [0.3.0] - 2026-02-26

### Fixed
- **Security:** Replaced innerHTML with safe DOM construction in voice cards and setup banner (XSS prevention)
- **Security:** Switched audio player from shell `exec` to `spawn` with args array (shell injection prevention)
- **Bug:** `findPython` race condition — parallel exec calls could resolve multiple times; now sequential
- **Bug:** Dialogue playback can now be cancelled mid-sequence via Stop button (AbortController)
- **Bug:** Error status chip timeout stacking — rapid errors no longer queue conflicting resets
- **Bug:** Speaking button state now correctly resets when dialogue is cancelled mid-playback

## [0.2.2] - 2026-02-27

### Added
- Publish workflow for automated VSIX packaging and Marketplace release

## [0.2.1] - 2026-02-23

### Added
- **Dialogue export as WebVTT** — synthesize dialogue lines and export as `.vtt` subtitle file with cumulative timecodes and voice tags
- "Export VTT" button in the Dialogue tab alongside "Play All"
- Command Palette entry: `Voice Soundboard: Export Dialogue as WebVTT`

### Fixed
- README Settings table: backend default now correctly shows `python` (was `mock`)

## [0.2.0] - 2026-02-19

### Changed
- Default backend switched from `mock` to `python` (local Kokoro TTS, free)
- First-run setup flow: detects Python, prompts Kokoro install, offers cloud fallback

### Added
- `voiceSoundboard.openaiApiKey` setting for cloud TTS (OpenAI) fallback
- `voiceSoundboard.pythonPath` setting for custom Python path
- Setup banner in sidebar when backend needs configuration
- Status bar "Setup required" state with gear icon

## [0.1.0] - 2026-02-19

### Added
- Sidebar panel with Speak, Voices, and Dialogue tabs
- 48 voices across 9 languages with search and filter
- 5 presets: Assistant, Narrator, Announcer, Storyteller, Whisper
- Multi-speaker dialogue editor with cast assignment
- Cross-platform audio playback (Windows, macOS, Linux)
- Bundled MCP server (auto-starts on activation)
- Commands: Speak Text, Speak Selection, Stop, Change Voice, Toggle Panel
- Status bar indicator showing connection state
- Keyboard shortcut: Ctrl+Shift+S to speak selection
