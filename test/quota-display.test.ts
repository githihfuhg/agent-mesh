import { expect, it } from "bun:test";
import { quotaRows } from "../src/quota-display.ts";
import type { PoolBudgetView } from "../src/mcp/app/state.ts";

const idle: PoolBudgetView = {
  poolId: "opencode:go", runner: "opencode", window: "5h", remainingPct: null,
  burnRatePctPerHour: null, burnPressure: null, maxConcurrency: 4, allowedConcurrency: 4,
  activeSlots: 0, availableSlots: 4, state: "unknown",
};

it("hides unused pools and disconnected accounts, including stale percentages", () => {
  expect(quotaRows([idle, { ...idle, state: "auth_error", remainingPct: 90 }])).toEqual([]);
});

it("keeps measured zero, fractional reserves, busy pools and active cooldowns", () => {
  const rows = quotaRows([
    { ...idle, remainingPct: 0, state: "exhausted" },
    { ...idle, remainingPct: 0.7, state: "exhausted", window: "weekly" },
    { ...idle, activeSlots: 2 },
    { ...idle, state: "cooldown", cooldownUntil: 61000 },
    { ...idle, state: "cooldown", cooldownUntil: 500 },
  ], 1000);
  expect(rows.map(r => [r.value, r.status])).toEqual([
    ["0%", "Paused"], ["0.7%", "Paused"], ["—", "2 active"], ["—", "1m pause"],
  ]);
  expect(rows[1]?.period).toBe("7d");
});
