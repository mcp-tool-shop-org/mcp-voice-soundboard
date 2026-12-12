# Privacy Policy

## Data Handling

MCP Voice Soundboard processes text locally over stdio (or loopback HTTP) and routes synthesis requests to the TTS backend you configure.

## What Is Processed

- **Synthesis text:** Sent only to the active TTS backend (`mock`, local `python`, or configured `http` endpoint). Never logged or persisted to disk by the MCP server.
- **Audio output:** Written to a sandboxed directory (`0700` dir / `0600` files on POSIX) or returned inline as base64. Subject to automatic retention cleanup (default: `240` minutes).
- **Ambient entries (`voice_inner_monologue`):** Disabled by default (`--ambient` or `VOICE_SOUNDBOARD_AMBIENT_ENABLED=1` required). Ephemeral in-memory ring buffer (max 5 entries, 60-second TTL, 10-second rate limit) with mandatory secret/PII redaction.

## First-Run Model Fetch & Offline Controls (Python Kokoro Bridge)

- **No telemetry or analytics:** The server sends zero usage metrics, crash reports, or analytics.
- **First-run Kokoro ONNX download:** When the bundled Python bridge runs for the first time without cached weights, it installs `kokoro-onnx` (unless pre-installed) and downloads `kokoro-v1.0.onnx` (~310 MB) and `voices-v1.0.bin` (~26 MB) from `github.com/thewh1teagle/kokoro-onnx` into `~/.cache/voice-soundboard` (overridable via `VOICE_SOUNDBOARD_CACHE_DIR`). Subsequent runs execute 100% offline.
- **Air-gapped / zero-egress lock:** Set `VOICE_SOUNDBOARD_DISABLE_AUTO_PIP=1` and `VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD=1` to forbid any automatic install or model fetch.

## Redaction Pipeline & Outbound HTTP Privacy

The built-in `redactSensitive` pipeline strips API keys (`sk_*`, `pk_*`, `AKIA*`), Bearer/JWT tokens (`eyJ*`), password assignments, sensitive credential paths (`.env`, `id_rsa`), email addresses, and IP addresses from:
1. All `voice_inner_monologue` ambient entries.
2. All tool error messages returned to MCP clients.
3. Outbound HTTP TTS payloads when `--redact-outbound` or `VOICE_SOUNDBOARD_REDACT_OUTBOUND=1` is enabled.

When `VOICE_SOUNDBOARD_TTS_TOKEN` is configured for a remote HTTP TTS service, `https://` is enforced automatically for all non-loopback hosts.

## Optional Third-Party Engine Watermark Disclosure

Default synthesis engines (**Kokoro-82M**, **Piper VITS**, and **Mock**) do not embed audio watermarks. If you manually install and invoke the optional Python `chatterbox-tts` backend (retired upstream by Resemble AI in August 2026), note that upstream Chatterbox embeds Resemble AI's PerTh imperceptible neural watermark in synthesized waveforms by default.

## Audio File Retention

Audio files written to disk use the `vsmcp_` prefix inside the sandboxed output root and are deleted automatically after `--retention-minutes` (default: `240`; set `0` to keep files).
