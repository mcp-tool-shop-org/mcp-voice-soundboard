# Changelog: @mcptoolshop/voice-soundboard-core

The full history of the repository, including the Python package, is in the [repository CHANGELOG](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/blob/main/CHANGELOG.md).

## [1.3.0] - 2026-12-14

- Added `MusicalVoiceDirective` v1 (`musical-voice-directive/v1`), discriminated union `VoiceProsodyDirective`, deterministic `mulberry32` PRNG (`20260710`), 4 jazz vocal archetypes (`midnight_aside`, `bandstand_affirm`, `bandstand_breath`, `beat_poet`), 13 `JazzMode` values, and 9 `ParalinguisticIntent` cues with zero runtime dependencies.
- Added Pillar 1 swung-pocket microtiming (`computeSwungPocketTiming`), Björklund Euclidean `E(5,16)` bossa clave and `E(3,8)` tresillo generators (`bjorklundEuclidean`), 4-step Acoustic P-Center pre-roll estimator (`estimateAcousticPCenter` with Japanese `<= 25 ms` moraic cap), and guarded Void-MLU rest-slot scheduler (`extractVoidMluRestSlots`, `schedulePocketSlot`).
- Added Pillar 2 chord-scale target resolver (`resolveChordScaleTargets`, `selectHarmonicTargetMidi`, `resolveStanzaHarmonicTargets` with Schellenberg two-factor I-R tie-breaking and `b9` avoid-note exclusion), FFT-accelerated YIN CMNDF voiced median F0 tracker (`trackVoicedMedianF0`), Pure-TS TD-PSOLA formant-preserving pitch shifter (`tdPsolaPitchShift`), and Levinson-Durbin LPC formant analyzer (`estimateLpcFormants`).
- Added Pillar 3 cross-engine compiler (`compileMusicalVoiceDirective`, `enforceChatterboxTurboTokenGuard`) across Kokoro-82M two-voice blends & Misaki IPA, Piper ONNX VITS (`PIPER_SCALE_LIMITS` & reciprocal speed), Chatterbox 500M, and Chatterbox-Turbo's 9 verified vocalization tokens (`<= 2` per sentence).
- Added Pillar 4 48 kHz 3-biquad Figure-8 Ribbon-Mic EQ (`designRibbonMicEqChain`, `applyRibbonMicEq`, `measureRibbonImpulseResponseDb`), polyphase sinc upsampling (`resampleMonoPcm`), `< 500 ms` `20 ms` Active-Speech K-weighted VAD LUFS normalizer & 4x oversampled true-peak limiter (`measureActiveSpeechLoudness`, `normalizeActiveSpeechWavToLufs`, 24-bit WAV codec), equal-power stereo panning, 3D club stage pre-delay & shared `RT60 = 0.72 s` reverb bus, and `conditionMusicalStem` dry/ribbon-dry/receipt exporter.

## [1.2.0] - 2026-12-12

- Added `ComedicVoiceDirective` v2 (`comedic-voice-directive/v2`), `ProsodyEnvelope`, `HUMOR_MOODS`, `MOOD_ACOUSTIC_PROFILES`, reciprocal VITS ↔ Kokoro rate conversion, VITS consonant-clarity clamps, Mandarin (`zh`) tonal F0 protection, and `PIPER_TO_KOKORO_FALLBACK` voice alias resolution.
- Expanded `PUBLIC_EMOTIONS` from 8 to 13 (`+ deadpan, sarcastic, manic, smug, exasperated`) and added structured `{ voice, mood }` `CastEntry` support in `parseDialogue`.
- Added zero-dependency ITU-R BS.1770-4 / EBU R128 (`-18.0 LUFS`) WAV stem normalizer (`measureWavLoudness`, `normalizeWavToLufs`, `buildSilenceWav`).
- Fixed W3C percentage `<prosody rate="90%">` parsing in `parseSsmlLite`, added `preserveProsodyEvents` + `normalizeLufs` execution in `runPlan`, added `escapeVoiceMarkup`, enforced a `10,000 ms` cumulative `<break>`/`[pause]` cap, and set POSIX `0700`/`0600` output permissions.

## [1.0.3] - 2026-10-15

The first npm release of both packages (`1.0.2` was never published to npm).

- `@mcptoolshop/voice-soundboard-core` and `@mcptoolshop/voice-soundboard-mcp` publish from CI through npm Trusted Publishing, with provenance.
- Each package has its own README. The core package's README described the server; both now match the code: 52 voices (not 48), the eight emotions and their `{emotion}` syntax, the six sound-effect tags, the presets, and how the server picks its speech backend.
- `voice-soundboard-mcp --help` lists the environment variables the server reads (`VOICE_SOUNDBOARD_TTS_URL`, not `_HTTP_URL`) and its real defaults (backend chosen automatically, 1 concurrent synthesis, a 20,000 ms timeout).
- `LICENSE` and `CHANGELOG.md` are in each package, as `files` already listed.
- Includes the 2.5.5 security fixes in `@mcptoolshop/voice-soundboard-core`.
