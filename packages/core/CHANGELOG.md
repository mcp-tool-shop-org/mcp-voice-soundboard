# Changelog: @mcptoolshop/voice-soundboard-core

The full history of the repository, including the Python package, is in the [repository CHANGELOG](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/CHANGELOG.md).

## [1.1.0] - 2026-12-12

- Added `ComedicVoiceDirective` v2 (`comedic-voice-directive/v2`), `ProsodyEnvelope`, `HUMOR_MOODS`, `MOOD_ACOUSTIC_PROFILES`, reciprocal VITS ↔ Kokoro rate conversion, VITS consonant-clarity clamps, Mandarin (`zh`) tonal F0 protection, and `PIPER_TO_KOKORO_FALLBACK` voice alias resolution.
- Expanded `PUBLIC_EMOTIONS` from 8 to 13 (`+ deadpan, sarcastic, manic, smug, exasperated`) and added structured `{ voice, mood }` `CastEntry` support in `parseDialogue`.
- Added zero-dependency ITU-R BS.1770-4 / EBU R128 (`-18.0 LUFS`) WAV stem normalizer (`measureWavLoudness`, `normalizeWavToLufs`, `buildSilenceWav`).
- Fixed W3C percentage `<prosody rate="90%">` parsing in `parseSsmlLite`, added `preserveProsodyEvents` + `normalizeLufs` execution in `runPlan`, added `escapeVoiceMarkup`, enforced a `10,000 ms` cumulative `<break>`/`[pause]` cap, and set POSIX `0700`/`0600` output permissions.

## [1.0.3] - 2026-10-15

The first npm release of both packages (`1.0.2` was never published to npm).

- `@mcptoolshop/voice-soundboard-core` and `@mcptoolshop/voice-soundboard-mcp` publish from CI through npm Trusted Publishing, with provenance.
- Each package has its own README. The core package's README described the server; both now match the code: 46 voices (not 48), the eight emotions and their `{emotion}` syntax, the six sound-effect tags, the presets, and how the server picks its speech backend.
- `voice-soundboard-mcp --help` lists the environment variables the server reads (`VOICE_SOUNDBOARD_TTS_URL`, not `_HTTP_URL`) and its real defaults (backend chosen automatically, 1 concurrent synthesis, a 20,000 ms timeout).
- `LICENSE` and `CHANGELOG.md` are in each package, as `files` already listed.
- Includes the 2.5.5 security fixes in `@mcptoolshop/voice-soundboard-core`.
