import { describe, expect, test } from "bun:test";
import { formatFallbackBadge } from "../src/mcp/app/subagents-view.ts";
import type { LiveRunRecord } from "../src/types.ts";

function makeRun(overrides: Partial<LiveRunRecord> & { id: string }): LiveRunRecord {
  return {
    status: "ok",
    op: "delegate",
    role: "coder_routine",
    runner: "opencode",
    task: "Task",
    cwd: "/tmp/repo",
    startedAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:01.000Z",
    durationMs: 100,
    attempt: 1,
    fallbackUsed: false,
    logTail: "",
    ...overrides,
  };
}

describe("formatFallbackBadge", () => {
  test("returns empty when fallback was not used", () => {
    expect(formatFallbackBadge(makeRun({ id: "r" }))).toBe("");
  });

  test("preserves single-hop fallback and spillover formatting", () => {
    const single = makeRun({
      id: "single",
      attempt: 2,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
        {
          runner: "opencode",
          model: "opencode-go/deepseek-v4.1-flash",
          poolId: "opencode:go",
          outcome: "ok",
          durationMs: 1_000,
        },
      ],
    });
    expect(formatFallbackBadge(single)).toBe("fallback: AG-Gem (timeout) → OC-Go");

    const samePool = makeRun({
      id: "same-pool",
      attempt: 2,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
        {
          runner: "antigravity",
          model: "gemini-4-helium-high",
          poolId: "antigravity:gemini",
          outcome: "ok",
          durationMs: 500,
        },
      ],
    });
    expect(formatFallbackBadge(samePool)).toBe(
      "fallback: gemini-4-neon-medium (timeout) → gemini-4-helium-high",
    );

    const spillover = makeRun({
      id: "spill",
      status: "running",
      attempt: 2,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "spillover",
          durationMs: 0,
        },
      ],
    });
    expect(formatFallbackBadge(spillover)).toBe("spillover: AG-Gem → OC-Go");

    const failedPlusSpillover = makeRun({
      id: "spill-after-failure",
      status: "running",
      attempt: 3,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-high",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 900_000,
        },
        {
          runner: "antigravity",
          model: "gemini-4-neon-high",
          poolId: "antigravity:gemini",
          outcome: "spillover",
          durationMs: 0,
        },
      ],
    });
    expect(formatFallbackBadge(failedPlusSpillover)).toBe(
      "timeout + spillover: AG-Gem → OC-Go",
    );
  });

  test("single-hop running run resolves destination from live run target", () => {
    const run = makeRun({
      id: "running-single",
      status: "running",
      runner: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      attempt: 2,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
      ],
    });
    expect(formatFallbackBadge(run)).toBe("fallback: AG-Gem (timeout) → OC-Go");
  });

  test("multi-hop running run aggregates repeated pool/tag timeouts and does not show last failed hop", () => {
    const run = makeRun({
      id: "running-multi",
      status: "running",
      runner: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      variant: "high",
      attempt: 3,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
        {
          runner: "antigravity",
          model: "gemini-4-helium-high",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
      ],
    });
    expect(formatFallbackBadge(run)).toBe("fallback: AG-Gem (timeout ×2) → OC-Go");
  });

  test("multi-hop completed ok run aggregates identical failures", () => {
    const run = makeRun({
      id: "ok-multi",
      status: "ok",
      runner: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      attempt: 3,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
        {
          runner: "antigravity",
          model: "gemini-4-helium-high",
          poolId: "antigravity:gemini",
          outcome: "skipped",
          errorKind: "timeout",
          durationMs: 0,
        },
        {
          runner: "opencode",
          model: "opencode-go/deepseek-v4.1-flash",
          poolId: "opencode:go",
          outcome: "ok",
          durationMs: 2_000,
        },
      ],
    });
    expect(formatFallbackBadge(run)).toBe("fallback: AG-Gem (timeout ×2) → OC-Go");
  });

  test("multi-hop mixed failure reasons/models use +N-1 compact form", () => {
    const mixed = makeRun({
      id: "mixed",
      status: "running",
      runner: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      attempt: 3,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
        {
          runner: "antigravity",
          model: "gemini-4-helium-high",
          poolId: "antigravity:gemini",
          outcome: "skipped",
          errorKind: "rate_limited",
          durationMs: 0,
        },
      ],
    });
    expect(formatFallbackBadge(mixed)).toBe("fallback: AG-Gem (timeout) +1 → OC-Go");

    const samePoolMixed = makeRun({
      id: "same-pool-mixed",
      status: "running",
      runner: "antigravity",
      model: "gemini-4-helium-high",
      attempt: 3,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
        {
          runner: "antigravity",
          model: "gemini-4-neon-high",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "rate_limited",
          durationMs: 100,
        },
      ],
    });
    expect(formatFallbackBadge(samePoolMixed)).toBe(
      "fallback: gemini-4-neon-medium (timeout) +1 → gemini-4-helium-high",
    );
  });

  test("terminal exhausted fallback chain never reuses the last failed/skipped hop as destination", () => {
    const exhausted = makeRun({
      id: "exhausted",
      status: "failed",
      runner: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      attempt: 4,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
        {
          runner: "antigravity",
          model: "gemini-4-neon-high",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "rate_limited",
          durationMs: 200,
        },
        {
          runner: "antigravity",
          model: "gemini-4-helium-high",
          poolId: "antigravity:gemini",
          outcome: "skipped",
          errorKind: "rate_limited",
          durationMs: 0,
        },
      ],
    });
    expect(formatFallbackBadge(exhausted)).toBe("fallback exhausted: 2 failed, 1 skipped");

    const failedOnly = makeRun({
      id: "failed-only",
      status: "failed",
      attempt: 2,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "failed",
          errorKind: "timeout",
          durationMs: 60_000,
        },
        {
          runner: "opencode",
          model: "opencode-go/deepseek-v4.1-flash",
          poolId: "opencode:go",
          outcome: "failed",
          errorKind: "execution_error",
          durationMs: 100,
        },
      ],
    });
    expect(formatFallbackBadge(failedOnly)).toBe("fallback exhausted: 2 failed");

    const spilloverExhausted = makeRun({
      id: "spillover-exhausted",
      status: "failed",
      runner: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      attempt: 2,
      fallbackUsed: true,
      fallbackTrace: [
        {
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          poolId: "antigravity:gemini",
          outcome: "spillover",
          durationMs: 0,
        },
        {
          runner: "opencode",
          model: "opencode-go/deepseek-v4.1-flash",
          poolId: "opencode:go",
          outcome: "failed",
          errorKind: "execution_error",
          durationMs: 100,
        },
      ],
    });
    expect(formatFallbackBadge(spilloverExhausted)).toBe("spillover exhausted: 1 failed");
  });
});
