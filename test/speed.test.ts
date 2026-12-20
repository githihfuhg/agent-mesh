import { describe, expect, it } from "bun:test";
import { parseOllamaChatResponse } from "../src/runners/ollama.ts";
import {
  computeOutputSpeed,
  formatOutputSpeed,
  formatOutputSpeedTooltip,
  modelStatsKey,
  roundOutputSpeed,
} from "../src/speed.ts";

describe("output speed helpers", () => {
  it("computes speed preferring generationMs and falling back to durationMs", () => {
    const gen = computeOutputSpeed({ outputTokens: 840, generationMs: 10_000 }, 25_000);
    expect(gen).toEqual({
      tokensPerSec: 84,
      outputTokens: 840,
      basisMs: 10_000,
      source: "generation",
    });

    const wall = computeOutputSpeed({ outputTokens: 250 }, 10_000);
    expect(wall).toEqual({
      tokensPerSec: 25,
      outputTokens: 250,
      basisMs: 10_000,
      source: "wall",
    });

    const invalidGenFallback = computeOutputSpeed(
      { outputTokens: 100, generationMs: 0 },
      4_000,
    );
    expect(invalidGenFallback).toEqual({
      tokensPerSec: 25,
      outputTokens: 100,
      basisMs: 4_000,
      source: "wall",
    });

    const nanGenFallback = computeOutputSpeed(
      { outputTokens: 100, generationMs: Number.NaN },
      5_000,
    );
    expect(nanGenFallback?.source).toBe("wall");
    expect(nanGenFallback?.tokensPerSec).toBe(20);
  });

  it("guards against missing, zero, negative, and non-finite inputs", () => {
    expect(computeOutputSpeed(undefined, 1000)).toBeUndefined();
    expect(computeOutputSpeed({}, 1000)).toBeUndefined();
    expect(computeOutputSpeed({ outputTokens: 0, generationMs: 1000 }, 1000)).toBeUndefined();
    expect(computeOutputSpeed({ outputTokens: -10, generationMs: 1000 }, 1000)).toBeUndefined();
    expect(computeOutputSpeed({ outputTokens: Number.NaN, generationMs: 1000 })).toBeUndefined();
    expect(
      computeOutputSpeed({ outputTokens: Number.POSITIVE_INFINITY, generationMs: 1000 }),
    ).toBeUndefined();
    expect(computeOutputSpeed({ outputTokens: 100, generationMs: 0 }, 0)).toBeUndefined();
    expect(computeOutputSpeed({ outputTokens: 100, generationMs: -500 }, -1000)).toBeUndefined();
    expect(
      computeOutputSpeed({ outputTokens: 100, generationMs: Number.POSITIVE_INFINITY }, Number.NaN),
    ).toBeUndefined();
  });

  it("formats speed with 1 decimal below 10 and rounded integer at or above 10", () => {
    expect(formatOutputSpeed(4.24)).toBe("4.2 tok/s");
    expect(formatOutputSpeed(0.5)).toBe("0.5 tok/s");
    expect(formatOutputSpeed(10)).toBe("10 tok/s");
    expect(formatOutputSpeed(83.6)).toBe("84 tok/s");
    expect(
      formatOutputSpeed({
        tokensPerSec: 84.4,
        outputTokens: 844,
        basisMs: 10_000,
        source: "generation",
      }),
    ).toBe("84 tok/s");

    expect(formatOutputSpeed(undefined)).toBe("");
    expect(formatOutputSpeed(0)).toBe("");
    expect(formatOutputSpeed(-5)).toBe("");
    expect(formatOutputSpeed(Number.NaN)).toBe("");
    expect(formatOutputSpeed(Number.POSITIVE_INFINITY)).toBe("");
  });

  it("formats tooltips for generation + end-to-end, generation close to wall, and wall fallback", () => {
    const genWithWall = formatOutputSpeedTooltip(
      { outputTokens: 1200, generationMs: 14_800 },
      65_000,
    );
    expect(genWithWall).toBe(
      "Model speed: 81 tok/s (1,200 out tok / 14.8s gen)\nEnd-to-end: 18 tok/s (1m 5s total)",
    );

    const genCloseToWall = formatOutputSpeedTooltip(
      { outputTokens: 840, generationMs: 10_000 },
      10_400,
    );
    expect(genCloseToWall).toBe("Model speed: 84 tok/s (840 out tok / 10.0s gen)");

    const wallOnly = formatOutputSpeedTooltip({ outputTokens: 120 }, 28_500);
    expect(wallOnly).toBe("Avg speed: 4.2 tok/s (120 out tok / 28.5s wall)");

    const wallOverMinute = formatOutputSpeedTooltip({ outputTokens: 1200 }, 119_600);
    expect(wallOverMinute).toBe("Avg speed: 10 tok/s (1,200 out tok / 2m 0s wall)");

    expect(formatOutputSpeedTooltip(undefined, 10_000)).toBe("");
    expect(formatOutputSpeedTooltip({ outputTokens: 0 }, 10_000)).toBe("");
  });

  it("rounds output speed safely and rejects extreme tiny timing that rounds to zero", () => {
    expect(roundOutputSpeed(10)).toBe(10);
    expect(roundOutputSpeed(61.96)).toBe(62);
    expect(roundOutputSpeed(4.24)).toBe(4.2);
    expect(roundOutputSpeed(0.049)).toBeUndefined();
    expect(roundOutputSpeed(0)).toBeUndefined();
    expect(roundOutputSpeed(-1)).toBeUndefined();
    expect(roundOutputSpeed(Number.NaN)).toBeUndefined();
    expect(roundOutputSpeed(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(roundOutputSpeed(Number.MAX_VALUE)).toBeUndefined();

    const tiny = computeOutputSpeed(
      { outputTokens: 1, generationMs: Number.MAX_VALUE },
      10_000,
    );
    expect(tiny).toBeDefined();
    expect(tiny?.tokensPerSec).toBeGreaterThan(0);
    expect(roundOutputSpeed(tiny!.tokensPerSec)).toBeUndefined();
  });

  it("builds stable modelStatsKey values", () => {
    expect(modelStatsKey("codex", "gpt-6.2-sol", "high")).toBe("codex:gpt-6.2-sol#high");
    expect(modelStatsKey("opencode", "opencode-go/deepseek-v4.1-flash")).toBe(
      "opencode:opencode-go/deepseek-v4.1-flash",
    );
    expect(modelStatsKey("claude")).toBe("claude:default");
    expect(modelStatsKey("claude", "   ", "medium")).toBe("claude:default#medium");
    expect(modelStatsKey("antigravity", " gemini-4-neon-high ", "")).toBe(
      "antigravity:gemini-4-neon-high",
    );
  });

  it("parses Ollama eval_duration nanoseconds into usage.generationMs", () => {
    const parsed = parseOllamaChatResponse(
      JSON.stringify({
        message: { content: "Hello" },
        prompt_eval_count: 150,
        prompt_eval_cached_count: 40,
        eval_count: 240,
        eval_duration: 3_250_000_000,
      }),
    );
    expect(parsed.output).toBe("Hello");
    expect(parsed.usage).toEqual({
      inputTokens: 150,
      outputTokens: 240,
      cacheReadTokens: 40,
      totalTokens: 390,
      generationMs: 3250,
    });

    const tinyPositive = parseOllamaChatResponse(
      JSON.stringify({
        message: { content: "Hi" },
        eval_count: 1,
        eval_duration: 250_000,
      }),
    );
    expect(tinyPositive.usage?.generationMs).toBe(1);

    const zeroOutput = parseOllamaChatResponse(
      JSON.stringify({
        message: { content: "" },
        prompt_eval_count: 50,
        eval_count: 0,
        eval_duration: 1_000_000_000,
      }),
    );
    expect(zeroOutput.usage?.generationMs).toBeUndefined();

    const invalidDuration = parseOllamaChatResponse(
      JSON.stringify({
        message: { content: "Ok" },
        eval_count: 10,
        eval_duration: 0,
      }),
    );
    expect(invalidDuration.usage?.generationMs).toBeUndefined();
  });
});
