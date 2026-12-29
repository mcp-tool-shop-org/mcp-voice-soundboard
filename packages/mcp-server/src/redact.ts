/** Server-level redaction — strips secrets from error messages and logs. */

import { redactSensitive } from "@mcptoolshop/voice-soundboard-core";

/**
 * Additional patterns for server-level redaction (beyond core ambient patterns).
 * Targets connection strings, URLs with credentials, authorization headers, and bearer tokens.
 */
const SERVER_PATTERNS: readonly RegExp[] = [
  // Connection strings / URLs with credentials (postgres://user:pass@host, https://user:pass@host, etc.)
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@]+:[^\s@]+@[^\s]+/gi,
  // Authorization header values (including multi-part schemes like "Authorization: Bearer <token>")
  /\bauthorization\s*["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token|digest)\s+)?[^\s,;'"}\]]+/gi,
  // Standalone Bearer tokens (skip generic prose like "Bearer token" / "Bearer header")
  /\bbearer\s+(?!(?:token|auth|authentication|header|scheme|credentials?)\b)[^\s,;'"}\]]+/gi,
  // x-api-key header values
  /\bx-api-key\s*["']?\s*[:=]\s*["']?[^\s,;'"}\]]+/gi,
];

/**
 * Redact sensitive content from log/error text.
 * Applies server-specific credential patterns first (so URL credentials are
 * redacted whole before email matching) and then core ambient patterns.
 */
export function redactForLog(text: string): string {
  // First pass: server-specific patterns
  let result = text;
  for (const pattern of SERVER_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, "[REDACTED]");
  }

  // Second pass: core patterns
  result = redactSensitive(result).text;

  return result;
}
