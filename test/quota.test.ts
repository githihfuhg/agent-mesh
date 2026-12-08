import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfiles } from "../src/config.ts";
import {
  isCoolingDown,
  isRateLimitError,
  loadQuotaState,
  orderTargetsByHealth,
  recordRateLimit,
  recordSuccess,
  targetKey,
} from "../src/quota.ts";
import { executeWithFallback } from "../src/runners/index.ts";
import type { RunnerTarget } from "../src/types.ts";

describe("quota & fallback", () => {
  let tempHome = "";
  const prevMeshHome = process.env.AGENT_MESH_HOME;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agent-mesh-quota-"));
    process.env.AGENT_MESH_HOME = tempHome;
  });

  afterEach(() => {
    if (prevMeshHome === undefined) {
      delete process.env.AGENT_MESH_HOME;
    } else {
      process.env.AGENT_MESH_HOME = prevMeshHome;
    }
    if (tempHome) rmSync(tempHome, { recursive: true, force: true });
  });

  it("detects rate-limit error messages", () => {
    expect(isRateLimitError("HTTP 429 Too Many Requests")).toBe(true);
    expect(isRateLimitError("Error: quota_exceeded for project")).toBe(true);
    expect(isRateLimitError("RESOURCE_EXHAUSTED: try later")).toBe(true);
    expect(isRateLimitError("SyntaxError: unexpected token")).toBe(false);
  });

  it("applies exponential cooldown progression and resets on success", () => {
    const quotaFile = join(tempHome, "state", "quota.json");
    const target: RunnerTarget = { runner: "opencode", model: "opencode/beam-free" };
    const t0 = 1_700_000_000_000;

    const e1 = recordRateLimit(target, "429", quotaFile, t0);
    expect(e1.failures).toBe(1);
    expect(e1.cooldownUntil).toBe(t0 + 5 * 60_000);
    expect(isCoolingDown(e1, t0 + 1000)).toBe(true);

    const e2 = recordRateLimit(target, "429 again", quotaFile, t0 + 10_000);
    expect(e2.failures).toBe(2);
    expect(e2.cooldownUntil).toBe(t0 + 10_000 + 15 * 60_000);

    const e3 = recordRateLimit(target, "429 #3", quotaFile, t0 + 20_000);
    expect(e3.failures).toBe(3);
    expect(e3.cooldownUntil).toBe(t0 + 20_000 + 30 * 60_000);

    const e4 = recordRateLimit(target, "429 #4", quotaFile, t0 + 30_000);
    expect(e4.failures).toBe(4);
    expect(e4.cooldownUntil).toBe(t0 + 30_000 + 60 * 60_000);

    recordSuccess(target, quotaFile, t0 + 40_000);
    const state = loadQuotaState(quotaFile);
    expect(state[targetKey(target)]?.failures).toBe(0);
    expect(isCoolingDown(state[targetKey(target)], t0 + 40_000)).toBe(false);
  });

  it("orders healthy targets before cooling-down targets", () => {
    const quotaFile = join(tempHome, "state", "quota.json");
    const a: RunnerTarget = { runner: "opencode", model: "m1" };
    const b: RunnerTarget = { runner: "opencode", model: "m2" };
    const c: RunnerTarget = { runner: "opencode", model: "m3" };
    const now = 1_700_000_000_000;

    recordRateLimit(a, "429", quotaFile, now);
    const state = loadQuotaState(quotaFile);
    const ordered = orderTargetsByHealth([a, b, c], state, now + 1000);

    expect(ordered.ready.map((t) => t.model)).toEqual(["m2", "m3"]);
    expect(ordered.coolingDown.map((x) => x.target.model)).toEqual(["m1"]);
  });

  it("falls back to next target on 429 and writes ledger", async () => {
    const { config } = loadProfiles();
    const quotaFile = join(tempHome, "state", "quota.json");
    const ledgerFile = join(tempHome, "logs", "ledger.jsonl");

    let calls = 0;
    const execRes = await executeWithFallback({
      op: "research",
      role: "research",
      prompt: "Find foo",
      cwd: tempHome,
      config,
      quotaPath: quotaFile,
      ledgerFilePath: ledgerFile,
      runTargetFn: async (req) => {
        calls += 1;
        if (calls === 1) {
          return {
            ok: false,
            runner: req.target.runner,
            model: req.target.model,
            output: "",
            durationMs: 120,
            exitCode: 1,
            rateLimited: true,
            error: "HTTP 429 rate limit exceeded",
          };
        }
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          variant: req.target.variant,
          output: "Found at src/foo.ts:10",
          durationMs: 250,
          exitCode: 0,
          rateLimited: false,
          usage: { inputTokens: 100, outputTokens: 25 },
        };
      },
    });

    expect(execRes.result.ok).toBe(true);
    expect(execRes.fallbackUsed).toBe(true);
    expect(execRes.attempts).toHaveLength(2);
    expect(execRes.result.model).toBe(config.roles.research?.chain[1]?.model);

    const quota = loadQuotaState(quotaFile);
    const firstKey = targetKey(config.roles.research!.chain[0]!);
    expect(isCoolingDown(quota[firstKey])).toBe(true);

    const ledgerLines = readFileSync(ledgerFile, "utf8").trim().split("\n");
    expect(ledgerLines).toHaveLength(2);
    expect(JSON.parse(ledgerLines[0]!).rateLimited).toBe(true);
    expect(JSON.parse(ledgerLines[1]!).ok).toBe(true);
    expect(JSON.parse(ledgerLines[1]!).fallbackUsed).toBe(true);
  });
});
