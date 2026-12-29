import { describe, it, expect } from "vitest";
import { redactForLog } from "../src/redact.js";

describe("redactForLog", () => {
  it("redacts API keys (from core patterns)", () => {
    const result = redactForLog("Error with token_fake_xxxxxxxxxxxxxxxxxxxxxxxxx");
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain("token_fake_xxx");
  });

  it("redacts JWT tokens (from core patterns)", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    const result = redactForLog(`Bearer ${jwt}`);
    expect(result).toContain("[REDACTED]");
  });

  it("redacts connection strings", () => {
    const result = redactForLog("postgres://admin:secret123@db.example.com:5432/mydb");
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain("secret123");
  });

  it("redacts authorization headers with Bearer and Basic schemes", () => {
    // built at runtime so secret scanners don't flag a test fixture
    const bearerResult = redactForLog("authorization: " + "Bearer " + "sk_" + "live_supersecretkey");
    expect(bearerResult).toContain("[REDACTED]");
    expect(bearerResult).not.toContain("supersecretkey");

    const opaqueBearer = redactForLog("Authorization: " + "Bearer " + "opaque-runtime-cred-987654");
    expect(opaqueBearer).toContain("[REDACTED]");
    expect(opaqueBearer).not.toContain("opaque-runtime-cred-987654");

    const basicAuth = redactForLog("Authorization: " + "Basic " + "dXNlcjpwYXNzMTIz");
    expect(basicAuth).toContain("[REDACTED]");
    expect(basicAuth).not.toContain("dXNlcjpwYXNzMTIz");

    const jsonHeader = redactForLog(`{"authorization": "${"Bearer"} ${"json-secret-val-42"}"}`);
    expect(jsonHeader).toContain("[REDACTED]");
    expect(jsonHeader).not.toContain("json-secret-val-42");
  });

  it("redacts standalone Bearer tokens while preserving generic prose", () => {
    const leaked = redactForLog("Upstream rejected " + "Bearer " + "opaque-standalone-cred-555");
    expect(leaked).toContain("[REDACTED]");
    expect(leaked).not.toContain("opaque-standalone-cred-555");

    const prose = "Unauthorized: valid Authorization Bearer token required";
    expect(redactForLog(prose)).toBe(prose);
  });

  it("redacts URLs containing embedded credentials whole", () => {
    const result = redactForLog("Failed calling https://svc_user:topsecret99@tts.internal.example/v1/speak");
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain("svc_user");
    expect(result).not.toContain("topsecret99");
  });

  it("redacts x-api-key headers", () => {
    const result = redactForLog("x-api-key=my_very_secret_api_key_12345678");
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain("my_very_secret_api_key_12345678");
  });

  it("redacts email addresses", () => {
    const result = redactForLog("Contact admin@secret.internal.corp");
    expect(result).toContain("[REDACTED]");
    expect(result).not.toContain("admin@secret");
  });

  it("leaves clean text unchanged", () => {
    const text = "Synthesis completed successfully in 250ms";
    expect(redactForLog(text)).toBe(text);
  });
});
