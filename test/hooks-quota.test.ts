import { describe, expect, test } from "bun:test";
import { loadProfiles } from "../src/config.ts";
import { buildHookAdviceFromVerdict, formatQuotaBudgetAdvice } from "../src/hooks.ts";
import type { QuotaBudgetSnapshot } from "../src/types.ts";

describe("PreInvocation hook quota & parallelism budget injection", () => {
  test("formats per-pool parallelism budget with burn rate and cooldowns", () => {
    const now = Date.parse("2026-12-11T19:00:00.000Z");
    const snap: QuotaBudgetSnapshot = {
      updatedAt: new Date(now).toISOString(),
      pools: {
        "opencode:go": {
          poolId: "opencode:go",
          runner: "opencode",
          window: "5h",
          remainingPct: 84,
          weeklyRemainingPct: 90,
          burnRatePctPerHour: 3,
          safeBurnRatePctPerHour: 18,
          burnPressure: 0.17,
          timeToExhaustionHours: 26,
          maxConcurrency: 10,
          allowedConcurrency: 10,
          activeSlots: 2,
          availableSlots: 8,
          state: "healthy",
          updatedAt: new Date(now).toISOString(),
        },
        "antigravity:gemini": {
          poolId: "antigravity:gemini",
          runner: "antigravity",
          window: "5h",
          remainingPct: 28,
          weeklyRemainingPct: null,
          burnRatePctPerHour: 16,
          safeBurnRatePctPerHour: 4,
          burnPressure: 4,
          timeToExhaustionHours: 0.8,
          maxConcurrency: 2,
          allowedConcurrency: 1,
          activeSlots: 0,
          availableSlots: 1,
          state: "throttled",
          updatedAt: new Date(now).toISOString(),
        },
        "antigravity:third-party": {
          poolId: "antigravity:third-party",
          runner: "antigravity",
          window: "5h",
          remainingPct: 0,
          weeklyRemainingPct: null,
          burnRatePctPerHour: null,
          safeBurnRatePctPerHour: null,
          burnPressure: null,
          timeToExhaustionHours: null,
          maxConcurrency: 1,
          allowedConcurrency: 0,
          activeSlots: 0,
          availableSlots: 0,
          state: "cooldown",
          cooldownUntil: now + 4 * 3_600_000 + 22 * 60_000,
          updatedAt: new Date(now).toISOString(),
        },
      },
    };

    const line = formatQuotaBudgetAdvice(snap, now);
    expect(line).toContain("OC-Go=8/10 free (84% 5h, 3%/h)");
    expect(line).toContain("AG-Gem=1/1 free (28% 5h, 16%/h, throttled)");
    expect(line).toContain("AG-3P=0/1 (cooldown 4h22m)");

    const { config } = loadProfiles();
    const advice = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "coding",
        score: 3,
        category: "general",
        confidence: 0.9,
        risky: 0.1,
        reason: "Feature work",
        source: "judge",
      },
      config,
      {},
      now,
      "antigravity",
      "gemini-4-neon-medium",
      snap,
    );
    expect(advice.directive).toContain("Quota & parallelism budget:");
    expect(advice.directive).toContain("OC-Go=8/10 free");
  });
});
