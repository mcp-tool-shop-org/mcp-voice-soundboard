<p align="center">
  <a href="README.ja.md">日本語</a> | <a href="README.zh.md">中文</a> | <a href="README.es.md">Español</a> | <a href="README.fr.md">Français</a> | <a href="README.hi.md">हिन्दी</a> | <a href="README.it.md">Italiano</a> | <a href="README.pt-BR.md">Português (BR)</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/mcp-voice-soundboard/readme.png" alt="MCP Voice Soundboard" width="400">
</p>

<p align="center">
  <a href="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/actions/workflows/ci.yml"><img src="https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@mcptoolshop/voice-soundboard-mcp"><img src="https://img.shields.io/npm/v/@mcptoolshop/voice-soundboard-mcp" alt="npm"></a>
  <a href="https://codecov.io/gh/mcp-tool-shop-org/mcp-voice-soundboard"><img src="https://img.shields.io/codecov/c/github/mcp-tool-shop-org/mcp-voice-soundboard" alt="Coverage"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
  <a href="https://mcp-tool-shop-org.github.io/mcp-voice-soundboard/"><img src="https://img.shields.io/badge/Landing_Page-live-blue" alt="Landing Page"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/mcp-tool-shop-org/mcp-voice-soundboard"><img src="https://api.scorecard.dev/projects/github.com/mcp-tool-shop-org/mcp-voice-soundboard/badge" alt="OpenSSF Scorecard"></a>
  <a href="https://www.bestpractices.dev/projects/17811"><img src="https://www.bestpractices.dev/projects/17811/badge" alt="OpenSSF Best Practices"></a>
</p>

[![M8ven Score](https://m8ven.ai/badge/mcp/mcp-tool-shop-org/mcp-voice-soundboard)](https://m8ven.ai/mcp/mcp-tool-shop-org/mcp-voice-soundboard?s=readme)

<p align="center">
  52 voices &bull; 9 languages &bull; 5 presets &bull; 13 emotions &bull; 6 humor moods &bull; -18 LUFS mastering &bull; SSML-lite &bull; SFX tags &bull; multi-speaker dialogue<br>
  Swappable TTS backends. Guardrails built in. Ships as a single <code>npx</code> command.
</p>

---

## Highlights

- **MCP native** &mdash; stdio and hardened loopback HTTP transport, works with Claude Desktop, Cursor, and any MCP client
- **5 tools** &mdash; `voice_speak`, `voice_dialogue`, `voice_status`, `voice_interrupt`, `voice_inner_monologue`
- **52 approved voices, 9 languages** &mdash; English (American + British), Japanese, Mandarin, Spanish, French, Hindi, Italian, Brazilian Portuguese. Curated presets: `narrator`, `announcer`, `whisper`, `storyteller`, `assistant`
- **Emotion spans, comedic & musical/jazz prosody** &mdash; 13 emotions via `{joy}...{/joy}` / `{deadpan}...{/deadpan}` inline markup, 6 comedic moods (`dry`, `roast`, `chaotic`, `cheeky`, `cynic`, `zoomer`), `ComedicVoiceDirective` v2 (`sensor-humor`), and `MusicalVoiceDirective` v1 (`midnight_aside`, `bandstand_affirm`, `bandstand_breath`, `beat_poet` with KTH swung-pocket scheduling, YIN + TD-PSOLA pitch centering, and 48 kHz 3-biquad ribbon-mic staging for `ai-jam-sessions`)
- **EBU R128 (`-18.0 LUFS`) stem mastering** &mdash; zero-dependency ITU-R BS.1770-4 loudness normalization before `[ding]` / `[pop]` / `[tada]` SFX stitching
- **SSML-lite** &mdash; `<break>`, `<emphasis>`, `<prosody>` with exact intra-utterance pause buffers and per-clause rate changes
- **SFX tags** &mdash; `[ding]`, `[chime]`, `[whoosh]`, `[tada]`, `[pop]`, `[click]` inline sound effects
- **Multi-speaker dialogue** &mdash; `Speaker: line` format with auto-cast, per-speaker `{ voice, mood }`, SFX, and pause directives
- **Guardrails** &mdash; rate limiting, concurrency semaphore, request timeouts, 10s cumulative break cap, markup escaping, path traversal protection, `127.0.0.1` HTTP bind + Origin/Bearer auth, and secret redaction
- **Swappable backends** &mdash; Mock (built-in), HTTP proxy, Python Kokoro/Piper bridge, or bring your own

## Quick Start

```bash
npx @mcptoolshop/voice-soundboard-mcp
```

Or install globally:

```bash
npm install -g @mcptoolshop/voice-soundboard-mcp
voice-soundboard-mcp
```

### Claude Desktop / MCP Client Config

Add to your MCP client configuration (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "voice-soundboard": {
      "command": "npx",
      "args": ["-y", "@mcptoolshop/voice-soundboard-mcp"]
    }
  }
}
```

With options:

```json
{
  "mcpServers": {
    "voice-soundboard": {
      "command": "npx",
      "args": [
        "-y", "@mcptoolshop/voice-soundboard-mcp",
        "--artifact=path",
        "--output-dir=/tmp/voice-output",
        "--timeout=30000",
        "--max-concurrent=2"
      ]
    }
  }
}
```

### Tool Compass Progressive Discovery (`v2.6.0+`)

When running Voice Soundboard alongside sibling studio MCP servers (`ai-jam-sessions`, `sensor-humor`, `storyboard-os`, `world-forge`, `ollama-intern-mcp`, `repo-knowledge`, `polyglot-mcp`), use the built-in `compass` subcommand to generate a [`@mcptoolshop/tool-compass`](https://www.npmjs.com/package/@mcptoolshop/tool-compass) progressive semantic gateway manifest and client snippet:

```bash
# Write compass_config.json (default --mode jam-studio: voice + jam + humor)
npx @mcptoolshop/voice-soundboard-mcp compass --out compass_config.json

# Intel AI Boost NPU embeddings (npu-serve on 127.0.0.1:11491) + Antigravity client config
npx @mcptoolshop/voice-soundboard-mcp compass \
  --mode creative-worlds \
  --embedder npu \
  --out compass_config.json \
  --client antigravity
```

Available presets (`--mode`): `jam-studio` (`voice`, `jam`, `humor`), `creative-worlds` (`voice`, `storyboard`, `world`, `humor`, `intern`), `solo` (`voice`), and `full-studio` (all 8 servers), or pass `--servers voice,humor` for a custom subset. Python CLI users can run `voice-soundboard compass` with identical flags.

## MCP Tools

### `voice_speak`

Synthesize speech from text.

```
text?:        "Hello world!"       # Optional when directive or musicalDirective is supplied
voice?:       "am_fenrir"          # Voice ID, preset, mood, jazz archetype, or Piper ONNX voice alias
speed?:       1.0                  # 0.5 - 2.0
mood?:        "dry"                # Humor mood: dry | roast | chaotic | cheeky | cynic | zoomer
prosody?:     { ... }              # Cross-engine ProsodyEnvelope (setup/punchline rates, F0, beat ms)
directive?:   { ... }              # ComedicVoiceDirective v2 or MusicalVoiceDirective v1 payload
musicalDirective?: { ... }         # MusicalVoiceDirective v1 (pocket, harmony, TD-PSOLA, 48 kHz ribbon EQ)
format?:      "wav"                # wav | mp3 | ogg | raw
artifactMode?: "path"              # path | base64
outputDir?:   "subdir"             # Subdirectory within output root
sfx?:         true                 # Enable [ding], [chime], [pop], etc.
```

### `voice_dialogue`

Multi-speaker dialogue synthesis.

```
script:       "Alice: Hello!\nBob: Hey there!"
cast?:        { "Alice": "af_sky", "Bob": "am_fenrir" }
speed?:       1.0
concat?:      true                 # Combine into single file
debug?:       true                 # Include cue_sheet
artifactMode?: "path"             # path | base64
outputDir?:   "subdir"            # Subdirectory within output root
```

### `voice_status`

Returns engine health, available voices, presets, and backend info. No arguments.

### `voice_interrupt`

Stop or rollback active synthesis.

```
streamId?:    "stream-123"
reason?:      "user_spoke"         # user_spoke | context_change | timeout | manual
```

### `voice_inner_monologue`

Ephemeral micro-utterances for ambient narration. Requires `--ambient` flag or `VOICE_SOUNDBOARD_AMBIENT_ENABLED=1`.

```
text:         "Interesting..."     # Max 500 chars, auto-redacted
category?:    "thinking"           # general | thinking | observation | debug
```

## Voices

52 voices across 9 languages. Language is auto-inferred from the voice ID prefix — no configuration required.

| Prefix | Language |
|--------|----------|
| `af_` / `am_` | English (American) |
| `bf_` / `bm_` | English (British) |
| `jf_` / `jm_` | Japanese |
| `zf_` / `zm_` | Mandarin Chinese |
| `ef_` / `em_` | Spanish |
| `ff_` | French |
| `hf_` / `hm_` | Hindi |
| `if_` / `im_` | Italian |
| `pf_` / `pm_` | Brazilian Portuguese |

### English — American

| ID | Name | Gender | Style |
|----|------|--------|-------|
| `af_alloy` | Alloy | Female | Balanced |
| `af_aoede` | Aoede | Female | Musical |
| `af_bella` | Bella | Female | Warm |
| `af_heart` | Heart | Female | Caring |
| `af_jessica` | Jessica | Female | Professional |
| `af_kore` | Kore | Female | Youthful |
| `af_nicole` | Nicole | Female | Soft |
| `af_nova` | Nova | Female | Bright |
| `af_river` | River | Female | Calm |
| `af_sarah` | Sarah | Female | Clear |
| `af_sky` | Sky | Female | Airy |
| `am_echo` | Echo | Male | Resonant |
| `am_eric` | Eric | Male | Confident |
| `am_fenrir` | Fenrir | Male | Powerful |
| `am_liam` | Liam | Male | Friendly |
| `am_michael` | Michael | Male | Deep |
| `am_onyx` | Onyx | Male | Smooth |
| `am_puck` | Puck | Male | Playful |

### English — British

| ID | Name | Gender | Style |
|----|------|--------|-------|
| `bf_alice` | Alice | Female | Proper |
| `bf_emma` | Emma | Female | Refined |
| `bf_isabella` | Isabella | Female | Warm |
| `bf_lily` | Lily | Female | Gentle |
| `bm_daniel` | Daniel | Male | Sophisticated |
| `bm_fable` | Fable | Male | Storytelling |
| `bm_george` | George | Male | Authoritative |
| `bm_lewis` | Lewis | Male | Friendly |

### Japanese

| ID | Name | Gender | Style |
|----|------|--------|-------|
| `jf_alpha` | Alpha | Female | Clear |
| `jf_gongitsune` | Gongitsune | Female | Storytelling |
| `jf_nezumi` | Nezumi | Female | Gentle |
| `jf_tebukuro` | Tebukuro | Female | Warm |
| `jm_kumo` | Kumo | Male | Calm |

### Mandarin Chinese

| ID | Name | Gender | Style |
|----|------|--------|-------|
| `zf_xiaobei` | Xiaobei | Female | Bright |
| `zf_xiaoni` | Xiaoni | Female | Gentle |
| `zf_xiaoxiao` | Xiaoxiao | Female | Clear |
| `zf_xiaoyi` | Xiaoyi | Female | Warm |
| `zm_yunjian` | Yunjian | Male | Authoritative |
| `zm_yunxi` | Yunxi | Male | Friendly |
| `zm_yunxia` | Yunxia | Male | Calm |
| `zm_yunyang` | Yunyang | Male | Confident |

### Spanish

| ID | Name | Gender | Style |
|----|------|--------|-------|
| `ef_dora` | Dora | Female | Warm |
| `em_alex` | Alex | Male | Confident |
| `em_santa` | Santa | Male | Jolly |

### French

| ID | Name | Gender | Style |
|----|------|--------|-------|
| `ff_siwis` | Siwis | Female | Refined |

### Hindi

| ID | Name | Gender | Style |
|----|------|--------|-------|
| `hf_alpha` | Alpha | Female | Clear |
| `hf_beta` | Beta | Female | Warm |
| `hm_omega` | Omega | Male | Deep |
| `hm_psi` | Psi | Male | Calm |

### Italian

| ID | Name | Gender | Style |
|----|------|--------|-------|
| `if_sara` | Sara | Female | Warm |
| `im_nicola` | Nicola | Male | Confident |

### Brazilian Portuguese

| ID | Name | Gender | Style |
|----|------|--------|-------|
| `pf_dora` | Dora | Female | Warm |
| `pm_alex` | Alex | Male | Confident |
| `pm_santa` | Santa | Male | Jolly |

### Presets

| Preset | Voice | Speed | Description |
|--------|-------|-------|-------------|
| `narrator` | `bm_george` | 0.95 | Calm, clear, documentary style |
| `announcer` | `am_eric` | 1.1 | Bold, energetic, broadcast style |
| `whisper` | `af_sky` | 0.85 | Soft, intimate, gentle |
| `storyteller` | `bf_emma` | 0.90 | Expressive, varied pacing |
| `assistant` | `af_jessica` | 1.0 | Friendly, helpful, conversational |

## Emotion Spans

Wrap text in emotion tags to control prosody and voice routing:

```
{joy}Great news!{/joy} But {deadpan}zero assertions actually ran.{/deadpan}
```

Supported (13): `neutral`, `serious`, `friendly`, `professional`, `calm`, `joy`, `urgent`, `whisper`, `deadpan`, `sarcastic`, `manic`, `smug`, `exasperated`

## CLI Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--artifact=path\|base64` | `path` | Audio delivery mode |
| `--output-dir=<path>` | `<tmpdir>/voice-soundboard/` | Output directory |
| `--backend=mock\|http\|python\|none` | auto-detect | Backend selection (`http` → `python` → `mock`) |
| `--ambient` | off | Enable inner-monologue system |
| `--max-concurrent=<n>` | `1` | Max concurrent synthesis requests |
| `--timeout=<ms>` | `20000` | Per-request timeout |
| `--retention-minutes=<n>` | `240` | Auto-cleanup age (0 to disable) |
| `--host=<addr>` | `127.0.0.1` | HTTP bind interface when `PORT` is set |
| `--redact-outbound` | off | Scrub secrets/PII before sending text to HTTP TTS backends |

## Packages

This is a pnpm monorepo with two publishable packages:

| Package | Description | npm |
|---------|-------------|-----|
| [`@mcptoolshop/voice-soundboard-core`](packages/core) | Backend-agnostic core library (validation, SSML, chunking, schemas) | [![npm](https://img.shields.io/npm/v/@mcptoolshop/voice-soundboard-core)](https://www.npmjs.com/package/@mcptoolshop/voice-soundboard-core) |
| [`@mcptoolshop/voice-soundboard-mcp`](packages/mcp-server) | MCP server with CLI, guardrails, and transport | [![npm](https://img.shields.io/npm/v/@mcptoolshop/voice-soundboard-mcp)](https://www.npmjs.com/package/@mcptoolshop/voice-soundboard-mcp) |

## Development

```bash
# Install
pnpm install

# Build
pnpm build

# Test (363 tests)
pnpm test

# Build + test in one step
pnpm verify
```

> Part of [MCP Tool Shop](https://mcp-tool-shop.github.io/)

### Project Structure

```
mcp-voice-soundboard/
  packages/
    core/               @mcptoolshop/voice-soundboard-core
      src/
        limits.ts         SHIP_LIMITS, text/chunk limits
        schemas.ts        VoiceRequest, VoiceResponse, error codes
        artifact.ts       resolveOutputDir, path sandbox
        voices.ts         Approved voice registry + presets
        emotion.ts        Emotion span parser
        ssml/             SSML-lite parser + limits
        chunking/         Text chunker
        sfx/              SFX tag parser + registry
        sandbox.ts        Safe filenames, symlink checks
        ambient.ts        AmbientEmitter for inner monologue
        redact.ts         PII/secret redaction
    mcp-server/         @mcptoolshop/voice-soundboard-mcp
      src/
        server.ts         MCP tool registration + guardrail wiring
        cli.ts            CLI entrypoint (stdio transport)
        backend.ts        Backend abstraction + mock/HTTP
        concurrency.ts    SynthesisSemaphore
        rateLimit.ts      ToolRateLimiter (sliding window)
        timeout.ts        withTimeout utility
        retention.ts      Output file cleanup timer
        redact.ts         Server-level redaction
        validation.ts     Synthesis result validation
        tools/            Individual tool handlers
  assets/               Logo, audio event manifests
  docs/                 Architecture docs
```

## Privacy

**No telemetry.** This tool collects no usage data, sends no analytics, and makes no network requests except to the TTS backend you configure. All processing is local.

## Security

See [SECURITY.md](SECURITY.md) for vulnerability reporting.

See [THREAT_MODEL.md](THREAT_MODEL.md) for the full threat surface analysis.

## Related

| Project | Description |
|---------|-------------|
| [soundboard-plugin](https://github.com/mcp-tool-shop-org/soundboard-plugin) | Claude Code plugin &mdash; slash commands, emotion-aware narration |

## Support

- **Questions / help:** [Discussions](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/discussions)
- **Bug reports:** [Issues](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/issues)
- **Security:** [SECURITY.md](SECURITY.md)

## Scorecard

| Category | Score | Notes |
|----------|-------|-------|
| A. Security | 10/10 | SECURITY.md, THREAT_MODEL.md, redaction, no telemetry |
| B. Error Handling | 8/10 | Structured error contract (code/hint/retryable), toToolError pattern |
| C. Operator Docs | 9/10 | README, CHANGELOG, HANDBOOK, tool docs |
| D. Shipping Hygiene | 9/10 | CI, verify script, dependabot, lockfile |
| E. Identity | 10/10 | Logo, translations, landing page, metadata |
| **Total** | **46/50** | |

## License

[MIT](LICENSE)

---

<p align="center">
  Built by <a href="https://mcp-tool-shop.github.io/">MCP Tool Shop</a>
</p>
