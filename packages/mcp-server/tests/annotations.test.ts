/**
 * Tool annotation contract — every registered MCP tool must declare all four
 * explicit boolean hints (readOnlyHint, destructiveHint, idempotentHint,
 * openWorldHint) and `tools/list` must emit them.
 *
 * The expected values below are a behavior-accurate audit of each handler's
 * side effects (subprocess / file write / audio synthesis / network / local
 * state mutation). See packages/mcp-server/src/server.ts for the rationale
 * comments attached to each tool.
 */

import { describe, it, expect, afterEach } from "vitest";
import { initClient, listTools, type McpTestClient } from "./helpers.js";

let client: McpTestClient;

afterEach(() => {
  client?.close();
});

const HINT_KEYS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

// Behavior-accurate expected hints per tool.
const EXPECTED: Record<string, Record<(typeof HINT_KEYS)[number], boolean>> = {
  // Pure read: lists voices/presets + probes backend health. Open-world probe.
  voice_status: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  // Synthesizes audio + writes new unique files via an external TTS engine.
  voice_speak: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  // Stops/rolls back active synthesis (destructive teardown), idempotent stop.
  voice_interrupt: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  // Multi-line synthesis + writes new unique files via an external TTS engine.
  voice_dialogue: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  // Mutates the in-process ambient buffer only — closed world, no I/O.
  voice_inner_monologue: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

// Pin to the mock backend: tool definitions are backend-independent, and this
// keeps the test deterministic and fast (no python/http auto-detection).
const INIT = { args: ["--backend=mock"] };

describe("tool annotations contract", () => {
  it("tools/list advertises exactly the registered tool set", async () => {
    client = await initClient(INIT);
    const tools = await listTools(client);

    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(Object.keys(EXPECTED).sort());
  });

  it("every registered tool exposes all four explicit boolean hints (100% coverage)", async () => {
    client = await initClient(INIT);
    const tools = await listTools(client);

    expect(tools.length).toBe(Object.keys(EXPECTED).length);

    for (const tool of tools) {
      expect(tool.annotations, `${tool.name} is missing annotations`).toBeDefined();
      for (const key of HINT_KEYS) {
        expect(
          typeof tool.annotations?.[key],
          `${tool.name}.${key} must be an explicit boolean in tools/list`,
        ).toBe("boolean");
      }
    }
  });

  it("declares behavior-accurate hint values for each tool", async () => {
    client = await initClient(INIT);
    const tools = await listTools(client);

    for (const tool of tools) {
      const expected = EXPECTED[tool.name];
      expect(expected, `unexpected tool advertised: ${tool.name}`).toBeDefined();
      for (const key of HINT_KEYS) {
        expect(tool.annotations?.[key], `${tool.name}.${key}`).toBe(expected[key]);
      }
    }
  });

  it("read-only tools are internally consistent (readOnly ⇒ non-destructive)", async () => {
    client = await initClient(INIT);
    const tools = await listTools(client);

    for (const tool of tools) {
      if (tool.annotations?.readOnlyHint === true) {
        expect(tool.annotations?.destructiveHint, `${tool.name} is read-only but destructive`).toBe(false);
      }
    }
  });

  it("exactly voice_status is read-only; all action tools are not", async () => {
    client = await initClient(INIT);
    const tools = await listTools(client);

    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
    expect(readOnly).toEqual(["voice_status"]);
  });
});
