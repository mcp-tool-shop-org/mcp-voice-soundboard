# Contributing to MCP Voice Soundboard

Thank you for your interest in contributing to MCP Voice Soundboard.

## Development Setup

### Node.js / TypeScript packages

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

### Python package (`voice-soundboard`)

```bash
uv sync --locked --extra dev
uv run ruff check .
```

## Running Tests & Audits

All PRs should pass the offline test suites and static checks before merge:

```bash
# TypeScript build, unit tests, and architecture check
pnpm verify
npx --yes @dogfood-lab/atlas@1.28.0 check
pnpm audit --audit-level=high

# Python lint, property/fuzz tests, and dependency audit
uv run ruff check .
uv run pytest -W error tests/test_fuzz_properties.py tests/test_timeline_properties.py tests/test_compiler.py tests/test_audio_events.py tests/test_ducking.py tests/test_engine.py tests/test_event_timing.py tests/test_formats.py tests/test_golden_timeline.py tests/test_graph.py tests/test_incremental.py tests/test_integration.py tests/test_quality.py tests/test_streaming.py tests/registrum tests/v32_spatial
uv audit --locked
```

## Fuzzing

Continuous fuzz harnesses for Atheris (Python) live in `fuzz/`:

- `fuzz/fuzz_soundboard.py` exercises `compile_request`, `tokenize`, `normalize_text`, `InputValidator`, `SSMLSanitizer`, and `FormatConverter.decode` against arbitrary untrusted byte streams.
- Deterministic offline property tests live in `tests/test_fuzz_properties.py` and `packages/core/tests/fuzz.test.ts`.

## Pull Requests

1. Fork or branch from `main` with clear, scoped commits.
2. Include tests for bug fixes or new behavior.
3. Update `atlas/` if module boundaries change (`npx @dogfood-lab/atlas check`).
4. Do not commit secrets, tokens, model weights, or machine-local paths.

## Security

Please report security vulnerabilities privately via [SECURITY.md](SECURITY.md) rather than opening public issues.
