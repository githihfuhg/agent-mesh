import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isPoolAuthBlocked,
  isPoolCoolingDown,
  loadQuotaState,
  orderTargetsByHealth,
  parseResetDurationMs,
  recordAuthError,
  recordRateLimit,
  recordSuccess,
} from "../src/quota.ts";
import {
  poolIdForBucket,
  poolIdForTarget,
  resolveEffectiveBucket,
} from "../src/quota-pools.ts";
import type { HarnessQuotaBucket, RunnerTarget } from "../src/types.ts";

describe("quota pools, exact reset parsing & pool-level cooldowns", () => {
  test("maps targets and buckets to distinct subscription quota pools", () => {
    expect(poolIdForTarget({ runner: "antigravity", model: "gemini-4-neon-high" })).toBe(
      "antigravity:gemini",
    );
    expect(poolIdForTarget({ runner: "antigravity", model: "claude-opus-5-5-high" })).toBe(
      "antigravity:third-party",
    );
    expect(
      poolIdForTarget(
        { runner: "antigravity", model: "gemini-4-neon-high" },
        "5-hour third-party usage limit reached",
      ),
    ).toBe("antigravity:third-party");
    expect(poolIdForTarget({ runner: "opencode", model: "opencode-go/deepseek-v4.1-flash" })).toBe(
      "opencode:go",
    );
    expect(poolIdForTarget({ runner: "opencode", model: "opencode/qwen3.6-plus-free" })).toBe(
      "opencode:zen",
    );
    expect(poolIdForTarget({ runner: "opencode", model: "google/gemini-4-neon" })).toBe(
      "opencode:google",
    );
    expect(poolIdForTarget({ runner: "codex", model: "gpt-6.2-sol" })).toBe("codex");
    expect(poolIdForTarget({ runner: "claude", model: "claude-opus-5-5" })).toBe("claude");
    expect(poolIdForTarget({ runner: "ollama", model: "qwen3" })).toBe("ollama");

    const agGem: HarnessQuotaBucket = {
      id: "gem-5h",
      group: "Gemini Models",
      label: "5h limit",
      window: "5h",
      remainingPct: 40,
      usedPct: 60,
    };
    const agThird: HarnessQuotaBucket = {
      id: "claude-5h",
      group: "Claude / Third-party",
      label: "5h limit",
      window: "5h",
      remainingPct: 10,
      usedPct: 90,
    };
    expect(poolIdForBucket("antigravity", agGem)).toBe("antigravity:gemini");
    expect(poolIdForBucket("antigravity", agThird)).toBe("antigravity:third-party");
  });

  test("prefers 5h window, falls back to weekly/monthly/custom, and applies weekly safety guard", () => {
    const fiveH: HarnessQuotaBucket = {
      id: "5h",
      group: "Gemini",
      label: "5h limit",
      window: "5h",
      remainingPct: 80,
      usedPct: 20,
      resetAt: "2026-12-12T00:00:00.000Z",
    };
    const weeklyHealthy: HarnessQuotaBucket = {
      id: "wk",
      group: "Gemini",
      label: "Weekly limit",
      window: "weekly",
      remainingPct: 65,
      usedPct: 35,
      resetAt: "2026-12-18T00:00:00.000Z",
    };
    const weeklyLow: HarnessQuotaBucket = {
      id: "wk",
      group: "Gemini",
      label: "Weekly limit",
      window: "weekly",
      remainingPct: 8,
      usedPct: 92,
      resetAt: "2026-12-18T00:00:00.000Z",
    };

    // Normal 5h + healthy weekly -> uses 5h
    const normal = resolveEffectiveBucket([fiveH, weeklyHealthy], 15, Date.parse("2026-12-11T19:00:00.000Z"));
    expect(normal.window).toBe("5h");
    expect(normal.effectiveRemainingPct).toBe(80);
    expect(normal.usedWeeklyGuard).toBe(false);

    // 5h healthy (80%) + weekly critically low (8%) -> weekly guard caps effectiveRemainingPct to 8%
    const guarded = resolveEffectiveBucket([fiveH, weeklyLow], 15, Date.parse("2026-12-11T19:00:00.000Z"));
    expect(guarded.window).toBe("weekly");
    expect(guarded.effectiveRemainingPct).toBe(8);
    expect(guarded.effectiveResetAt).toBe("2026-12-18T00:00:00.000Z");
    expect(guarded.usedWeeklyGuard).toBe(true);

    // No 5h -> falls back to weekly
    const weeklyOnly = resolveEffectiveBucket([weeklyHealthy], 15, Date.parse("2026-12-11T19:00:00.000Z"));
    expect(weeklyOnly.window).toBe("weekly");
    expect(weeklyOnly.effectiveRemainingPct).toBe(65);
  });

  test("parses exact Resets in durations, Retry-After, and ISO timestamps before truncation", () => {
    const now = Date.parse("2026-12-11T19:00:00.000Z");
    expect(
      parseResetDurationMs("Individual quota reached. Resets in 1h5m38s.", now),
    ).toBe((3600 + 300 + 38) * 1000);
    expect(
      parseResetDurationMs("5-hour third-party usage limit reached. Resets in 4h23m14s.", now),
    ).toBe((4 * 3600 + 23 * 60 + 14) * 1000);
    expect(parseResetDurationMs("Retry-After: 90", now)).toBe(90_000);
    expect(parseResetDurationMs("Quota resets at 2026-12-11T20:30:00Z", now)).toBe(5_400_000);
    expect(parseResetDurationMs("Generic 429 error with no reset", now)).toBeNull();

    // Verify parsing happens before 500-char truncation
    const longPrefix = "x".repeat(600);
    expect(parseResetDurationMs(`${longPrefix} Resets in 2h10m.`, now)).toBe(
      (2 * 3600 + 10 * 60) * 1000,
    );
  });

  test("propagates pool-level cooldown to sibling models without blocking other pools", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-pool-"));
    try {
      const qPath = join(dir, "quota.json");
      const now = 1_700_000_000_000;
      const gemHigh: RunnerTarget = { runner: "antigravity", model: "gemini-4-neon-high" };
      const gemMed: RunnerTarget = { runner: "antigravity", model: "gemini-4-neon-medium" };
      const agClaude: RunnerTarget = { runner: "antigravity", model: "claude-opus-5-5-high" };
      const ocDeepSeek: RunnerTarget = {
        runner: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
      };

      recordRateLimit(
        gemHigh,
        "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h5m38s.",
        qPath,
        now,
      );

      const state = loadQuotaState(qPath);
      expect(isPoolCoolingDown("antigravity:gemini", state, now + 1000)).toBe(true);
      expect(isPoolCoolingDown("antigravity:third-party", state, now + 1000)).toBe(false);
      expect(isPoolCoolingDown("opencode:go", state, now + 1000)).toBe(false);

      // Exact reset time (1h5m38s = 3,938,000 ms), not 5m ladder
      const expectedUntil = now + 3_938_000;
      const ordered = orderTargetsByHealth([gemHigh, gemMed, agClaude, ocDeepSeek], state, now + 1000);
      expect(ordered.ready).toEqual([agClaude, ocDeepSeek]);
      expect(ordered.coolingDown.map((c) => c.target)).toEqual([gemHigh, gemMed]);
      expect(ordered.coolingDown[0]?.cooldownUntil).toBe(expectedUntil);
      expect(ordered.coolingDown[1]?.cooldownUntil).toBe(expectedUntil);

      // Success clears both target and pool cooldown
      recordSuccess(gemMed, qPath, now + 5000);
      const afterSuccess = loadQuotaState(qPath);
      expect(isPoolCoolingDown("antigravity:gemini", afterSuccess, now + 6000)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scopes auth errors properly across antigravity vs opencode sub-providers", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-auth-"));
    try {
      const qPath = join(dir, "quota.json");
      recordAuthError({ runner: "antigravity", model: "gemini-4-neon-high" }, "401 Unauthorized", qPath);
      recordAuthError({ runner: "opencode", model: "google/gemini-4-neon" }, "401 token expired", qPath);
      const state = loadQuotaState(qPath);

      expect(Boolean(isPoolAuthBlocked("antigravity:gemini", state))).toBe(true);
      expect(Boolean(isPoolAuthBlocked("antigravity:third-party", state))).toBe(true);
      expect(Boolean(isPoolAuthBlocked("opencode:google", state))).toBe(true);
      expect(Boolean(isPoolAuthBlocked("opencode:go", state))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
