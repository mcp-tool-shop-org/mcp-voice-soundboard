<p align="center">
  <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/README.ja.md">日本語</a> | <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/README.zh.md">中文</a> | <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/README.es.md">Español</a> | <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/README.fr.md">Français</a> | <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/README.hi.md">हिन्दी</a> | <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/README.it.md">Italiano</a> | <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/README.pt-BR.md">Português (BR)</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/vscode-voice-soundboard/readme.png" alt="Voice Soundboard" width="400" />
</p>

<p align="center">
  <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/actions/workflows/ci.yml"><img src="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=mcp-tool-shop.vscode-voice-soundboard"><img src="https://img.shields.io/visual-studio-marketplace/v/mcp-tool-shop.vscode-voice-soundboard.svg?label=marketplace" alt="VS Code Marketplace"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=mcp-tool-shop.vscode-voice-soundboard"><img src="https://img.shields.io/visual-studio-marketplace/i/mcp-tool-shop.vscode-voice-soundboard.svg?label=installs" alt="Installs"></a>
  <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
  <a href="https://mcp-tool-shop-org.github.io/mcp-voice-soundboard/"><img src="https://img.shields.io/badge/Landing_Page-live-blue" alt="Landing Page"></a>
</p>

Local-first text-to-speech inside VS Code with 52 voices across 9 languages, expressive presets, code/Markdown speech sanitization, and multi-speaker WebVTT dialogue export — powered by [MCP Voice Soundboard](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard).

## Highlights

- **Accessible Sidebar Studio (`WCAG 2.2 AA`)** — Speak, Voices, and Dialogue tabs with full keyboard `ArrowLeft`/`ArrowRight`/`Home`/`End` navigation, roving `tabindex`, polite screen-reader live regions, and `prefers-reduced-motion` support.
- **52 Voices Across 9 Languages** — Filter dynamically by language, accent, gender, or free-text search across English, Japanese, Mandarin, Spanish, French, Hindi, Italian, Portuguese, and British/American variants, with one-click **Preview** and **Use** actions.
- **5 Expressive Presets** — Switch instantaneously between *Assistant*, *Narrator*, *Announcer*, *Storyteller*, and *Whisper* from the sidebar, Command Palette, or Status Bar Quick Menu.
- **Smart Code & Markdown Sanitization** — `Speak Selection` (`Ctrl+Shift+S` or editor right-click menu) optionally strips fenced code blocks, Markdown syntax, JSDoc tags, and inline `//`, `/* */`, `#`, and `--` comments before synthesis.
- **Multi-Speaker Dialogue & WebVTT Export** — Draft multi-character scripts, map each speaker to a distinct voice, audition lines in sequence with instant cancellation, and export timed `.vtt` subtitle tracks (`<v Speaker>`).
- **Secure by Default** — Enforces VS Code Workspace Trust for local Python backend execution, stores cloud TTS credentials in OS-backed VS Code `SecretStorage` (automatically migrating legacy plaintext settings), and uses shell-free process invocation across Windows, macOS, and Linux.

## Quick Start

1. Install **Voice Soundboard** from the VS Code Marketplace.
2. Open a trusted workspace — the bundled MCP Voice Soundboard client connects automatically (or run **Voice Soundboard: Start / Reconnect Backend**).
3. Click the microphone icon in the Activity Bar (or click the **Voice Soundboard** Status Bar item to open the Quick Menu).
4. Highlight text in any editor and press `Ctrl+Shift+S` (macOS: `Cmd+Shift+S`), or type into the **Speak** tab and click **Speak**.

## Commands

| Command | Shortcut / Context | Description |
|---------|--------------------|-------------|
| `Voice Soundboard: Speak Text...` | Command Palette | Prompt for text and synthesize immediately |
| `Voice Soundboard: Speak Selection` | `Ctrl+Shift+S` / Editor Context Menu | Speak selected editor text (with optional Markdown/comment cleanup) |
| `Voice Soundboard: Stop Speaking` | Command Palette / Sidebar | Cancel active speech or multi-speaker dialogue playback |
| `Voice Soundboard: Change Voice` | Command Palette / Quick Menu | Search and select active default voice from all 52 voices |
| `Voice Soundboard: Switch Preset` | Command Palette / Quick Menu | Switch active delivery preset (*Assistant*, *Narrator*, *Announcer*, *Storyteller*, *Whisper*) |
| `Voice Soundboard: Toggle Soundboard Panel` | Command Palette | Focus or toggle the Voice Soundboard sidebar view |
| `Voice Soundboard: Export Dialogue as WebVTT` | Command Palette / Dialogue Tab | Synthesize a multi-speaker dialogue script and save cumulative `.vtt` captions |
| `Voice Soundboard: Quick Menu` | Status Bar Click | One-click hub for speaking, switching voices/presets, diagnostics, and backend controls |
| `Voice Soundboard: Set Cloud API Key (Secure SecretStorage)` | Command Palette / Quick Menu | Store cloud TTS API credentials in VS Code `SecretStorage` |
| `Voice Soundboard: Clear Cloud API Key` | Command Palette | Remove stored cloud TTS API credentials from `SecretStorage` |
| `Voice Soundboard: Show Backend Diagnostics` | Command Palette / Quick Menu | Print sanitized Python/Kokoro/MCP readiness diagnostics to the Output panel |
| `Voice Soundboard: Start / Reconnect Backend` | Command Palette / Quick Menu | Start or restart the MCP Voice Soundboard backend connection |

## Dialogue & WebVTT Subtitle Export

Format multi-speaker scripts in the **Dialogue** tab using `Speaker: Line` syntax:

```text
Narrator: Welcome back to the build log.
Alice: All twelve commands pass contract checks.
Bob: Ship the release candidate.
```

Assign each speaker to any voice in the cast table, click **Play All** to audition the conversation, or click **Export VTT** (or run `Voice Soundboard: Export Dialogue as WebVTT`) to generate a standards-compliant [WebVTT](https://developer.mozilla.org/en-US/docs/Web/API/WebVTT_API) file with cumulative audio durations and `<v Speaker>` voice tags.

## Settings

| Setting | Default | Description |
|---------|---------|-------------|
| `voiceSoundboard.defaultVoice` | `"bm_george"` | Default voice identifier used for speech synthesis |
| `voiceSoundboard.speed` | `1.0` | Playback and synthesis speed multiplier (`0.5` – `2.0`) |
| `voiceSoundboard.backend` | `"python"` | TTS engine backend (`"python"` local Kokoro, `"http"` cloud endpoint, or `"mock"`) |
| `voiceSoundboard.autoStart` | `true` | Automatically connect to the MCP backend on activation (restricted in untrusted workspaces) |
| `voiceSoundboard.format` | `"wav"` | Output audio container format (`"wav"`, `"mp3"`, `"ogg"`) |
| `voiceSoundboard.cleanMarkdownAndComments` | `true` | Strip Markdown formatting, code fences, and comment markers when speaking editor selections |
| `voiceSoundboard.pythonPath` | `""` | Explicit path to Python 3.10+ executable (auto-detected when empty; restricted in untrusted workspaces) |
| `voiceSoundboard.openaiApiKey` | `""` | *Deprecated in v1.1.0* — automatically migrated into VS Code `SecretStorage` and cleared from `settings.json` on startup |

## Security & Data Scope

- **Local backend (`python`, default):** Runs Kokoro TTS locally on your machine with zero external network egress.
- **Workspace Trust:** Untrusted workspaces run in limited mode (`voiceSoundboard.pythonPath` and `voiceSoundboard.autoStart` restricted; local Python subprocess spawning disabled until trusted).
- **Secret handling:** Cloud API keys live exclusively in VS Code `SecretStorage` and never appear in diagnostics logs.
- **Process safety:** Python probing and cross-platform audio playback use argument-array `execFile`/`spawn` and environment-isolated paths with strict `crypto.randomBytes` webview CSP nonces. See [SECURITY.md](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/SECURITY.md).
- **Zero telemetry:** No usage analytics or telemetry leave your editor.

## License

MIT — see [LICENSE](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/LICENSE).

---

<p align="center">
  Built by <a href="https://mcp-tool-shop.github.io/">MCP Tool Shop</a>
</p>
