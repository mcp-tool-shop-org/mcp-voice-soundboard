#!/usr/bin/env node
/**
 * CI Doc-Drift Gate (AUD-03 / AUD-06)
 *
 * Verifies that documentation, Starlight handbook pages, landing page config,
 * and translated READMEs stay aligned with live source-of-truth constants in
 * @mcptoolshop/voice-soundboard-core and @mcptoolshop/voice-soundboard-mcp.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

const coreMod = await import(
  pathToFileURL(join(ROOT, "packages/core/dist/index.js")).href
);

const expectedVoiceCount = coreMod.VOICES.size;
const expectedEmotionCount = coreMod.PUBLIC_EMOTIONS.length;
const expectedMaxConcurrent = coreMod.SHIP_LIMITS.maxConcurrentSynth;
const expectedTimeoutMs = coreMod.SHIP_LIMITS.requestTimeoutMs;

if (expectedVoiceCount !== 52) {
  throw new Error(`Expected VOICES.size === 52, got ${expectedVoiceCount}`);
}
if (expectedEmotionCount !== 13) {
  throw new Error(`Expected PUBLIC_EMOTIONS.length === 13, got ${expectedEmotionCount}`);
}
if (expectedMaxConcurrent !== 1) {
  throw new Error(`Expected SHIP_LIMITS.maxConcurrentSynth === 1, got ${expectedMaxConcurrent}`);
}
if (expectedTimeoutMs !== 20000) {
  throw new Error(`Expected SHIP_LIMITS.requestTimeoutMs === 20000, got ${expectedTimeoutMs}`);
}

function collectFiles(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".astro" || entry === ".git") {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectFiles(full, acc);
    } else if (entry.endsWith(".md") || entry.endsWith(".ts")) {
      acc.push(full);
    }
  }
  return acc;
}

const docFiles = [
  join(ROOT, "README.md"),
  join(ROOT, "README.es.md"),
  join(ROOT, "README.fr.md"),
  join(ROOT, "README.hi.md"),
  join(ROOT, "README.it.md"),
  join(ROOT, "README.ja.md"),
  join(ROOT, "README.pt-BR.md"),
  join(ROOT, "README.zh.md"),
  join(ROOT, "HANDBOOK.md"),
  join(ROOT, "SECURITY.md"),
  join(ROOT, "PRIVACY.md"),
  join(ROOT, "packages/core/README.md"),
  join(ROOT, "packages/mcp-server/README.md"),
  ...collectFiles(join(ROOT, "site/src")),
];

const FORBIDDEN_PATTERNS = [
  { re: /\b46\s+(?:approved\s+)?voices\b/i, reason: "Stale '46 voices' count (live roster is 52 voices)" },
  { re: /\b48\s+(?:approved\s+)?voices\b/i, reason: "Stale '48 voices' count (live roster is 52 voices)" },
  { re: /\b12\s+(?:approved\s+)?voices\b/i, reason: "Stale '12 voices' count (live roster is 52 voices)" },
  { re: /\bjf_nezuko\b/, reason: "Stale pre-v1.0 Japanese voice 'jf_nezuko' (Kokoro v1.0/v1.1 is 'jf_nezumi')" },
  { re: /\[happy\]|\[\/happy\]|\[excited\]|\[\/excited\]|\[calm\]|\[\/calm\]/i, reason: "Invalid square-bracket emotion tag (use curly-brace {joy}...{/joy})" },
  { re: /`\[error\]`|\[error\],\s*\[click\]/, reason: "Nonexistent [error] SFX tag (valid SFX: ding, chime, whoosh, click, pop, tada)" },
  { re: /@mcp-tool-shop\//, reason: "Typo npm scope '@mcp-tool-shop/' (must be '@mcptoolshop/')" },
  { re: /--backend-url\b/, reason: "Nonexistent CLI flag '--backend-url' (use VOICE_SOUNDBOARD_TTS_URL)" },
  { re: /\bVOICE_SOUNDBOARD_(?:BACKEND|TIMEOUT|MAX_CONCURRENT)\b/, reason: "Undocumented/nonexistent env var name" },
  { re: /\|\s*`--max-concurrent=<n>`\s*\|\s*`3`\s*\|/, reason: "Stale --max-concurrent default 3 (SHIP_LIMITS.maxConcurrentSynth is 1)" },
  { re: /\|\s*`--timeout=<ms>`\s*\|\s*`60000`\s*\|/, reason: "Stale --timeout default 60000 (SHIP_LIMITS.requestTimeoutMs is 20000)" },
];

const failures = [];

for (const file of docFiles) {
  const content = readFileSync(file, "utf8");
  const rel = file.slice(ROOT.length + 1).replace(/\\/g, "/");

  for (const { re, reason } of FORBIDDEN_PATTERNS) {
    if (re.test(content)) {
      failures.push(`${rel}: ${reason}`);
    }
  }

  if (rel === "SECURITY.md" && /users\.noreply\.github\.com/i.test(content)) {
    failures.push(`${rel}: SECURITY.md must not direct reporters to bouncing @users.noreply.github.com email`);
  }
}

// Verify all 13 PUBLIC_EMOTIONS appear in README.md and HANDBOOK.md
for (const primaryDoc of ["README.md", "HANDBOOK.md"]) {
  const text = readFileSync(join(ROOT, primaryDoc), "utf8");
  for (const emotion of coreMod.PUBLIC_EMOTIONS) {
    if (!text.includes(`\`${emotion}\``)) {
      failures.push(`${primaryDoc}: missing PUBLIC_EMOTIONS entry \`${emotion}\``);
    }
  }
}

if (failures.length > 0) {
  console.error("Doc-drift check FAILED:");
  for (const f of failures) {
    console.error(`  - ${f}`);
  }
  process.exit(1);
}

console.log(
  `Doc-drift check PASSED (${docFiles.length} files verified against VOICES=${expectedVoiceCount}, PUBLIC_EMOTIONS=${expectedEmotionCount}, maxConcurrent=${expectedMaxConcurrent}, timeoutMs=${expectedTimeoutMs}).`,
);
