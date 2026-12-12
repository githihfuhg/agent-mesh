import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultQuotaPolicyConfig } from "../src/config.ts";
import {
  computeBurnRate,
  computePoolBudget,
  ensureFreshQuotaBudget,
  readQuotaBudget,
  refreshQuotaBudget,
} from "../src/quota-monitor.ts";
import type { HarnessQuotaBucket, HarnessQuotaSnapshot, QuotaHistorySample } from "../src/types.ts";

describe("quota monitor, burn-rate engine & dynamic concurrency scaling", () => {
  test("computes burn rate and discards pre-reset samples across a quota reset boundary", () => {
    const base = Date.parse("2026-12-11T18:00:00.000Z");
    const samples: QuotaHistorySample[] = [
      // Pre-reset window (old resetAt, drained down to 10%)
      {
        ts: base - 45 * 60_000,
        poolId: "antigravity:gemini",
        window: "5h",
        remainingPct: 30,
        resetAt: "2026-12-11T17:30:00.000Z",
        activeSlots: 2,
      },
      {
        ts: base - 35 * 60_000,
        poolId: "antigravity:gemini",
        window: "5h",
        remainingPct: 10,
        resetAt: "2026-12-11T17:30:00.000Z",
        activeSlots: 2,
      },
      // Post-reset window (jumped back to 100%, then burned 15% over 30 min = 30%/h)
      {
        ts: base - 30 * 60_000,
        poolId: "antigravity:gemini",
        window: "5h",
        remainingPct: 100,
        resetAt: "2026-12-11T22:30:00.000Z",
        activeSlots: 1,
      },
      {
        ts: base,
        poolId: "antigravity:gemini",
        window: "5h",
        remainingPct: 85,
        resetAt: "2026-12-11T22:30:00.000Z",
        activeSlots: 1,
      },
    ];

    const res = computeBurnRate(samples, "antigravity:gemini", "5h", base);
    expect(res.sampleCount).toBe(2);
    expect(res.burnRatePctPerHour).toBe(30);
  });

  test("scales concurrency differently for opencode:go (10 slots) vs antigravity:gemini (2 slots) and throttles on burn rate", () => {
    const now = Date.parse("2026-12-11T19:00:00.000Z");
    const resetAt = new Date(now + 4 * 3_600_000).toISOString(); // 4h left
    const policy = defaultQuotaPolicyConfig("antigravity-20");

    // OpenCode Go: 90% remaining, slow burn (2%/h) -> full 9-10 slots
    const ocBuckets: HarnessQuotaBucket[] = [
      { id: "oc-5h", group: "OpenCode", label: "5h limit", window: "5h", remainingPct: 90, usedPct: 10, resetAt },
    ];
    const ocHistory: QuotaHistorySample[] = [
      { ts: now - 30 * 60_000, poolId: "opencode:go", window: "5h", remainingPct: 91, resetAt, activeSlots: 2 },
      { ts: now, poolId: "opencode:go", window: "5h", remainingPct: 90, resetAt, activeSlots: 2 },
    ];
    const ocBudget = computePoolBudget({
      poolId: "opencode:go",
      buckets: ocBuckets,
      history: ocHistory,
      quotaState: {},
      activeSlots: 2,
      policy,
      nowMs: now,
    });
    expect(ocBudget.allowedConcurrency).toBeGreaterThanOrEqual(9);
    expect(ocBudget.availableSlots).toBe(ocBudget.allowedConcurrency - 2);
    expect(ocBudget.burnRatePctPerHour).toBe(2);

    // Antigravity Gemini: 25% remaining (floor 15% -> 10% usable over 4h = 2.5%/h safe pace),
    // burning at 20%/h -> burnPressure = 8x (> 3x and < floor+15) -> pre-emptively throttled to 0!
    const agBuckets: HarnessQuotaBucket[] = [
      { id: "ag-5h", group: "Gemini", label: "5h limit", window: "5h", remainingPct: 25, usedPct: 75, resetAt },
    ];
    const agHistory: QuotaHistorySample[] = [
      { ts: now - 30 * 60_000, poolId: "antigravity:gemini", window: "5h", remainingPct: 35, resetAt, activeSlots: 2 },
      { ts: now, poolId: "antigravity:gemini", window: "5h", remainingPct: 25, resetAt, activeSlots: 2 },
    ];
    const agBudget = computePoolBudget({
      poolId: "antigravity:gemini",
      buckets: agBuckets,
      history: agHistory,
      quotaState: {},
      activeSlots: 0,
      policy,
      nowMs: now,
    });
    expect(agBudget.burnRatePctPerHour).toBe(20);
    expect(agBudget.allowedConcurrency).toBe(0);
    expect(agBudget.state).toBe("throttled");
  });

  test("weekly safety guard blocks pool when 5h is 80% but weekly is below reserve floor", () => {
    const now = Date.parse("2026-12-11T19:00:00.000Z");
    const policy = defaultQuotaPolicyConfig("antigravity-20");
    const buckets: HarnessQuotaBucket[] = [
      { id: "5h", group: "Gemini", label: "5h limit", window: "5h", remainingPct: 80, usedPct: 20 },
      { id: "wk", group: "Gemini", label: "Weekly limit", window: "weekly", remainingPct: 8, usedPct: 92 },
    ];
    const budget = computePoolBudget({
      poolId: "antigravity:gemini",
      buckets,
      history: [],
      quotaState: {},
      activeSlots: 0,
      policy,
      nowMs: now,
    });
    expect(budget.remainingPct).toBe(8);
    expect(budget.allowedConcurrency).toBe(0);
    expect(budget.state).toBe("exhausted");
  });

  test("deduplicates cross-process refreshes (30s normal, 10s forced) and persists budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-monitor-"));
    try {
      const budgetPath = join(dir, "quota-budget.json");
      const historyPath = join(dir, "quota-history.jsonl");
      const lockPath = join(dir, "quota-refresh.lock");
      const quotaPath = join(dir, "quota.json");
      const slotsPath = join(dir, "slots.json");

      let collectCalls = 0;
      const collectFn = async (): Promise<HarnessQuotaSnapshot[]> => {
        collectCalls += 1;
        return [
          {
            runner: "opencode",
            status: "ok",
            detail: "ok",
            fetchedAt: new Date().toISOString(),
            buckets: [
              { id: "oc-5h", group: "OpenCode", label: "5h limit", window: "5h", remainingPct: 92, usedPct: 8 },
            ],
          },
        ];
      };

      const t0 = Date.parse("2026-12-11T19:00:00.000Z");
      await refreshQuotaBudget({ budgetPath, historyPath, lockPath, quotaPath, slotsPath, collectFn, nowMs: t0 });
      expect(collectCalls).toBe(1);

      // Within 30s -> deduped
      await refreshQuotaBudget({ budgetPath, historyPath, lockPath, quotaPath, slotsPath, collectFn, nowMs: t0 + 10_000 });
      expect(collectCalls).toBe(1);

      // Forced refresh -> runs
      await refreshQuotaBudget({ force: true, budgetPath, historyPath, lockPath, quotaPath, slotsPath, collectFn, nowMs: t0 + 12_000 });
      expect(collectCalls).toBe(2);

      // Second forced refresh within 10s -> deduped
      await refreshQuotaBudget({ force: true, budgetPath, historyPath, lockPath, quotaPath, slotsPath, collectFn, nowMs: t0 + 15_000 });
      expect(collectCalls).toBe(2);

      const read = readQuotaBudget({ budgetPath, slotsPath, quotaPath, nowMs: t0 + 16_000 });
      expect(read?.pools["opencode:go"]?.remainingPct).toBe(92);

      // Stale budget (> 135s) triggers inline refresh via ensureFreshQuotaBudget
      const fresh = await ensureFreshQuotaBudget({
        budgetPath,
        historyPath,
        lockPath,
        quotaPath,
        slotsPath,
        collectFn,
        nowMs: t0 + 200_000,
      });
      expect(collectCalls).toBe(3);
      expect(fresh.pools["opencode:go"]?.remainingPct).toBe(92);
      const policy = defaultQuotaPolicyConfig();
      const changed = await ensureFreshQuotaBudget({
        config: { version: 1, roles: {}, defaultTimeoutMs: 900000,
          quotaPolicy: { ...policy, pools: { ...policy.pools,
            "opencode:go": { maxConcurrency: 1, reserveFloorPct: 95 } } } },
        budgetPath, historyPath, lockPath, quotaPath, slotsPath, collectFn, nowMs: t0 + 201_000,
      });
      expect(collectCalls).toBe(4);
      expect(changed.pools["opencode:go"]?.allowedConcurrency).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
