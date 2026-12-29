# mcp-voice-soundboard: how it works

Mapped at 2026-12-29 from commit c42772c by Atlas 1.28.0.

## What this is

14 parts, mostly Python (213 files), TypeScript (108), CSS (2), JavaScript (2) and Astro (1). Work enters through 10 doors; the busiest is CI, which reaches 7 parts. It publishes to PyPI, @mcptoolshop/voice-soundboard-core (packages/core) and @mcptoolshop/voice-soundboard-mcp (packages/mcp-server) to npm, and a container image. It deploys a site to GitHub Pages. People run voice-soundboard and voice-soundboard-mcp. People import @mcptoolshop/voice-soundboard-core and @mcptoolshop/voice-soundboard-mcp.

## What changed since 2026-12-14 (7d68138)

- tests now imports mcp-server.
- backend-python no longer imports voice_soundboard.
- CI no longer runs tests/registrum/, tests/test_audio_events.py, tests/test_compass.py and 17 more.
- CI no longer checks packages/backend-python/.
- packages/mcp-server/backend-python/soundboard_bridge/__main__.py is now read by tests/test_soundboard_bridge.py.
- backend-python is no longer a part.
- 2 files added, 2 removed and 20 changed content, across 7 parts.

## What comes in

1. **CI.** On a pull request to main; on a push to main touching 12 paths; or by hand. Runs scripts/check-doc-drift.mjs, packages/core/tests/, packages/mcp-server/tests/abuse.test.ts and 69 more; builds packages/core/src/ and packages/mcp-server/src/; checks fuzz/, packages/mcp-server/backend-python/, tools/ and 152 more.
2. **Publish to GHCR.** When a release is published; or by hand. Runs voice_soundboard/adapters/cli.py; packs LICENSE, README.md, pyproject.toml and 153 more into an image.
3. **Publish to npm.** When a release is published; or by hand. Builds packages/core/src/ and packages/mcp-server/src/.
4. **Deploy site to GitHub Pages.** On a pull request to main touching 2 paths; on a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
5. **Release to PyPI.** When a release is published; or by hand. Checks voice_soundboard/.
6. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`37 7 * * 0`), Sunday at 07:37 UTC; or by hand. Runs no file this map can see.
7. **@mcptoolshop/voice-soundboard-mcp** (the package people import). Loads packages/mcp-server/src/index.ts.
8. **voice-soundboard-mcp** (a command people run). Runs packages/mcp-server/src/cli.ts.
9. **@mcptoolshop/voice-soundboard-core** (the package people import). Loads packages/core/src/index.ts.
10. **voice-soundboard** (a command people run). Runs voice_soundboard/adapters/cli.py.

## What happens through CI

1. The workflow runs packages/core/tests/ in core, 13 files in mcp-server, scripts/check-doc-drift.mjs in scripts, and tests/ in tests; it builds packages/core/src/ in core and packages/mcp-server/src/ in mcp-server; it checks fuzz/ in fuzz, packages/mcp-server/backend-python/ in mcp-server, tools/ in tools and voice_soundboard/ in voice_soundboard.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Publish to GHCR** runs voice_soundboard/adapters/cli.py, packs LICENSE, README.md, pyproject.toml and 153 more into an image, and publishes a container image.

**Publish to npm** builds packages/core/src/ and packages/mcp-server/src/, and publishes @mcptoolshop/voice-soundboard-core (packages/core) and @mcptoolshop/voice-soundboard-mcp (packages/mcp-server) to npm.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site on a push to main or by hand.

**Release to PyPI** checks voice_soundboard/ and publishes to PyPI.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**@mcptoolshop/voice-soundboard-mcp** (the package people import) loads packages/mcp-server/src/index.ts and reaches core.

**voice-soundboard-mcp** (a command people run) runs packages/mcp-server/src/cli.ts and reaches core.

**@mcptoolshop/voice-soundboard-core** (the package people import) loads packages/core/src/index.ts.

**voice-soundboard** (a command people run) runs voice_soundboard/adapters/cli.py.

## What breaks what

- **core** is imported by 2 parts (mcp-server, scripts) and sits on the path of 5 doors.
- **voice_soundboard** is imported by 1 part (fuzz), and by 1 more only from tests; it sits on the path of 4 doors.
- **mcp-server** is imported only from tests, by 1 part (tests), and sits on the path of 4 doors.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since 0 source files reach 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

- **tools** is imported by no test.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .github/, docs/, the repository root, scripts/, site/ and skills/. The data in .claude-plugin/ and assets/ is written by no code this map names; 10 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → packages/core/src/index.ts → packages/core/src/errors.ts → packages/core/src/schemas.ts → packages/core/src/prosody/musical-types.ts → packages/core/src/prosody/types.ts

Read those in order to follow one pull request end to end.

## What this map cannot see

- 5 import sites name declared dependencies that share their names with local modules (elevenlabs and openai); they are read as the dependencies, which are not in this repository.
- 17 imports could not be resolved: `tests/test_subpackage_imports.py` imports a path built at run time; `voice_soundboard/accessibility/screen_readers/detection.py` imports a path built at run time; `voice_soundboard/engine/backends/azure.py` imports `azure.cognitiveservices.speech`, which is no module on its import path and no declared dependency, twice; and 13 more.
- 10 writes and 8 reads use paths built at run time and are not named here.
- 20 writes and 90 reads go to a path their caller passes, not to this repository.
- 3 writes go to a temporary directory, not to this repository.
- 1 command is built at run time and not followed.
- There is a fly.toml that no workflow runs; what deploys from it does so from outside this repository, and is not on this page.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
