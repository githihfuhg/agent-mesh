import { describe, expect, it } from "bun:test";
import { isRateLimitError } from "../src/quota.ts";
import { buildOpenCodeRunArgs, parseOpenCodeJsonEvents } from "../src/runners/opencode.ts";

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
      totalTokens: 165,
      costUsd: 0.0012,
    });
    expect(parsed.errorText).toBeUndefined();
  });

  it("normalizes multi-step cache read/write and reasoning into inclusive input/output and ignores summary double-count", () => {
    const ndjson = [
      JSON.stringify({ type: "step_start", timestamp: 1 }),
      JSON.stringify({
        type: "step_finish",
        part: {
          tokens: { input: 200, output: 80, reasoning: 20, cache: { read: 10_000, write: 500 } },
          cost: 0.002,
        },
      }),
      JSON.stringify({
        type: "step_finish",
        part: {
          tokens: { input: 300, output: 100, reasoning: 30, cache: { read: 15_000, write: 0 } },
          cost: 0.003,
        },
      }),
      // Hypothetical top-level summary event that repeats cumulative usage — must not be added on top.
      JSON.stringify({
        type: "session_summary",
        tokens: { input: 500, output: 180, reasoning: 50, cache: { read: 25_000, write: 500 } },
        cost: 0.005,
      }),
    ].join("\n");

    const parsed = parseOpenCodeJsonEvents(ndjson);
    expect(parsed.usage).toEqual({
      inputTokens: 26_000, // 500 uncached + 25_000 cacheRead + 500 cacheWrite
      outputTokens: 230, // 180 visible + 50 reasoning
      reasoningTokens: 50,
      cacheReadTokens: 25_000,
      cacheWriteTokens: 500,
      totalTokens: 26_230,
      costUsd: 0.005,
    });
  });

  it("avoids double-counting reasoning when reported total shows reasoning is already inside output", () => {
    const ndjson = JSON.stringify({
      type: "step_finish",
      part: {
        tokens: {
          total: 10_280,
          input: 200,
          output: 80,
          reasoning: 30,
          cache: { read: 10_000, write: 0 },
        },
      },
    });

    const parsed = parseOpenCodeJsonEvents(ndjson);
    expect(parsed.usage).toEqual({
      inputTokens: 10_200,
      outputTokens: 80,
      reasoningTokens: 30,
      cacheReadTokens: 10_000,
      totalTokens: 10_280,
    });
  });

  it("handles total-only OpenCode events and inclusive-input with exclusive-reasoning shape", () => {
    const totalOnly = parseOpenCodeJsonEvents(
      JSON.stringify({ type: "step_finish", part: { tokens: { total: 4200 } } }),
    );
    expect(totalOnly.usage).toEqual({ totalTokens: 4200 });

    const inclusiveInput = parseOpenCodeJsonEvents(
      JSON.stringify({
        type: "step_finish",
        part: {
          tokens: { total: 125, input: 100, output: 20, reasoning: 5, cache: { read: 40 } },
        },
      }),
    );
    expect(inclusiveInput.usage).toEqual({
      inputTokens: 100,
      outputTokens: 25,
      reasoningTokens: 5,
      cacheReadTokens: 40,
      totalTokens: 125,
    });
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

  it("formats opencode run CLI args with provider/model#variant and without removed flags", () => {
    const withVar = buildOpenCodeRunArgs(
      "/opt/homebrew/bin/opencode",
      {
        prompt: "hi",
        target: {
          runner: "opencode",
          model: "opencode-go/deepseek-v4.1-flash",
          variant: "high",
          agent: "research",
        },
      },
      true,
    );
    expect(withVar).toEqual([
      "/opt/homebrew/bin/opencode",
      "run",
      "--format",
      "json",
      "--archived",
      "--model",
      "opencode-go/deepseek-v4.1-flash#high",
      "--agent",
      "research",
      "--",
      "hi",
    ]);
    expect(withVar).not.toContain("--variant");
    expect(withVar).not.toContain("--dir");

    const withoutVar = buildOpenCodeRunArgs(
      "/opt/homebrew/bin/opencode",
      {
        prompt: "hi",
        target: {
          runner: "opencode",
          model: "opencode-go/deepseek-v4.1-flash",
          variant: "high",
        },
      },
      false,
    );
    expect(withoutVar).toContain("opencode-go/deepseek-v4.1-flash");
  });
});
