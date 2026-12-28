import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultQuotaPolicyConfig } from "../src/config.ts";
import { recordAuthError } from "../src/quota.ts";
import { listLiveRuns } from "../src/runs.ts";
import { executeWithFallback } from "../src/runners/index.ts";
import { detectCliEarlyAbort, runSubprocess } from "../src/runners/shared.ts";
import { releaseSlot, releaseSlotWithStatus, tryAcquireSlot } from "../src/slots.ts";
import type { ProfilesConfig, QuotaBudgetSnapshot } from "../src/types.ts";

function makeTestConfig(): ProfilesConfig {
  return {
    version: 1,
    defaultTimeoutMs: 60_000,
    quotaPolicy: defaultQuotaPolicyConfig("antigravity-20"),
    roles: {
      coder_routine: {
        description: "coding",
        chain: [
          { runner: "antigravity", model: "gemini-4-neon-high" },
          { runner: "antigravity", model: "gemini-4-neon-medium" },
          { runner: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
        ],
      },
      checker: {
        description: "checker",
        neverDowngrade: true,
        chain: [
          { runner: "antigravity", model: "gemini-4-neon-high" },
          { runner: "opencode", model: "opencode-go/qwen4-max" },
        ],
      },
    },
  };
}

describe("streaming fast-fail & spillover/queue fallback", () => {
  test("detectCliEarlyAbort aborts immediately on AGY_ERROR 429 in stderr, ignores assistant prose in stdout", async () => {
    // Assistant prose mentioning 429 / RESOURCE_EXHAUSTED in stdout must NOT trigger early abort
    expect(
      detectCliEarlyAbort(
        "antigravity",
        "stdout",
        "We should handle HTTP 429 RESOURCE_EXHAUSTED errors cleanly in the client.",
        "We should handle HTTP 429 RESOURCE_EXHAUSTED errors cleanly in the client.",
      ),
    ).toBeNull();

    // Real hung subprocess printing AGY_ERROR 429 to stderr and sleeping 30s must abort in <2s
    const start = Date.now();
    const res = await runSubprocess(
      [
        "sh",
        "-c",
        'echo \'error: Individual quota reached. Resets in 1h5m38s.\' >&2; echo \'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","error_code":429}\' >&2; sleep 30',
      ],
      {
        cwd: process.cwd(),
        timeoutMs: 30_000,
        earlyAbortGraceMs: 100,
        detectEarlyAbort: (stream, chunk, recent) =>
          detectCliEarlyAbort("antigravity", stream, chunk, recent),
      },
    );
    const elapsed = Date.now() - start;
    expect(res.earlyAbort?.errorKind).toBe("rate_limited");
    expect(res.earlyAbort?.rateLimited).toBe(true);
    expect(res.stderr).toContain("Resets in 1h5m38s");
    expect(elapsed).toBeLessThan(3_000);
  });

  test("startup watchdog kills silently hung process quickly", async () => {
    const start = Date.now();
    const res = await runSubprocess(["sh", "-c", "sleep 30"], {
      cwd: process.cwd(),
      timeoutMs: 30_000,
      startupTimeoutMs: 250,
    });
    const elapsed = Date.now() - start;
    expect(res.timedOut).toBe(true);
    expect(res.stallKind).toBe("startup");
    expect(elapsed).toBeLessThan(3_000);
  });

  test("skips sibling antigravity Gemini model immediately after first 429 and falls back to opencode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-fb-pool-"));
    try {
      const quotaPath = join(dir, "quota.json");
      const ledgerFilePath = join(dir, "ledger.jsonl");
      const called: string[] = [];

      const res = await executeWithFallback({
        op: "delegate",
        role: "coder_routine",
        prompt: "Implement feature",
        cwd: dir,
        inheritContext: false,
        config: makeTestConfig(),
        quotaPath,
        ledgerFilePath,
        runTargetFn: async (req) => {
          called.push(`${req.target.runner}:${req.target.model}`);
          if (req.target.runner === "antigravity") {
            return {
              ok: false,
              runner: req.target.runner,
              model: req.target.model,
              output: "",
              durationMs: 150,
              exitCode: 1,
              rateLimited: true,
              errorKind: "rate_limited",
              error: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h5m38s.",
            };
          }
          return {
            ok: true,
            runner: req.target.runner,
            model: req.target.model,
            output: "Done via OpenCode",
            durationMs: 200,
            exitCode: 0,
            rateLimited: false,
            errorKind: "none",
          };
        },
      });

      expect(res.result.ok).toBe(true);
      expect(res.result.runner).toBe("opencode");
      // gemini-4-neon-medium MUST be skipped because pool:antigravity:gemini entered cooldown!
      expect(called).toEqual([
        "antigravity:gemini-4-neon-high",
        "opencode:opencode-go/deepseek-v4.1-flash",
      ]);
      expect(res.fallbackUsed).toBe(true);
      expect(res.fallbackTrace?.some((t) => t.model === "gemini-4-neon-medium" && t.outcome === "skipped")).toBe(
        true,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Option A spillover: when antigravity:gemini is saturated, coder_routine spills over to opencode immediately", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-spill-"));
    try {
      const quotaPath = join(dir, "quota.json");
      const slotsPath = join(dir, "slots.json");
      const slotsLockPath = join(dir, "slots.lock");
      const ledgerFilePath = join(dir, "ledger.jsonl");

      // Occupy both antigravity:gemini slots (maxConcurrency=2 on antigravity-20)
      const s1 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "existing_1",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      const s2 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "existing_2",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      expect(s1.acquired && s2.acquired).toBe(true);

      const called: string[] = [];
      const res = await executeWithFallback({
        op: "delegate",
        role: "coder_routine",
        prompt: "Build widget",
        cwd: dir,
        inheritContext: false,
        config: makeTestConfig(),
        quotaPath,
        slotsPath,
        slotsLockPath,
        ledgerFilePath,
        runTargetFn: async (req) => {
          called.push(`${req.target.runner}:${req.target.model}`);
          return {
            ok: true,
            runner: req.target.runner,
            model: req.target.model,
            output: "Spilled over cleanly",
            durationMs: 50,
            exitCode: 0,
            rateLimited: false,
            errorKind: "none",
          };
        },
      });

      expect(res.result.ok).toBe(true);
      expect(called).toEqual(["opencode:opencode-go/deepseek-v4.1-flash"]);
      expect(res.fallbackUsed).toBe(true);
      expect(res.fallbackTrace?.some((t) => t.outcome === "spillover")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("neverDowngrade guard: checker queues instead of spilling over when primary pool is saturated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-ndg-"));
    try {
      const quotaPath = join(dir, "quota.json");
      const slotsPath = join(dir, "slots.json");
      const slotsLockPath = join(dir, "slots.lock");
      const ledgerFilePath = join(dir, "ledger.jsonl");

      // Saturate antigravity:gemini (2/2 slots), then release one slot after 120ms
      const s1 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "existing_1",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      const s2 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "existing_2",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      expect(s1.acquired && s2.acquired).toBe(true);

      setTimeout(() => {
        releaseSlot(s1.lease!.slotId, { slotsPath, lockPath: slotsLockPath });
      }, 120);

      const called: string[] = [];
      const res = await executeWithFallback({
        op: "delegate",
        role: "checker",
        prompt: "Review PR",
        cwd: dir,
        inheritContext: false,
        config: makeTestConfig(),
        quotaPath,
        slotsPath,
        slotsLockPath,
        queueTimeoutMs: 2_000,
        queuePollMs: 40,
        ledgerFilePath,
        runTargetFn: async (req) => {
          called.push(`${req.target.runner}:${req.target.model}`);
          return {
            ok: true,
            runner: req.target.runner,
            model: req.target.model,
            output: "Checked on primary!",
            durationMs: 20,
            exitCode: 0,
            rateLimited: false,
            errorKind: "none",
          };
        },
      });

      expect(res.result.ok).toBe(true);
      // Must wait for antigravity:gemini instead of spilling over to opencode!
      expect(called).toEqual(["antigravity:gemini-4-neon-high"]);
      expect(res.fallbackUsed).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fails fast without invoking coolingDown[0] when all pools are exhausted in quota-budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-all-exhausted-"));
    try {
      const quotaPath = join(dir, "quota.json");
      const ledgerFilePath = join(dir, "ledger.jsonl");
      const nowIso = new Date().toISOString();
      const exhaustedSnap: QuotaBudgetSnapshot = {
        updatedAt: nowIso,
        pools: {
          "antigravity:gemini": {
            poolId: "antigravity:gemini",
            runner: "antigravity",
            window: "5h",
            remainingPct: 5,
            weeklyRemainingPct: null,
            burnRatePctPerHour: 20,
            safeBurnRatePctPerHour: 0,
            burnPressure: 99,
            timeToExhaustionHours: 0,
            maxConcurrency: 2,
            allowedConcurrency: 0,
            activeSlots: 0,
            availableSlots: 0,
            state: "exhausted",
            reason: "remaining 5% <= 15% reserve floor",
            updatedAt: nowIso,
          },
          "opencode:go": {
            poolId: "opencode:go",
            runner: "opencode",
            window: "5h",
            remainingPct: 2,
            weeklyRemainingPct: null,
            burnRatePctPerHour: 15,
            safeBurnRatePctPerHour: 0,
            burnPressure: 99,
            timeToExhaustionHours: 0,
            maxConcurrency: 10,
            allowedConcurrency: 0,
            activeSlots: 0,
            availableSlots: 0,
            state: "exhausted",
            reason: "remaining 2% <= 5% reserve floor",
            updatedAt: nowIso,
          },
        },
      };

      let calls = 0;
      const res = await executeWithFallback({
        op: "delegate",
        role: "coder_routine",
        prompt: "Anything",
        cwd: dir,
        inheritContext: false,
        config: makeTestConfig(),
        quotaPath,
        quotaBudgetSnapshot: exhaustedSnap,
        ledgerFilePath,
        runTargetFn: async () => {
          calls += 1;
          throw new Error("Should not have been invoked");
        },
      });

      expect(calls).toBe(0);
      expect(res.result.ok).toBe(false);
      expect(res.result.errorKind).toBe("rate_limited");
      expect(res.result.error).toContain("All targets exhausted or cooling down");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cross-attempt partial stdout is isolated before the next fallback attempt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-attempt-buffer-"));
    try {
      const runsStore = {
        runsPath: join(dir, "active-runs.json"),
        logsDir: join(dir, "logs"),
      };
      let calls = 0;
      const res = await executeWithFallback({
        op: "delegate",
        role: "coder_routine",
        prompt: "Stream isolation",
        cwd: dir,
        inheritContext: false,
        config: makeTestConfig(),
        quotaPath: join(dir, "quota.json"),
        ledgerFilePath: join(dir, "ledger.jsonl"),
        runsStore,
        trackLiveRun: true,
        runTargetFn: async (req) => {
          calls += 1;
          if (calls === 1) {
            req.onOutputChunk?.(
              '{"event":"result","result":{"status":"SUCCESS","response":"PARTIAL',
              "stdout",
            );
            return {
              ok: false,
              runner: req.target.runner,
              model: req.target.model,
              output: "",
              durationMs: 10,
              exitCode: 1,
              rateLimited: false,
              errorKind: "execution_error",
              error: "first attempt failed",
            };
          }
          req.onOutputChunk?.(
            `${JSON.stringify({
              event: "result",
              result: { status: "SUCCESS", response: "Second attempt clean" },
            })}\n`,
            "stdout",
          );
          return {
            ok: true,
            runner: req.target.runner,
            model: req.target.model,
            output: "Second attempt clean",
            durationMs: 10,
            exitCode: 0,
            rateLimited: false,
            errorKind: "none",
          };
        },
      });

      expect(res.result.ok).toBe(true);
      expect(calls).toBe(2);
      const run = listLiveRuns(runsStore).find((r) => r.id === res.runId);
      const tail = run?.logTail ?? "";
      expect(tail).toContain("Second attempt clean");
      expect(tail).not.toContain("PARTIAL");
      expect(tail).not.toContain('"event":"result"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("role saturation breaks immediately without probing fallback pools and logs role reason", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-role-sat-"));
    try {
      const quotaPath = join(dir, "quota.json");
      const slotsPath = join(dir, "slots.json");
      const slotsLockPath = join(dir, "slots.lock");
      const ledgerFilePath = join(dir, "ledger.jsonl");
      const runsStore = {
        runsPath: join(dir, "active-runs.json"),
        logsDir: join(dir, "logs"),
      };
      const cfg: ProfilesConfig = {
        version: 1,
        defaultTimeoutMs: 60_000,
        quotaPolicy: defaultQuotaPolicyConfig("antigravity-20"),
        roles: {
          research: {
            description: "research",
            readOnly: true,
            maxConcurrency: 1,
            chain: [
              { runner: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
              { runner: "antigravity", model: "gemini-helium-medium" },
            ],
          },
        },
      };

      const nowIso = new Date().toISOString();
      const budgetSnap: QuotaBudgetSnapshot = {
        updatedAt: nowIso,
        pools: {
          "opencode:go": {
            poolId: "opencode:go",
            runner: "opencode",
            window: "5h",
            remainingPct: 80,
            weeklyRemainingPct: null,
            burnRatePctPerHour: 1,
            safeBurnRatePctPerHour: 10,
            burnPressure: 0.1,
            timeToExhaustionHours: 80,
            maxConcurrency: 10,
            allowedConcurrency: 10,
            activeSlots: 1,
            availableSlots: 9,
            state: "healthy",
            updatedAt: nowIso,
          },
          "antigravity:gemini": {
            poolId: "antigravity:gemini",
            runner: "antigravity",
            window: "5h",
            remainingPct: 0,
            weeklyRemainingPct: null,
            burnRatePctPerHour: 10,
            safeBurnRatePctPerHour: 0,
            burnPressure: 99,
            timeToExhaustionHours: 0,
            maxConcurrency: 2,
            allowedConcurrency: 0,
            activeSlots: 2,
            availableSlots: 0,
            state: "exhausted",
            reason: "fallback pool exhausted",
            updatedAt: nowIso,
          },
        },
      };

      const held = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        chatId: "chat_a",
        runId: "held_1",
        allowedConcurrency: 10,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath: slotsLockPath,
      });
      expect(held.acquired).toBe(true);

      // Also occupy fallback pool (antigravity:gemini 2/2) by another chat/role and mark it
      // exhausted in quotaBudgetSnapshot so removing `break` on role saturation leaves a
      // skipped trace entry for antigravity:gemini.
      const fb1 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        role: "coder_routine",
        chatId: "chat_other",
        runId: "fb_held_1",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      const fb2 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        role: "coder_routine",
        chatId: "chat_other",
        runId: "fb_held_2",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      expect(fb1.acquired && fb2.acquired).toBe(true);

      const res = await executeWithFallback({
        op: "research",
        role: "research",
        prompt: "Lookup files",
        cwd: dir,
        chatId: "chat_a",
        inheritContext: false,
        config: cfg,
        quotaPath,
        quotaBudgetSnapshot: budgetSnap,
        slotsPath,
        slotsLockPath,
        queueTimeoutMs: 120,
        queuePollMs: 40,
        ledgerFilePath,
        runsStore,
        trackLiveRun: true,
        runTargetFn: async () => {
          throw new Error("Should not have executed while role is saturated");
        },
      });

      expect(res.result.ok).toBe(false);
      expect(res.result.errorKind).toBe("timeout");
      expect(res.result.rateLimited).toBe(false);
      expect(res.result.error).toContain("Queue timed out");
      expect(res.result.error).toContain("role research saturated (1/1 slots)");
      expect(res.result.error).not.toContain("antigravity:gemini");
      expect(res.fallbackTrace?.some((t) => t.poolId === "antigravity:gemini")).toBe(false);

      const run = listLiveRuns(runsStore).find((r) => r.id === res.runId);
      const tail = run?.logTail ?? "";
      expect(tail).toContain("[queued] waiting for free slot (role research saturated (1/1 slots))...");
      expect(tail).not.toContain("AG-Gem");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("logs role saturation reason on mixed pool + role saturation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-mixed-sat-log-"));
    try {
      const quotaPath = join(dir, "quota.json");
      const slotsPath = join(dir, "slots.json");
      const slotsLockPath = join(dir, "slots.lock");
      const ledgerFilePath = join(dir, "ledger.jsonl");
      const runsStore = {
        runsPath: join(dir, "active-runs.json"),
        logsDir: join(dir, "logs"),
      };
      const nowIso = new Date().toISOString();
      const cfg: ProfilesConfig = {
        version: 1,
        defaultTimeoutMs: 60_000,
        quotaPolicy: defaultQuotaPolicyConfig("antigravity-20"),
        roles: {
          research: {
            description: "research",
            readOnly: true,
            maxConcurrency: 1,
            chain: [
              { runner: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
              { runner: "antigravity", model: "gemini-helium-medium" },
            ],
          },
        },
      };
      const budgetSnap: QuotaBudgetSnapshot = {
        updatedAt: nowIso,
        pools: {
          "opencode:go": {
            poolId: "opencode:go",
            runner: "opencode",
            window: "5h",
            remainingPct: 80,
            weeklyRemainingPct: null,
            burnRatePctPerHour: 1,
            safeBurnRatePctPerHour: 10,
            burnPressure: 0.1,
            timeToExhaustionHours: 80,
            maxConcurrency: 1,
            allowedConcurrency: 1,
            activeSlots: 1,
            availableSlots: 0,
            state: "healthy",
            updatedAt: nowIso,
          },
          "antigravity:gemini": {
            poolId: "antigravity:gemini",
            runner: "antigravity",
            window: "5h",
            remainingPct: 80,
            weeklyRemainingPct: null,
            burnRatePctPerHour: 1,
            safeBurnRatePctPerHour: 10,
            burnPressure: 0.1,
            timeToExhaustionHours: 80,
            maxConcurrency: 2,
            allowedConcurrency: 2,
            activeSlots: 1,
            availableSlots: 1,
            state: "healthy",
            updatedAt: nowIso,
          },
        },
      };

      // Primary pool (opencode:go) saturated by pool via another chat/role.
      const poolHeld = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "coder_routine",
        chatId: "chat_other",
        runId: "pool_held",
        allowedConcurrency: 1,
        slotsPath,
        lockPath: slotsLockPath,
      });
      // Fallback pool (antigravity:gemini) saturated by role for chat_a.
      const roleHeld = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        role: "research",
        chatId: "chat_a",
        runId: "role_held",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath: slotsLockPath,
      });
      expect(poolHeld.acquired && roleHeld.acquired).toBe(true);

      const res = await executeWithFallback({
        op: "research",
        role: "research",
        prompt: "Mixed saturation lookup",
        cwd: dir,
        chatId: "chat_a",
        inheritContext: false,
        config: cfg,
        quotaPath,
        quotaBudgetSnapshot: budgetSnap,
        slotsPath,
        slotsLockPath,
        queueTimeoutMs: 120,
        queuePollMs: 40,
        ledgerFilePath,
        runsStore,
        trackLiveRun: true,
        runTargetFn: async () => {
          throw new Error("Should not execute");
        },
      });

      expect(res.result.ok).toBe(false);
      expect(res.result.errorKind).toBe("timeout");
      const run = listLiveRuns(runsStore).find((r) => r.id === res.runId);
      const tail = run?.logTail ?? "";
      expect(tail).toContain("[queued] waiting for free slot (role research saturated (1/1 slots))...");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("queue retries once more after sleeping up to queueTimeoutMs instead of skipping final check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-last-sleep-"));
    try {
      const quotaPath = join(dir, "quota.json");
      const slotsPath = join(dir, "slots.json");
      const slotsLockPath = join(dir, "slots.lock");
      const ledgerFilePath = join(dir, "ledger.jsonl");

      const s1 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "existing_1",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      const s2 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "existing_2",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      expect(s1.acquired && s2.acquired).toBe(true);

      // queuePollMs (300ms) > queueTimeoutMs (150ms): the single sleep consumes the entire budget.
      // Release happens during that sleep, so only the post-sleep retry can acquire it.
      setTimeout(() => {
        releaseSlot(s1.lease!.slotId, { slotsPath, lockPath: slotsLockPath });
      }, 60);

      const res = await executeWithFallback({
        op: "delegate",
        role: "checker",
        prompt: "Review",
        cwd: dir,
        inheritContext: false,
        config: makeTestConfig(),
        quotaPath,
        slotsPath,
        slotsLockPath,
        queueTimeoutMs: 150,
        queuePollMs: 300,
        ledgerFilePath,
        runTargetFn: async (req) => ({
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "Acquired on post-sleep retry",
          durationMs: 10,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        }),
      });

      expect(res.result.ok).toBe(true);
      expect(res.result.output).toBe("Acquired on post-sleep retry");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("excludes runner execution time from queueTimeoutMs budget across fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-queue-budget-"));
    try {
      const quotaPath = join(dir, "quota.json");
      const slotsPath = join(dir, "slots.json");
      const slotsLockPath = join(dir, "slots.lock");
      const ledgerFilePath = join(dir, "ledger.jsonl");
      const nowIso = new Date().toISOString();

      const cfg: ProfilesConfig = {
        version: 1,
        defaultTimeoutMs: 60_000,
        quotaPolicy: defaultQuotaPolicyConfig("antigravity-20"),
        roles: {
          coder_routine: {
            description: "coding",
            chain: [
              { runner: "antigravity", model: "gemini-4-neon-high" },
              { runner: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
            ],
          },
        },
      };
      const snap: QuotaBudgetSnapshot = {
        updatedAt: nowIso,
        pools: {
          "antigravity:gemini": {
            poolId: "antigravity:gemini",
            runner: "antigravity",
            window: "5h",
            remainingPct: 80,
            weeklyRemainingPct: null,
            burnRatePctPerHour: 1,
            safeBurnRatePctPerHour: 10,
            burnPressure: 0.1,
            timeToExhaustionHours: 80,
            maxConcurrency: 1,
            allowedConcurrency: 1,
            activeSlots: 1,
            availableSlots: 0,
            state: "healthy",
            updatedAt: nowIso,
          },
          "opencode:go": {
            poolId: "opencode:go",
            runner: "opencode",
            window: "5h",
            remainingPct: 80,
            weeklyRemainingPct: null,
            burnRatePctPerHour: 1,
            safeBurnRatePctPerHour: 10,
            burnPressure: 0.1,
            timeToExhaustionHours: 80,
            maxConcurrency: 1,
            allowedConcurrency: 1,
            activeSlots: 1,
            availableSlots: 0,
            state: "healthy",
            updatedAt: nowIso,
          },
        },
      };

      const agHold = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "ag_hold",
        allowedConcurrency: 1,
        slotsPath,
        lockPath: slotsLockPath,
      });
      const ocHold = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        runId: "oc_hold",
        allowedConcurrency: 1,
        slotsPath,
        lockPath: slotsLockPath,
      });
      expect(agHold.acquired && ocHold.acquired).toBe(true);

      // Release primary quickly so initial queue wait consumes only ~40ms of the 250ms budget.
      setTimeout(() => {
        releaseSlot(agHold.lease!.slotId, { slotsPath, lockPath: slotsLockPath });
      }, 40);

      let calls = 0;
      const res = await executeWithFallback({
        op: "delegate",
        role: "coder_routine",
        prompt: "Fallback after long runner",
        cwd: dir,
        inheritContext: false,
        config: cfg,
        quotaPath,
        quotaBudgetSnapshot: snap,
        slotsPath,
        slotsLockPath,
        queueTimeoutMs: 250,
        queuePollMs: 30,
        ledgerFilePath,
        runTargetFn: async (req) => {
          calls += 1;
          if (req.target.runner === "antigravity") {
            // Run longer than queueTimeoutMs (250ms) and fail.
            await new Promise((resolve) => setTimeout(resolve, 350));
            // Release opencode:go shortly after this runner fails (still within remaining queue budget).
            setTimeout(() => {
              releaseSlot(ocHold.lease!.slotId, { slotsPath, lockPath: slotsLockPath });
            }, 50);
            return {
              ok: false,
              runner: req.target.runner,
              model: req.target.model,
              output: "",
              durationMs: 350,
              exitCode: 1,
              rateLimited: false,
              errorKind: "execution_error",
              error: "primary failed after long run",
            };
          }
          return {
            ok: true,
            runner: req.target.runner,
            model: req.target.model,
            output: "Fallback succeeded within queue budget",
            durationMs: 20,
            exitCode: 0,
            rateLimited: false,
            errorKind: "none",
          };
        },
      });

      expect(res.result.ok).toBe(true);
      expect(res.result.output).toBe("Fallback succeeded within queue budget");
      expect(calls).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("finalizes live run when target becomes auth-blocked during queue wait", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-auth-after-queue-"));
    try {
      const quotaPath = join(dir, "quota.json");
      const slotsPath = join(dir, "slots.json");
      const slotsLockPath = join(dir, "slots.lock");
      const ledgerFilePath = join(dir, "ledger.jsonl");
      const runsStore = {
        runsPath: join(dir, "active-runs.json"),
        logsDir: join(dir, "logs"),
      };
      const target = { runner: "antigravity" as const, model: "gemini-4-neon-high" };
      const cfg: ProfilesConfig = {
        version: 1,
        defaultTimeoutMs: 60_000,
        quotaPolicy: defaultQuotaPolicyConfig("antigravity-20"),
        roles: {
          checker: {
            description: "checker",
            neverDowngrade: true,
            chain: [target],
          },
        },
      };

      const s1 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "hold_1",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      const s2 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "hold_2",
        allowedConcurrency: 2,
        slotsPath,
        lockPath: slotsLockPath,
      });
      expect(s1.acquired && s2.acquired).toBe(true);

      setTimeout(() => {
        recordAuthError(target, "401 unauthorized token expired", quotaPath);
        releaseSlot(s1.lease!.slotId, { slotsPath, lockPath: slotsLockPath });
      }, 50);

      const res = await executeWithFallback({
        op: "delegate",
        role: "checker",
        prompt: "Review after queue",
        cwd: dir,
        inheritContext: false,
        config: cfg,
        quotaPath,
        slotsPath,
        slotsLockPath,
        queueTimeoutMs: 1_000,
        queuePollMs: 30,
        ledgerFilePath,
        runsStore,
        trackLiveRun: true,
        runTargetFn: async () => {
          throw new Error("Should not execute auth-blocked target");
        },
      });

      expect(res.result.ok).toBe(false);
      expect(res.result.errorKind).toBe("auth_error");
      expect(res.runId).toBeDefined();
      const run = listLiveRuns(runsStore).find((r) => r.id === res.runId);
      expect(run).toBeDefined();
      expect(run?.status).toBe("failed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("already-absent lease returns immediately without 750ms retry delay", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-absent-release-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const slotsLockPath = join(dir, "slots.lock");
      const quotaPath = join(dir, "quota.json");
      const ledgerFilePath = join(dir, "ledger.jsonl");

      const directStart = Date.now();
      expect(
        releaseSlotWithStatus("slot_nonexistent", { slotsPath, lockPath: slotsLockPath }),
      ).toBe("absent");
      expect(Date.now() - directStart).toBeLessThan(200);

      const runStart = Date.now();
      const res = await executeWithFallback({
        op: "delegate",
        role: "checker",
        prompt: "Absent lease cleanup",
        cwd: dir,
        inheritContext: false,
        config: makeTestConfig(),
        quotaPath,
        slotsPath,
        slotsLockPath,
        ledgerFilePath,
        runTargetFn: async (req) => {
          // Simulate lease disappearing before finally runs
          rmSync(slotsPath, { force: true });
          return {
            ok: true,
            runner: req.target.runner,
            model: req.target.model,
            output: "Done",
            durationMs: 10,
            exitCode: 0,
            rateLimited: false,
            errorKind: "none",
          };
        },
      });
      const elapsed = Date.now() - runStart;
      expect(res.result.ok).toBe(true);
      expect(elapsed).toBeLessThan(400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
