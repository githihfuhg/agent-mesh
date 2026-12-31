import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfiles, saveProfiles } from "../src/config.ts";
import { readLedger, summarizeLedger } from "../src/ledger.ts";
import { exampleProfilesPath } from "../src/paths.ts";
import { clearAllCooldowns, clearCooldown, loadQuotaState, recordRateLimit } from "../src/quota.ts";
import {
  addTargetToRole,
  canRemoveTarget,
  cycleTargetVariant,
  filterModels,
  moveChainItem,
  removeTargetFromRole,
  toggleRoleFlag,
} from "../src/tui/state.ts";
import type { ProfilesConfig } from "../src/types.ts";

describe("tui state & persistence helpers", () => {
  let tempHome = "";

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agent-mesh-tui-"));
  });

  afterEach(() => {
    if (tempHome) rmSync(tempHome, { recursive: true, force: true });
  });

  it("saveProfiles validates and writes JSON to target path", () => {
    const { config } = loadProfiles(exampleProfilesPath());
    const outPath = join(tempHome, "profiles.json");
    const saved = saveProfiles(config, outPath);
    expect(saved).toBe(outPath);
    expect(JSON.parse(readFileSync(outPath, "utf8"))).toEqual(config);

    const invalid = { ...config, version: 2 } as unknown as ProfilesConfig;
    expect(() => saveProfiles(invalid, outPath)).toThrow(/Invalid profiles configuration/);
  });

  it("clearCooldown and clearAllCooldowns reset quota entries", () => {
    const quotaFile = join(tempHome, "quota.json");
    const t0 = 1_700_000_000_000;
    recordRateLimit({ runner: "opencode", model: "m1" }, "429 limit", quotaFile, t0);
    recordRateLimit({ runner: "opencode", model: "m2" }, "quota_exceeded", quotaFile, t0);

    expect(clearCooldown("opencode:missing", quotaFile, t0)).toBe(false);
    expect(clearCooldown("opencode:m1", quotaFile, t0)).toBe(true);

    const afterOne = loadQuotaState(quotaFile);
    expect(afterOne["opencode:m1"]?.cooldownUntil).toBe(0);
    expect(afterOne["opencode:m1"]?.failures).toBe(0);
    expect(afterOne["opencode:m2"]?.cooldownUntil).toBeGreaterThan(t0);

    const clearedCount = clearAllCooldowns(quotaFile);
    expect(clearedCount).toBe(1);
    expect(loadQuotaState(quotaFile)).toEqual({});
  });

  it("readLedger skips malformed lines and summarizeLedger aggregates newest-first", () => {
    const ledgerFile = join(tempHome, "ledger.jsonl");
    const lines = [
      JSON.stringify({
        ts: "2026-12-08T10:00:00.000Z",
        op: "research",
        role: "research",
        runner: "opencode",
        model: "m1",
        fallbackUsed: false,
        durationMs: 100,
        ok: true,
        rateLimited: false,
        cwd: "/tmp",
        usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.001 },
      }),
      "{broken json line",
      "",
      JSON.stringify({
        ts: "2026-12-08T10:05:00.000Z",
        op: "delegate",
        role: "coder_routine",
        runner: "opencode",
        model: "m2",
        fallbackUsed: true,
        durationMs: 300,
        ok: false,
        rateLimited: true,
        cwd: "/tmp",
        usage: { inputTokens: 200, outputTokens: 40, costUsd: 0.002 },
      }),
    ];
    writeFileSync(ledgerFile, `${lines.join("\n")}\n`, "utf8");

    const rows = readLedger(ledgerFile);
    expect(rows).toHaveLength(2);

    const summary = summarizeLedger(rows);
    expect(summary.totalRuns).toBe(2);
    expect(summary.successCount).toBe(1);
    expect(summary.failCount).toBe(1);
    expect(summary.rateLimitedCount).toBe(1);
    expect(summary.fallbackCount).toBe(1);
    expect(summary.totalInputTokens).toBe(300);
    expect(summary.totalOutputTokens).toBe(60);
    expect(summary.totalCostUsd).toBeCloseTo(0.003, 6);
    expect(summary.byRole.research).toEqual({
      runs: 1,
      ok: 1,
      fallbacks: 0,
      avgDurationMs: 100,
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      costUsd: 0.001,
      avgOutputTokPerSec: 200,
      speedSource: "wall",
    });
    expect(summary.recent[0]?.ts).toBe("2026-12-08T10:05:00.000Z");
  });

  it("handles chain reordering, variant cycling, model add/remove, flags, and filtering", () => {
    const { config } = loadProfiles(exampleProfilesPath());

    const firstResearch = config.roles.research!.chain[0]!.model;
    const secondResearch = config.roles.research!.chain[1]!.model;
    const moved = moveChainItem(config, "research", 0, 1);
    expect(moved.roles.research!.chain[0]!.model).toBe(secondResearch);
    expect(moved.roles.research!.chain[1]!.model).toBe(firstResearch);

    // Standard variant cycle: low -> medium -> high -> max -> undefined -> low
    let cycled = cycleTargetVariant(config, "research", 0);
    expect(cycled.roles.research!.chain[0]!.variant).toBe("medium");
    cycled = cycleTargetVariant(cycled, "research", 0);
    expect(cycled.roles.research!.chain[0]!.variant).toBe("high");
    cycled = cycleTargetVariant(cycled, "research", 0);
    expect(cycled.roles.research!.chain[0]!.variant).toBe("max");
    cycled = cycleTargetVariant(cycled, "research", 0);
    expect(cycled.roles.research!.chain[0]!.variant).toBeUndefined();
    cycled = cycleTargetVariant(cycled, "research", 0);
    expect(cycled.roles.research!.chain[0]!.variant).toBe("low");

    // Checker has neverDowngrade=true: restricts cycle to high <-> max.
    let checkerCycled = cycleTargetVariant(config, "checker", 0);
    expect(checkerCycled.roles.checker!.chain[0]!.variant).toBe("max");
    checkerCycled = cycleTargetVariant(checkerCycled, "checker", 0);
    expect(checkerCycled.roles.checker!.chain[0]!.variant).toBe("high");

    // Add target sets default agent & deduplicates.
    const added = addTargetToRole(config, "research", {
      runner: "opencode",
      model: "opencode-go/gemini-4-argon",
      variant: "low",
    });
    const last = added.roles.research!.chain.at(-1)!;
    expect(last.agent).toBe("research");
    const deduped = addTargetToRole(added, "research", {
      runner: "opencode",
      model: "opencode-go/gemini-4-argon",
      variant: "low",
    });
    expect(deduped.roles.research!.chain).toHaveLength(added.roles.research!.chain.length);

    // Cannot remove the last remaining target.
    let shrunk = config;
    while (canRemoveTarget(shrunk, "research")) {
      shrunk = removeTargetFromRole(shrunk, "research", 0);
    }
    expect(shrunk.roles.research!.chain).toHaveLength(1);
    expect(removeTargetFromRole(shrunk, "research", 0).roles.research!.chain).toHaveLength(1);

    // Toggle flags.
    const toggled = toggleRoleFlag(config, "coder_routine", "readOnly");
    expect(toggled.roles.coder_routine!.readOnly).toBe(true);

    const toggledNoSkip = toggleRoleFlag(config, "coder_routine", "bypassSameModelSkip");
    expect(toggledNoSkip.roles.coder_routine!.bypassSameModelSkip).toBe(true);
    const toggledNoSkipOff = toggleRoleFlag(toggledNoSkip, "coder_routine", "bypassSameModelSkip");
    expect(toggledNoSkipOff.roles.coder_routine!.bypassSameModelSkip).toBe(false);

    const toggledRefusal = toggleRoleFlag(config, "coder_routine", "fallbackOnRefusal");
    expect(toggledRefusal.roles.coder_routine!.fallbackOnRefusal).toBe(true);
    const toggledRefusalOff = toggleRoleFlag(toggledRefusal, "coder_routine", "fallbackOnRefusal");
    expect(toggledRefusalOff.roles.coder_routine!.fallbackOnRefusal).toBe(false);

    // Filter models by multi-token query.
    const filtered = filterModels(
      ["opencode/deepseek-v4.1-flash-free", "opencode-go/qwen3.8-flash", "openai/gpt-6.1-sol"],
      "flash qwen",
    );
    expect(filtered).toEqual(["opencode-go/qwen3.8-flash"]);
  });
});
