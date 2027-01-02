/**
 * Transport & egress security guards for voice-soundboard-mcp:
 * - Loopback detection (IPv4 127.0.0.0/8, IPv6 ::1, localhost)
 * - Outbound bearer-token TLS enforcement (blocks non-loopback http:// token leaks)
 * - Inbound HTTP MCP Origin / DNS-rebinding / Bearer token enforcement
 */

import { timingSafeEqual } from "node:crypto";

/** Return true if hostname or bind address resolves exclusively to local loopback. */
export function isLoopbackAddress(hostOrHostname: string): boolean {
  const cleaned = hostOrHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (!cleaned) return false;
  if (cleaned === "localhost" || cleaned === "::1" || cleaned === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(cleaned)) {
    return true;
  }
  return false;
}

/** Return true if a URL targets a loopback host. */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return isLoopbackAddress(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Validate outbound HTTP TTS endpoint security:
 * When a Bearer token is configured, non-loopback `http://` URLs are rejected
 * unless `allowInsecureHttp` (`VOICE_SOUNDBOARD_ALLOW_INSECURE_HTTP=true`) is set.
 */
export function validateOutboundTtsEndpoint(
  rawUrl: string,
  token: string | undefined,
  allowInsecureHttp: boolean = false,
): { ok: true } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `Invalid TTS backend URL: ${rawUrl}` };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, reason: `Unsupported TTS URL protocol: ${parsed.protocol}` };
  }

  if (token && parsed.protocol === "http:" && !isLoopbackAddress(parsed.hostname) && !allowInsecureHttp) {
    return {
      ok: false,
      reason:
        "Refusing to send VOICE_SOUNDBOARD_TTS_TOKEN over non-loopback http://. " +
        "Use https:// or set VOICE_SOUNDBOARD_ALLOW_INSECURE_HTTP=true for trusted private tunnels.",
    };
  }

  return { ok: true };
}

function isDisallowedDownloadHost(hostOrHostname: string): boolean {
  let cleaned = hostOrHostname.trim().toLowerCase();
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
    cleaned = cleaned.slice(1, -1);
  }
  while (cleaned.endsWith(".")) {
    cleaned = cleaned.slice(0, -1);
  }
  if (!cleaned) return true;

  // Reject IPv4 unspecified (0.0.0.0/8) and link-local / cloud metadata (169.254.0.0/16)
  if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(cleaned)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(cleaned)) return true;

  // Reject IPv6 unspecified (::) and link-local (fe80::/10)
  if (cleaned === "::" || cleaned === "0:0:0:0:0:0:0:0") return true;
  if (cleaned.includes(":")) {
    const firstHextet = cleaned.split(":")[0];
    if (/^[0-9a-f]{1,4}$/.test(firstHextet)) {
      const value = parseInt(firstHextet, 16);
      if (value >= 0xfe80 && value <= 0xfebf) return true;
    }

    // Reject IPv4-mapped IPv6 equivalents (::ffff:a9fe:a9fe, ::ffff:169.254.169.254, ::ffff:0:...)
    if (cleaned.startsWith("::ffff:")) {
      const mapped = cleaned.slice("::ffff:".length);
      if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(mapped)) return true;
      if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(mapped)) return true;
      const parts = mapped.split(":");
      if (parts.length === 2 && /^[0-9a-f]{1,4}$/.test(parts[0]) && /^[0-9a-f]{1,4}$/.test(parts[1])) {
        const hi = parseInt(parts[0], 16);
        const oct0 = (hi >> 8) & 0xff;
        const oct1 = hi & 0xff;
        if (oct0 === 0 || (oct0 === 169 && oct1 === 254)) return true;
      }
    }
  }

  return false;
}

/**
 * Validate an `audio_url` returned by an HTTP TTS backend before downloading it.
 *
 * Enforces:
 * - No control characters or embedded credentials (`user:pass@`)
 * - `http:` or `https:` protocol only
 * - Strict same-origin match against the configured TTS backend URL
 * - Rejects unspecified and link-local/cloud-metadata IP literals
 */
export function validateAudioDownloadUrl(
  audioUrl: string,
  backendUrl: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof audioUrl !== "string" || !audioUrl.trim()) {
    return { ok: false, reason: "Invalid audio_url: must be a non-empty string" };
  }

  for (let i = 0; i < audioUrl.length; i++) {
    const code = audioUrl.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return { ok: false, reason: "Invalid audio_url: contains control characters" };
    }
  }

  const schemeEnd = audioUrl.indexOf("://");
  if (schemeEnd === -1) {
    return { ok: false, reason: "Invalid audio_url: missing scheme separator" };
  }
  const afterScheme = audioUrl.slice(schemeEnd + 3);
  let authorityEnd = afterScheme.length;
  for (const delim of ["/", "?", "#"]) {
    const idx = afterScheme.indexOf(delim);
    if (idx !== -1 && idx < authorityEnd) authorityEnd = idx;
  }
  const authority = afterScheme.slice(0, authorityEnd);

  let parsedAudio: URL;
  let parsedBackend: URL;
  try {
    parsedAudio = new URL(audioUrl);
  } catch {
    return { ok: false, reason: "Invalid audio_url" };
  }
  try {
    parsedBackend = new URL(backendUrl);
  } catch {
    return { ok: false, reason: "Invalid configured TTS backend URL" };
  }

  if (parsedAudio.protocol !== "http:" && parsedAudio.protocol !== "https:") {
    return { ok: false, reason: `Unsupported audio_url protocol: ${parsedAudio.protocol}` };
  }

  if (parsedAudio.username !== "" || parsedAudio.password !== "" || authority.includes("@")) {
    return { ok: false, reason: "Refusing audio_url with embedded credentials" };
  }

  if (parsedAudio.origin !== parsedBackend.origin) {
    return {
      ok: false,
      reason: "Refusing cross-origin audio_url: origin must match the configured TTS backend",
    };
  }

  if (isDisallowedDownloadHost(parsedAudio.hostname)) {
    return {
      ok: false,
      reason: "Refusing audio_url targeting a disallowed host address",
    };
  }

  return { ok: true, url: parsedAudio.href };
}

export interface InboundHttpSecurityConfig {
  /** Interface address the server is bound to (default: "127.0.0.1"). */
  readonly bindHost: string;
  /** Optional explicit comma-separated Origin allowlist. */
  readonly allowedOrigins?: readonly string[];
  /** Optional required inbound Bearer token for `/mcp`. */
  readonly authToken?: string;
  /** Explicit opt-in for unauthenticated non-loopback binds (default: false). */
  readonly allowUnauthenticatedRemote?: boolean;
}

export interface InboundHttpValidationResult {
  readonly allowed: boolean;
  readonly statusCode?: number;
  readonly error?: string;
  readonly corsOrigin?: string;
}

function safeBearerMatch(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const candidate = Buffer.from(authHeader.slice("Bearer ".length).trim(), "utf-8");
  const expected = Buffer.from(expectedToken, "utf-8");
  if (candidate.length !== expected.length) return false;
  return timingSafeEqual(candidate, expected);
}

function isAllowedOrigin(origin: string, allowlist: readonly string[]): boolean {
  if (allowlist.includes(origin)) return true;
  return isLoopbackUrl(origin);
}

/**
 * Validate startup configuration for HTTP mode.
 * Fails closed when binding to a non-loopback interface (`0.0.0.0`, LAN IP) without
 * `VOICE_SOUNDBOARD_MCP_AUTH_TOKEN` unless `allowUnauthenticatedRemote` is true.
 */
export function validateHttpBindConfig(
  config: InboundHttpSecurityConfig,
): { ok: true } | { ok: false; reason: string } {
  const loopback = isLoopbackAddress(config.bindHost);
  if (!loopback && !config.authToken && !config.allowUnauthenticatedRemote) {
    return {
      ok: false,
      reason:
        `Refusing unauthenticated HTTP bind on non-loopback host '${config.bindHost}'. ` +
        "Set VOICE_SOUNDBOARD_MCP_AUTH_TOKEN (recommended) or VOICE_SOUNDBOARD_ALLOW_UNAUTHENTICATED_REMOTE=true.",
    };
  }
  return { ok: true };
}

/**
 * Validate an inbound HTTP request to `/mcp` against DNS-rebinding (Host header),
 * cross-origin browser requests (Origin header), and Bearer token authentication.
 */
export function validateInboundMcpRequest(
  headers: {
    readonly host?: string;
    readonly origin?: string;
    readonly authorization?: string;
  },
  config: InboundHttpSecurityConfig,
): InboundHttpValidationResult {
  const allowlist = config.allowedOrigins ?? [];
  const loopbackBind = isLoopbackAddress(config.bindHost);

  // 1. DNS-rebinding guard on loopback binds: Host header must be loopback
  if (loopbackBind && headers.host) {
    const hostOnly = headers.host.startsWith("[")
      ? headers.host.slice(0, headers.host.indexOf("]") + 1)
      : headers.host.split(":")[0];
    if (!isLoopbackAddress(hostOnly)) {
      return {
        allowed: false,
        statusCode: 403,
        error: "Forbidden Host header on loopback MCP endpoint (DNS-rebinding protection)",
      };
    }
  }

  // 2. Origin check (browser CORS / CSRF protection — never emit wildcard `*`)
  let corsOrigin: string | undefined;
  if (headers.origin) {
    if (!isAllowedOrigin(headers.origin, allowlist)) {
      return {
        allowed: false,
        statusCode: 403,
        error: "Origin not allowed by VOICE_SOUNDBOARD_ALLOWED_ORIGINS",
      };
    }
    corsOrigin = headers.origin;
  }

  // 3. Bearer token enforcement
  if (config.authToken) {
    if (!safeBearerMatch(headers.authorization, config.authToken)) {
      return {
        allowed: false,
        statusCode: 401,
        error: "Unauthorized: valid Authorization Bearer token required",
        corsOrigin,
      };
    }
  } else if (!loopbackBind && !config.allowUnauthenticatedRemote) {
    return {
      allowed: false,
      statusCode: 401,
      error: "Unauthorized: non-loopback MCP endpoint requires VOICE_SOUNDBOARD_MCP_AUTH_TOKEN",
      corsOrigin,
    };
  }

  return { allowed: true, corsOrigin };
}
