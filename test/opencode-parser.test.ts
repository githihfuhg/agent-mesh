import { describe, expect, it } from "bun:test";
import { isRateLimitError } from "../src/quota.ts";
import { parseOpenCodeJsonEvents } from "../src/runners/opencode.ts";

describe("parseOpenCodeJsonEvents", () => {
  it("extracts text, token usage, and cost from NDJSON events", () => {
    const ndjson = [
      JSON.stringify({ type: "step_start", timestamp: 1 }),
      JSON.stringify({ type: "text", part: { text: "Found symbol in " } }),
      JSON.stringify({ type: "text", part: { text: "src/index.ts:42" } }),
      JSON.stringify({
        type: "step_finish",
        part: { tokens: { input: 120, output: 45 }, cost: 0.0012 },
      }),
    ].join("\n");

    const parsed = parseOpenCodeJsonEvents(ndjson);
    expect(parsed.text).toBe("Found symbol in src/index.ts:42");
    expect(parsed.events).toHaveLength(4);
    expect(parsed.usage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      costUsd: 0.0012,
    });
    expect(parsed.errorText).toBeUndefined();
  });

  it("extracts error events including 429 rate-limit text", () => {
    const ndjson = [
      JSON.stringify({
        type: "error",
        error: { data: { message: "429 Too Many Requests from provider" } },
      }),
    ].join("\n");

    const parsed = parseOpenCodeJsonEvents(ndjson);
    expect(parsed.errorText).toContain("429 Too Many Requests");
    expect(isRateLimitError(parsed.errorText ?? "")).toBe(true);
  });

  it("falls back to raw stdout when output is not JSON", () => {
    const raw = "Plain text response from opencode";
    const parsed = parseOpenCodeJsonEvents(raw);
    expect(parsed.events).toHaveLength(0);
    expect(parsed.text).toBe(raw);
  });
});
