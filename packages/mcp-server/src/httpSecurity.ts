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
