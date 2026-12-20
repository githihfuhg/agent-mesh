import { describe, expect, it } from "bun:test";
import { summarizeLedger } from "../src/ledger.ts";
import type { LedgerRow } from "../src/types.ts";

function row(overrides: Partial<LedgerRow> = {}): LedgerRow {
  return {
    ts: "2026-12-20T00:00:00.000Z",
    op: "delegate",
    role: "coder_routine",
    runner: "opencode",
    model: "model-a",
    variant: "high",
    task: "task",
    fallbackUsed: false,
    durationMs: 1000,
    ok: true,
    rateLimited: false,
    cwd: "/tmp",
    ...overrides,
  };
}

describe("summarizeLedger byModel aggregation", () => {
  it("returns an empty byModel map for an empty ledger", () => {
    const summary = summarizeLedger([]);
    expect(summary.byModel).toEqual({});
  });

  it("aggregates runs, tokens, cost, duration, and generation speed per model key", () => {
    const summary = summarizeLedger([
      row({
        model: "model-a",
        variant: "high",
        durationMs: 2000,
        usage: {
          inputTokens: 100,
          outputTokens: 100,
          reasoningTokens: 10,
          cacheReadTokens: 20,
          cacheWriteTokens: 5,
          totalTokens: 200,
          costUsd: 0.01,
          generationMs: 1000,
        },
      }),
      row({
        runner: "codex",
        model: "gpt-x",
        variant: undefined,
        role: "checker",
        durationMs: 6000,
        usage: {
          inputTokens: 300,
          outputTokens: 1000,
          totalTokens: 1300,
          costUsd: 0.02,
          generationMs: 20000,
        },
      }),
      row({
        model: "model-a",
        variant: "high",
        durationMs: 3000,
        usage: {
          inputTokens: 50,
          outputTokens: 300,
          totalTokens: 350,
          costUsd: 0.03,
          generationMs: 2000,
        },
      }),
    ]);

    expect(Object.keys(summary.byModel).sort()).toEqual([
      "codex:gpt-x",
      "opencode:model-a#high",
    ]);

    const a = summary.byModel["opencode:model-a#high"]!;
    expect(a.key).toBe("opencode:model-a#high");
    expect(a.runner).toBe("opencode");
    expect(a.model).toBe("model-a");
    expect(a.variant).toBe("high");
    expect(a.runs).toBe(2);
    expect(a.ok).toBe(2);
    expect(a.fallbacks).toBe(0);
    expect(a.avgDurationMs).toBe(2500);
    expect(a.inputTokens).toBe(150);
    expect(a.outputTokens).toBe(400);
    expect(a.reasoningTokens).toBe(10);
    expect(a.cacheReadTokens).toBe(20);
    expect(a.cacheWriteTokens).toBe(5);
    expect(a.totalTokens).toBe(550);
    expect(a.costUsd).toBeCloseTo(0.04, 10);
    // Token-weighted: (100 + 300) / ((1000 + 2000) / 1000) = 133.333 -> 133.3
    expect(a.avgOutputTokPerSec).toBe(133.3);
    expect(a.speedSource).toBe("generation");
    expect(a.speedRuns).toBe(2);
    expect(a.speedOutputTokens).toBe(400);
    expect(a.speedBasisMs).toBe(3000);

    const g = summary.byModel["codex:gpt-x"]!;
    expect(g.model).toBe("gpt-x");
    expect(g.variant).toBeUndefined();
    expect(g.runs).toBe(1);
    expect(g.avgOutputTokPerSec).toBe(50);
    expect(g.speedSource).toBe("generation");
    expect(g.speedRuns).toBe(1);
    expect(g.speedOutputTokens).toBe(1000);
    expect(g.speedBasisMs).toBe(20_000);
  });

  it("prefers generation-timed runs over wall-clock runs when both exist", () => {
    const summary = summarizeLedger([
      row({
        durationMs: 3000,
        usage: { outputTokens: 300, generationMs: 2000 },
      }),
      row({
        durationMs: 3000,
        usage: { outputTokens: 300 },
      }),
    ]);

    const model = summary.byModel["opencode:model-a#high"]!;
    expect(model.runs).toBe(2);
    expect(model.outputTokens).toBe(600);
    expect(model.avgOutputTokPerSec).toBe(150);
    expect(model.speedSource).toBe("generation");
    expect(model.speedRuns).toBe(1);
    expect(model.speedOutputTokens).toBe(300);
    expect(model.speedBasisMs).toBe(2000);

    const role = summary.byRole.coder_routine!;
    expect(role.avgOutputTokPerSec).toBe(150);
    expect(role.speedSource).toBe("generation");

    const runner = summary.byRunner.opencode!;
    expect(runner.avgOutputTokPerSec).toBe(150);
    expect(runner.speedSource).toBe("generation");
  });

  it("falls back to wall-clock speed when only legacy runs exist", () => {
    const summary = summarizeLedger([
      row({ durationMs: 2000, usage: { outputTokens: 100 } }),
      row({ model: "model-b", durationMs: 4000, usage: { outputTokens: 300 } }),
    ]);

    const a = summary.byModel["opencode:model-a#high"]!;
    expect(a.avgOutputTokPerSec).toBe(50);
    expect(a.speedSource).toBe("wall");
    expect(a.speedRuns).toBe(1);
    expect(a.speedOutputTokens).toBe(100);
    expect(a.speedBasisMs).toBe(2000);

    const b = summary.byModel["opencode:model-b#high"]!;
    expect(b.avgOutputTokPerSec).toBe(75);
    expect(b.speedSource).toBe("wall");
    expect(b.speedRuns).toBe(1);
    expect(b.speedOutputTokens).toBe(300);
    expect(b.speedBasisMs).toBe(4000);
  });

  it("omits speed when output tokens are missing or zero and keeps legacy token totals", () => {
    const summary = summarizeLedger([
      row({
        durationMs: 5000,
        usage: { inputTokens: 10, totalTokens: 10 },
      }),
      row({
        durationMs: 5000,
        usage: { outputTokens: 0, generationMs: 1000, inputTokens: 20, totalTokens: 20 },
      }),
    ]);

    const model = summary.byModel["opencode:model-a#high"]!;
    expect(model.runs).toBe(2);
    expect(model.inputTokens).toBe(30);
    expect(model.outputTokens).toBe(0);
    expect(model.totalTokens).toBe(30);
    expect(model.avgOutputTokPerSec).toBeUndefined();
    expect(model.speedSource).toBeUndefined();
    expect(model.speedRuns).toBe(0);
    expect(model.speedOutputTokens).toBe(0);
    expect(model.speedBasisMs).toBe(0);

    const legacy = summarizeLedger([
      row({
        runner: "claude",
        model: undefined,
        variant: undefined,
        durationMs: 4000,
        usage: undefined,
      }),
    ]);
    const defaultModel = legacy.byModel["claude:default"]!;
    expect(defaultModel.key).toBe("claude:default");
    expect(defaultModel.runner).toBe("claude");
    expect(defaultModel.model).toBeUndefined();
    expect(defaultModel.variant).toBeUndefined();
    expect(defaultModel.runs).toBe(1);
    expect(defaultModel.totalTokens).toBe(0);
    expect(defaultModel.avgOutputTokPerSec).toBeUndefined();
    expect(defaultModel.speedSource).toBeUndefined();
    expect(defaultModel.speedRuns).toBe(0);
    expect(defaultModel.speedOutputTokens).toBe(0);
    expect(defaultModel.speedBasisMs).toBe(0);
  });

  it("normalizes legacy exclusive OpenCode output tokens before computing speed", () => {
    const summary = summarizeLedger([
      row({
        model: "legacy-opencode",
        durationMs: 100_000,
        usage: {
          outputTokens: 4381,
          reasoningTokens: 1815,
          totalTokens: 20_000,
          inputTokens: 13_804,
        },
      }),
    ]);

    const model = summary.byModel["opencode:legacy-opencode#high"]!;
    expect(model.outputTokens).toBe(6196);
    expect(model.speedSource).toBe("wall");
    expect(model.avgOutputTokPerSec).toBe(62.0);
    expect(model.speedOutputTokens).toBe(6196);
    expect(model.speedBasisMs).toBe(100_000);
  });

  it("keeps speedOutputTokens and speedBasisMs aligned with the chosen speedSource", () => {
    const generationOnly = summarizeLedger([
      row({
        durationMs: 9000,
        usage: { outputTokens: 120, generationMs: 2000 },
      }),
    ]).byModel["opencode:model-a#high"]!;
    expect(generationOnly.speedSource).toBe("generation");
    expect(generationOnly.speedOutputTokens).toBe(120);
    expect(generationOnly.speedBasisMs).toBe(2000);

    const wallOnly = summarizeLedger([
      row({
        durationMs: 4000,
        usage: { outputTokens: 200 },
      }),
    ]).byModel["opencode:model-a#high"]!;
    expect(wallOnly.speedSource).toBe("wall");
    expect(wallOnly.speedOutputTokens).toBe(200);
    expect(wallOnly.speedBasisMs).toBe(4000);
  });
});
