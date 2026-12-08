# Security Policy

## Supported Versions

| Package | Version | Supported |
|---------|---------|-----------|
| `voice-soundboard` (PyPI) | 2.5.x | Yes |
| `@mcptoolshop/voice-soundboard-core` (npm) | 1.0.x | Yes |
| `@mcptoolshop/voice-soundboard-mcp` (npm) | 1.0.x | Yes |

## Reporting a Vulnerability

If you discover a security vulnerability in this project, please report it responsibly.

**Preferred:** Open a [private Security Advisory](https://github.com/mcp-tool-shop-org/mcp-voice-soundboard/security/advisories/new) on GitHub.

**Alternative:** Email `64996768+mcp-tool-shop@users.noreply.github.com`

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

## Scope

This policy covers `voice-soundboard` (Python), `@mcptoolshop/voice-soundboard-core`, and `@mcptoolshop/voice-soundboard-mcp`, including:

- Input validation and sanitization (SSML-lite, emotion spans, SFX tags)
- Filesystem sandbox (output directory traversal and symlink checks)
- Backend communication (HTTP / Python bridge)
- Secret/PII redaction pipeline
- Rate limiting and resource exhaustion protections

## Security Design

See [THREAT_MODEL.md](THREAT_MODEL.md) for the full threat surface analysis.
