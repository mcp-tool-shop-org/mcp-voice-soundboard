# Security Policy

## Supported Versions

| Package | Version | Supported |
|---------|---------|-----------|
| `voice-soundboard` (PyPI) | 2.5.x | Yes |
| `@mcptoolshop/voice-soundboard-core` (npm) | 1.3.x | Yes |
| `@mcptoolshop/voice-soundboard-mcp` (npm) | 1.4.x | Yes |
| `< 2.5.12` / `< 1.3.0` (`core`) / `< 1.4.1` (`mcp`) | Legacy | Security fixes land on 2.5.x / 1.3.x / 1.4.x |

## Python plugin trust boundary

Do not submit untrusted source to any version of the Python plugin runner.
In this source tree, `PluginSandbox.execute_code()` refuses execution. With a supported
strategy and its dependencies installed, the result has `success=False` and a
`SandboxViolation` with type `isolation_unavailable`. There is no automatic
fallback. Keep third-party or user-submitted code outside the host process
and its workers unless you have provisioned independent OS isolation.

For code and context you have reviewed and trust to run as the host user,
`execute_trusted_code()` retains the restricted worker and timeout. The
worker inherits host privileges. Import filters, POSIX resource limits and
the configuration's access flags cannot isolate files, environment or
network. The `execute()` context manager runs trusted objects in process.

## Reporting a Vulnerability

If you discover a security vulnerability in this project, please report it responsibly via **[GitHub Private Vulnerability Reporting](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/security/advisories/new)** (do not use `*.noreply.github.com` commit addresses, which do not accept inbound mail).

**Response timeline:**
- Acknowledgment within 48 hours
- Triage and severity assessment within 7 days
- Fix, mitigation, or coordinated disclosure within 90 days

**What to include:**
- Description of the vulnerability
- Steps to reproduce
- Affected version(s)
- Potential impact assessment

**Please do not:**
- Open public GitHub issues for security vulnerabilities
- Exploit the vulnerability beyond proof-of-concept
- Share details before a fix is available

## Scope & Built-In Security Controls

This policy covers `voice-soundboard` (Python), `@mcptoolshop/voice-soundboard-core`, and `@mcptoolshop/voice-soundboard-mcp`:

- **Input validation & markup injection defense:** `escapeVoiceMarkup` neutralizes `<`, `>`, `{`, `}`, `[`, and `]` in untrusted text; SSML-lite enforces `SHIP_LIMITS` (`12,000` chars, `400` nodes, `2,000 ms` per `<break>`, and a `10,000 ms` cumulative break/pause ceiling per request).
- **Filesystem sandbox & permissions:** Output paths are confined to `<tmpdir>/voice-soundboard` (or `--output-dir`) with realpath/symlink traversal rejection and POSIX `0700` directory / `0600` audio file modes.
- **Inbound HTTP MCP hardening (`PORT` mode):** Binds to `127.0.0.1` by default (`--host` / `VOICE_SOUNDBOARD_HOST`), enforces loopback `Host` header validation against DNS rebinding, scopes CORS strictly to loopback or `VOICE_SOUNDBOARD_ALLOWED_ORIGINS` (never wildcard `*`), and requires `Authorization: Bearer <VOICE_SOUNDBOARD_MCP_AUTH_TOKEN>` on non-loopback binds (unless `VOICE_SOUNDBOARD_ALLOW_UNAUTHENTICATED_REMOTE=true`).
- **Outbound HTTP TTS hardening:** Refuses to transmit `VOICE_SOUNDBOARD_TTS_TOKEN` over non-loopback `http://` URLs (`https://` required unless `VOICE_SOUNDBOARD_ALLOW_INSECURE_HTTP=true`), and supports `--redact-outbound` (`VOICE_SOUNDBOARD_REDACT_OUTBOUND=1`) to scrub secrets/PII before egress.
- **Offline / pinned Python bridge mode:** Set `VOICE_SOUNDBOARD_DISABLE_AUTO_PIP=1` and `VOICE_SOUNDBOARD_DISABLE_AUTO_DOWNLOAD=1` in locked-down environments to prevent first-run `kokoro-onnx` package/model downloads.
- **Optional Python backend notice (`chatterbox-tts`):** Resemble AI retired upstream maintenance of open-source `chatterbox-tts` in August 2026, and upstream Chatterbox embeds a default PerTh imperceptible neural watermark in generated audio. `chatterbox` is never installed by default; production deployments should prefer **Kokoro-82M** (Apache-2.0) or **Piper VITS** (MIT).

## Artifact Verification

Published `@mcptoolshop/voice-soundboard-core` and `@mcptoolshop/voice-soundboard-mcp` releases are built on GitHub Actions via npm OIDC Trusted Publishing with Sigstore SLSA provenance:

```bash
npm audit signatures
```

## Security Design

See [THREAT_MODEL.md](THREAT_MODEL.md) for the full threat surface analysis.
