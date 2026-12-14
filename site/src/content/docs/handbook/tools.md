---
title: Tools
description: All 5 MCP tools in detail.
sidebar:
  order: 2
---

## voice_speak

Synthesize speech from text.

| Parameter | Default | Description |
|-----------|---------|-------------|
| `text` | (required unless `directive` or `musicalDirective` is set) | Text to synthesize |
| `voice` | — | Voice ID, preset name, mood, jazz archetype, or Piper ONNX voice alias |
| `speed` | `1.0` | Speed multiplier (0.5–2.0) |
| `mood` | — | Humor mood: `dry`, `roast`, `chaotic`, `cheeky`, `cynic`, `zoomer` |
| `prosody` | — | `ProsodyEnvelope` (setup/punchline rate, F0 shift, contour variance, pre-punch beat) |
| `directive` | — | `ComedicVoiceDirective` v2 or `MusicalVoiceDirective` v1 payload |
| `musicalDirective` | — | `MusicalVoiceDirective` v1 payload (swung pocket, YIN + TD-PSOLA pitch centering, 48 kHz ribbon-mic EQ) |
| `format` | `"wav"` | Output format: wav, mp3, ogg, raw |
| `artifactMode` | `"path"` | Delivery mode: path or base64 |
| `outputDir` | — | Subdirectory within output root |
| `sfx` | `false` | Enable `[ding]`, `[chime]`, `[pop]`, etc. |

## voice_dialogue

Multi-speaker dialogue synthesis using `Speaker: line` format.

| Parameter | Default | Description |
|-----------|---------|-------------|
| `script` | (required) | Dialogue in `Speaker: line` format |
| `cast` | — | Speaker-to-voice/mood/archetype mapping, e.g. `{ "Host": { "archetype": "midnight_aside" }, "Bob": { "mood": "dry" } }` |
| `mood` | — | Default comedic mood for uncast speakers |
| `musicalDirective` | — | Shared `MusicalVoiceDirective` v1 context (pocket, harmony, mix) across lines |
| `sfx` | `false` | Enable inline SFX tags per line |
| `speed` | `1.0` | Speed multiplier |
| `concat` | `false` | Combine all lines into a single file |
| `debug` | `false` | Include `cue_sheet` in response |
| `artifactMode` | `"path"` | Delivery mode: path or base64 |
| `outputDir` | — | Subdirectory within output root |

When no cast is provided, speakers are auto-assigned voices from the approved list.

## voice_status

Returns engine health, available voices, presets, and backend info. Takes no arguments.

Use this to check what voices are available, which backend is active, and whether the engine is healthy.

## voice_interrupt

Stop or rollback active synthesis.

| Parameter | Default | Description |
|-----------|---------|-------------|
| `streamId` | — | Specific stream to interrupt |
| `reason` | — | Why: `user_spoke`, `context_change`, `timeout`, `manual` |

## voice_inner_monologue

Ephemeral micro-utterances for ambient narration. Requires `--ambient` flag or `VOICE_SOUNDBOARD_AMBIENT_ENABLED=1`.

| Parameter | Default | Description |
|-----------|---------|-------------|
| `text` | (required) | Max 500 chars, auto-redacted |
| `category` | `"general"` | One of: general, thinking, observation, debug |
