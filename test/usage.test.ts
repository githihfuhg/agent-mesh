import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeRowTotalTokens, normalizeRunUsage, summarizeLedger } from "../src/ledger.ts";
import { formatTokens, formatTokensTooltip } from "../src/mcp/app/subagents-view.ts";
import { parseAgyJsonOutput } from "../src/runners/antigravity.ts";
import { parseClaudeJson } from "../src/runners/claude.ts";
import { parseCodexJsonOutput } from "../src/runners/codex.ts";
import {
  collectOpenCodeGoQuota,
  parseAgyUsageJson,
  parseCodexRateLimitsLine,
  parseOpenCodeGoUsageJson,
  parseOpenCodeStatsJson,
  readCodexQuotaSnapshot,
  readOpenCodeGoApiKeys,
} from "../src/usage.ts";

describe("harness quotas and per-task token telemetry", () => {
  it("parses agy usage --json into weekly and 5h quota buckets", () => {
    const raw = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.28548,
                  reset_time: "2026-12-14T09:27:50Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.974,
                  reset_time: "2026-12-10T22:12:53Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const parsed = parseAgyUsageJson(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.buckets).toHaveLength(3);
    expect(parsed.buckets[0]).toEqual({
      id: "gemini-weekly",
      group: "Gemini Models",
      label: "Weekly limit",
      window: "weekly",
      remainingPct: 28.5,
      usedPct: 71.5,
      resetAt: "2026-12-14T09:27:50.000Z",
    });
    expect(parsed.buckets[2]?.resetAt).toBeUndefined();
  });

  it("parses Codex session rate_limits and codex exec --json token usage", () => {
    const rlLine = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          plan_type: "pro",
          primary: { used_percent: 7.0, window_minutes: 10080, resets_at: 1797492432 },
          credits: { has_credits: true, balance: "61985.61" },
        },
      },
    });
    const rl = parseCodexRateLimitsLine(rlLine);
    expect(rl).not.toBeNull();
    expect(rl!.plan).toBe("pro");
    expect(rl!.buckets[0]?.remainingPct).toBe(93);
    expect(rl!.buckets[0]?.window).toBe("weekly");

    const codexOut = [
      JSON.stringify({ type: "thread.started", thread_id: "t1" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "PONG" } }),
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 28916,
          cached_input_tokens: 14976,
          output_tokens: 6,
          reasoning_output_tokens: 12,
        },
      }),
    ].join("\n");
    const parsedExec = parseCodexJsonOutput(codexOut);
    expect(parsedExec.text).toBe("PONG");
    expect(parsedExec.usage).toEqual({
      inputTokens: 28916,
      outputTokens: 6,
      cacheReadTokens: 14976,
      reasoningTokens: 12,
      totalTokens: 28922,
    });
  });

  it("parses opencode stats --json and aggregates ledger tokens by role, runner, and task", () => {
    const ocStats = parseOpenCodeStatsJson(
      JSON.stringify({
        sessions: 9,
        prompts: 15,
        cost: 0,
        tokens: { input: 371153, output: 17267, reasoning: 20895, cache: { read: 2291072, write: 0 } },
      }),
    );
    expect(ocStats.ok).toBe(true);
    expect(ocStats.usageWindow?.totalTokens).toBe(2_700_387);

    const summary = summarizeLedger([
      {
        ts: "2026-12-10T16:00:00.000Z",
        op: "research",
        role: "research",
        runner: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
        task: "Find applyPreset callers",
        fallbackUsed: false,
        durationMs: 12000,
        ok: true,
        rateLimited: false,
        cwd: "/tmp/repo",
        usage: { inputTokens: 13139, outputTokens: 586, totalTokens: 13725, costUsd: 0 },
      },
      {
        ts: "2026-12-10T16:05:00.000Z",
        op: "delegate",
        role: "checker",
        runner: "codex",
        model: "gpt-6.2-sol",
        task: "Audit auth token refresh",
        fallbackUsed: false,
        durationMs: 8000,
        ok: true,
        rateLimited: false,
        cwd: "/tmp/repo",
        usage: { inputTokens: 20000, outputTokens: 500, totalTokens: 20500 },
      },
    ]);

    expect(summary.totalInputTokens).toBe(33139);
    expect(summary.totalOutputTokens).toBe(1086);
    expect(summary.totalTokens).toBe(34225);
    expect(summary.byRole.research?.totalTokens).toBe(13725);
    expect(summary.byRunner.codex?.totalTokens).toBe(20500);
    expect(summary.recent[0]?.task).toBe("Audit auth token refresh");
  });

  it("parses OpenCode Go usage JSON into 5h, weekly, and monthly quota buckets", () => {
    const raw = JSON.stringify({
      usage: {
        rolling: { status: "ok", percent: 2, resetsAt: "2026-12-10T19:44:36.000Z" },
        weekly: { status: "ok", percent: 20, resetsAt: "2026-12-14T00:00:00.000Z" },
        monthly: { status: "ok", percent: 34, resetsAt: "2026-12-26T01:00:38.000Z" },
      },
    });

    const parsed = parseOpenCodeGoUsageJson(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.plan).toBe("go");
    expect(parsed.buckets).toEqual([
      {
        id: "opencode-go-rolling",
        group: "OpenCode",
        label: "5h limit",
        window: "5h",
        remainingPct: 98,
        usedPct: 2,
        resetAt: "2026-12-10T19:44:36.000Z",
      },
      {
        id: "opencode-go-weekly",
        group: "OpenCode",
        label: "Weekly limit",
        window: "weekly",
        remainingPct: 80,
        usedPct: 20,
        resetAt: "2026-12-14T00:00:00.000Z",
      },
      {
        id: "opencode-go-monthly",
        group: "OpenCode",
        label: "Monthly limit",
        window: "monthly",
        remainingPct: 66,
        usedPct: 34,
        resetAt: "2026-12-26T01:00:38.000Z",
      },
    ]);

    // Also supports flat top-level payload shape
    const flat = parseOpenCodeGoUsageJson(
      JSON.stringify({
        rolling: { status: "rate-limited", percent: 100, resetsAt: "2026-12-10T22:00:00Z" },
      }),
    );
    expect(flat.ok).toBe(true);
    expect(flat.buckets).toHaveLength(1);
    expect(flat.buckets[0]?.remainingPct).toBe(0);
    expect(flat.buckets[0]?.usedPct).toBe(100);
  });

  it("reads OpenCode Go credentials prioritizing active opencode.db entry over stale keys and auth.json", async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "agent-mesh-oc-quota-"));
    try {
      const dataDir = join(fakeHome, ".local", "share", "opencode");
      mkdirSync(dataDir, { recursive: true });

      const db = new Database(join(dataDir, "opencode.db"));
      db.exec(`
        CREATE TABLE credential (
          id text PRIMARY KEY,
          integration_id text,
          label text NOT NULL,
          value text NOT NULL,
          active integer,
          time_created integer NOT NULL,
          time_updated integer NOT NULL
        );
      `);
      db.query(
        "INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("c1", "opencode-go", "Old key", JSON.stringify({ type: "api", key: "stale-key" }), 0, 1, 100);
      db.query(
        "INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("c2", "opencode-go", "OpenCode Go", JSON.stringify({ type: "api", key: "active-key" }), 1, 2, 200);
      db.close();

      writeFileSync(
        join(dataDir, "auth.json"),
        JSON.stringify({ "opencode-go": { type: "api", key: "auth-json-key" } }),
        "utf8",
      );

      const keys = readOpenCodeGoApiKeys(fakeHome, {});
      expect(keys).toEqual(["active-key", "auth-json-key", "stale-key"]);

      // Simulate first key unauthorized -> falls back to next key and succeeds
      const seenAuthHeaders: string[] = [];
      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const authHeader = String((init?.headers as Record<string, string>)?.Authorization ?? "");
        seenAuthHeaders.push(authHeader);
        if (authHeader === "Bearer active-key") {
          return new Response(JSON.stringify({ type: "error" }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            usage: {
              rolling: { status: "ok", percent: 15, resetsAt: "2026-12-10T20:00:00.000Z" },
              weekly: { status: "ok", percent: 40, resetsAt: "2026-12-14T00:00:00.000Z" },
            },
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const res = await collectOpenCodeGoQuota({
        homeDir: fakeHome,
        timeoutMs: 5_000,
        env: {},
        fetchImpl: mockFetch,
      });

      expect(res.ok).toBe(true);
      expect(res.plan).toBe("go");
      expect(res.buckets).toHaveLength(2);
      expect(res.buckets[0]?.remainingPct).toBe(85);
      expect(seenAuthHeaders).toEqual(["Bearer active-key", "Bearer auth-json-key"]);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("parses Claude cache_read/cache_creation and prefers modelUsage across subagents", () => {
    const raw = JSON.stringify({
      result: "Done",
      is_error: false,
      total_cost_usd: 0.042,
      usage: {
        input_tokens: 150,
        cache_read_input_tokens: 45_000,
        cache_creation_input_tokens: 5_000,
        output_tokens: 800,
      },
    });
    const parsed = parseClaudeJson(raw);
    expect(parsed.text).toBe("Done");
    expect(parsed.usage).toEqual({
      inputTokens: 50_150,
      outputTokens: 800,
      cacheReadTokens: 45_000,
      cacheWriteTokens: 5_000,
      totalTokens: 50_950,
      costUsd: 0.042,
    });

    const multiAgent = JSON.stringify({
      result: "All done",
      is_error: false,
      total_cost_usd: 0.12,
      usage: { input_tokens: 100, output_tokens: 200 },
      modelUsage: {
        "claude-opus": {
          inputTokens: 100,
          outputTokens: 200,
          cacheReadInputTokens: 20_000,
          cacheCreationInputTokens: 3_000,
        },
        "claude-haiku": {
          inputTokens: 500,
          outputTokens: 300,
          cacheReadInputTokens: 10_000,
          cacheCreationInputTokens: 1_000,
        },
      },
    });
    const parsedMulti = parseClaudeJson(multiAgent);
    expect(parsedMulti.usage).toEqual({
      inputTokens: 34_600,
      outputTokens: 500,
      cacheReadTokens: 30_000,
      cacheWriteTokens: 4_000,
      totalTokens: 35_100,
      costUsd: 0.12,
    });
  });

  it("extracts Claude duration_api_ms into usage.generationMs when outputTokens > 0", () => {
    const withApiMs = parseClaudeJson(
      JSON.stringify({
        result: "Done",
        is_error: false,
        duration_ms: 18_500,
        duration_api_ms: 6_420.6,
        total_cost_usd: 0.02,
        usage: {
          input_tokens: 1_000,
          output_tokens: 320,
        },
      }),
    );
    expect(withApiMs.usage).toEqual({
      inputTokens: 1_000,
      outputTokens: 320,
      totalTokens: 1_320,
      costUsd: 0.02,
      generationMs: 6_421,
    });

    const zeroOutput = parseClaudeJson(
      JSON.stringify({
        result: "",
        is_error: false,
        duration_api_ms: 2_000,
        usage: { input_tokens: 500, output_tokens: 0 },
      }),
    );
    expect(zeroOutput.usage?.generationMs).toBeUndefined();

    const nonPositiveApiMs = parseClaudeJson(
      JSON.stringify({
        result: "Ok",
        is_error: false,
        duration_api_ms: 0,
        usage: { input_tokens: 500, output_tokens: 40 },
      }),
    );
    expect(nonPositiveApiMs.usage?.generationMs).toBeUndefined();
  });

  it("does not double-count Antigravity thinking/cache tokens when total_tokens is absent and parses nested NDJSON usage", () => {
    const noTotal = JSON.stringify({
      result: "OK",
      usage: {
        input_tokens: 16_485,
        output_tokens: 454,
        thinking_tokens: 383,
        cache_read_tokens: 12_000,
      },
    });
    const parsedNoTotal = parseAgyJsonOutput(noTotal);
    expect(parsedNoTotal.usage).toEqual({
      inputTokens: 16_485,
      outputTokens: 454,
      reasoningTokens: 383,
      cacheReadTokens: 12_000,
      totalTokens: 16_939,
    });

    const ndjson = [
      JSON.stringify({ type: "delta", text: "Hello " }),
      JSON.stringify({
        type: "result",
        result: {
          text: "world",
          usage: { input_tokens: 1000, output_tokens: 100, thinking_tokens: 40, total_tokens: 1100 },
        },
      }),
      // Trailing cost-only event must not erase the token breakdown.
      JSON.stringify({ type: "summary", total_cost_usd: 0.01 }),
    ].join("\n");
    const parsedNdjson = parseAgyJsonOutput(ndjson);
    expect(parsedNdjson.text).toBe("Hello world");
    expect(parsedNdjson.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 100,
      reasoningTokens: 40,
      totalTokens: 1100,
      costUsd: 0.01,
    });
  });

  it("captures Codex cache_write_input_tokens alongside cached_input_tokens", () => {
    const codexOut = JSON.stringify({
      type: "turn.completed",
      usage: {
        input_tokens: 50_000,
        cached_input_tokens: 40_000,
        cache_write_input_tokens: 5_000,
        output_tokens: 600,
        reasoning_output_tokens: 200,
      },
    });
    const parsed = parseCodexJsonOutput(codexOut);
    expect(parsed.usage).toEqual({
      inputTokens: 50_000,
      outputTokens: 600,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 5_000,
      reasoningTokens: 200,
      totalTokens: 50_600,
    });
  });

  it("includes cache.write in parseOpenCodeStatsJson", () => {
    const ocStats = parseOpenCodeStatsJson(
      JSON.stringify({
        sessions: 2,
        prompts: 4,
        cost: 0.1,
        tokens: { input: 1000, output: 200, reasoning: 50, cache: { read: 5000, write: 750 } },
      }),
    );
    expect(ocStats.ok).toBe(true);
    expect(ocStats.usageWindow?.cacheWriteTokens).toBe(750);
    expect(ocStats.usageWindow?.totalTokens).toBe(7000);
  });

  it("normalizes legacy exclusive OpenCode rows and avoids fallback double-counting in ledger & MCP app", () => {
    // Legacy OpenCode row persisted before inclusive normalization:
    // inputTokens=72275 (uncached), cacheRead=831232, output=4381, reasoning=1815, total=909703
    const legacyOc = normalizeRunUsage({
      inputTokens: 72_275,
      outputTokens: 4_381,
      reasoningTokens: 1_815,
      cacheReadTokens: 831_232,
      totalTokens: 909_703,
    });
    expect(legacyOc).toEqual({
      inputTokens: 903_507,
      uncachedInputTokens: 72_275,
      outputTokens: 6_196,
      reasoningTokens: 1_815,
      cacheReadTokens: 831_232,
      cacheWriteTokens: 0,
      totalTokens: 909_703,
    });

    // Canonical Codex usage without totalTokens must NOT re-add cacheReadTokens or reasoningTokens.
    const codexNoTotal = {
      inputTokens: 28_916,
      outputTokens: 6,
      cacheReadTokens: 14_976,
      reasoningTokens: 12,
    };
    expect(
      computeRowTotalTokens({
        ts: "2026-12-11T00:00:00.000Z",
        op: "delegate",
        role: "checker",
        runner: "codex",
        fallbackUsed: false,
        durationMs: 1000,
        ok: true,
        rateLimited: false,
        cwd: "/tmp",
        usage: codexNoTotal,
      }),
    ).toBe(28_922);
    expect(formatTokens(codexNoTotal, "codex")).toBe("28.9k tok");
    expect(formatTokensTooltip(codexNoTotal, "codex")).toBe(
      "13,940 new + 14,976 cached in / 6 out · 12 reasoning",
    );

    // Non-opencode runners must NOT trigger legacy OpenCode exclusive re-expansion,
    // and NaN/Infinity/negative counters must be sanitized cleanly.
    const agyRow = normalizeRunUsage(
      {
        inputTokens: 100,
        outputTokens: 20,
        reasoningTokens: 5,
        cacheReadTokens: 10,
        totalTokens: 135,
      },
      "antigravity",
    );
    expect(agyRow.inputTokens).toBe(100);
    expect(agyRow.outputTokens).toBe(20);

    const poisoned = normalizeRunUsage(
      {
        inputTokens: Number.NaN,
        outputTokens: 50,
        cacheReadTokens: Number.POSITIVE_INFINITY,
        totalTokens: 999,
      },
      "codex",
    );
    expect(poisoned).toEqual({
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 50,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 50,
    });

    const summary = summarizeLedger([
      {
        ts: "2026-12-11T00:00:00.000Z",
        op: "research",
        role: "research",
        runner: "opencode",
        fallbackUsed: false,
        durationMs: 5000,
        ok: true,
        rateLimited: false,
        cwd: "/tmp",
        usage: {
          inputTokens: 72_275,
          outputTokens: 4_381,
          reasoningTokens: 1_815,
          cacheReadTokens: 831_232,
          totalTokens: 909_703,
        },
      },
      {
        ts: "2026-12-11T00:05:00.000Z",
        op: "delegate",
        role: "checker",
        runner: "codex",
        fallbackUsed: false,
        durationMs: 8000,
        ok: true,
        rateLimited: false,
        cwd: "/tmp",
        usage: {
          inputTokens: 1_829_122,
          outputTokens: 7_439,
          cacheReadTokens: 1_672_448,
          reasoningTokens: 1_776,
          totalTokens: 1_836_561,
        },
      },
    ]);
    expect(summary.totalInputTokens).toBe(903_507 + 1_829_122);
    expect(summary.totalOutputTokens).toBe(6_196 + 7_439);
    expect(summary.totalTokens).toBe(summary.totalInputTokens + summary.totalOutputTokens);
    expect(summary.byRunner.opencode?.inputTokens).toBe(903_507);
    expect(summary.byRunner.opencode?.cacheReadTokens).toBe(831_232);
    expect(summary.byRole.checker?.cacheReadTokens).toBe(1_672_448);
  });

  it("ignores expired mtime-bumped Codex rollouts and picks the newest fresh rate_limits event", () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "agent-mesh-codex-quota-"));
    try {
      const binDir = join(tmpHome, ".local", "bin");
      mkdirSync(binDir, { recursive: true });
      const fakeCodex = join(binDir, "codex");
      writeFileSync(fakeCodex, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(fakeCodex, 0o755);

      const nowMs = Date.parse("2026-12-12T14:30:00.000Z");
      const novDir = join(tmpHome, ".codex", "sessions", "2026", "11", "10");
      const decDir = join(tmpHome, ".codex", "sessions", "2026", "12", "12");
      mkdirSync(novDir, { recursive: true });
      mkdirSync(decDir, { recursive: true });

      const novFile = join(novDir, "rollout-2026-11-10T18-51-46-old.jsonl");
      writeFileSync(
        novFile,
        JSON.stringify({
          timestamp: "2026-11-10T18:55:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              plan_type: "pro",
              primary: {
                used_percent: 29.0,
                window_minutes: 10080,
                resets_at: Math.floor(Date.parse("2026-11-17T17:56:00.000Z") / 1000),
              },
            },
          },
        }) + "\n",
        "utf8",
      );

      const decMorningFile = join(decDir, "rollout-2026-12-12T08-00-00-morning.jsonl");
      writeFileSync(
        decMorningFile,
        JSON.stringify({
          timestamp: "2026-12-12T08:15:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              plan_type: "pro",
              primary: {
                used_percent: 20.0,
                window_minutes: 300,
                resets_at: Math.floor(Date.parse("2026-12-12T13:00:00.000Z") / 1000),
              },
              secondary: {
                used_percent: 12.0,
                window_minutes: 10080,
                resets_at: Math.floor(Date.parse("2026-12-19T04:55:31.000Z") / 1000),
              },
            },
          },
        }) + "\n",
        "utf8",
      );

      const decLatestFile = join(decDir, "rollout-2026-12-12T14-20-00-latest.jsonl");
      writeFileSync(
        decLatestFile,
        JSON.stringify({
          timestamp: "2026-12-12T14:25:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              plan_type: "pro",
              primary: {
                used_percent: 4.0,
                window_minutes: 10080,
                resets_at: Math.floor(Date.parse("2026-12-19T04:55:31.000Z") / 1000),
              },
              credits: { has_credits: true, balance: "61986" },
            },
          },
        }) + "\n",
        "utf8",
      );

      // Create 8 newer empty/no-rate-limits sessions so a small mtime-only limit (6) would miss decLatestFile.
      for (let i = 0; i < 8; i++) {
        const emptyFile = join(decDir, `rollout-2026-12-12T14-26-0${i}-empty.jsonl`);
        writeFileSync(
          emptyFile,
          JSON.stringify({ timestamp: "2026-12-12T14:26:00.000Z", type: "session_meta" }) + "\n",
          "utf8",
        );
        const ts = new Date(nowMs - (10 - i) * 1000);
        utimesSync(emptyFile, ts, ts);
      }

      // Bump mtime of both the expired Nov 10 file and the older Dec 12 morning file ABOVE decLatestFile.
      const tLatest = new Date(nowMs - 60_000);
      const tMorningBumped = new Date(nowMs - 2_000);
      const tNovBumped = new Date(nowMs - 1_000);
      utimesSync(decLatestFile, tLatest, tLatest);
      utimesSync(decMorningFile, tMorningBumped, tMorningBumped);
      utimesSync(novFile, tNovBumped, tNovBumped);

      const snapshot = readCodexQuotaSnapshot(tmpHome, nowMs);
      expect(snapshot.status).toBe("ok");
      expect(snapshot.plan).toBe("pro");
      expect(snapshot.buckets).toHaveLength(1);
      expect(snapshot.buckets[0]?.remainingPct).toBe(96);
      expect(snapshot.buckets[0]?.window).toBe("weekly");
      expect(snapshot.buckets[0]?.resetAt).toBe("2026-12-19T04:55:31.000Z");

      // Removing the latest file leaves decMorningFile, which has an expired 5h bucket and a fresh weekly bucket.
      rmSync(decLatestFile);
      const fallbackSnapshot = readCodexQuotaSnapshot(tmpHome, nowMs);
      expect(fallbackSnapshot.status).toBe("ok");
      expect(fallbackSnapshot.buckets).toHaveLength(1);
      expect(fallbackSnapshot.buckets[0]?.window).toBe("weekly");
      expect(fallbackSnapshot.buckets[0]?.remainingPct).toBe(88);

      // Removing decMorningFile leaves only expired Nov 10 telemetry -> must report unavailable, not 71%.
      rmSync(decMorningFile);
      const expiredOnlySnapshot = readCodexQuotaSnapshot(tmpHome, nowMs);
      expect(expiredOnlySnapshot.status).toBe("unavailable");
      expect(expiredOnlySnapshot.buckets).toEqual([]);

      // Large (>256 KiB) rollout whose final event only has an expired 5h bucket still recovers
      // an earlier fresh weekly bucket from the tail without returning unavailable.
      const largeFile = join(decDir, "rollout-2026-12-12T14-27-00-large.jsonl");
      const paddingLine = JSON.stringify({ type: "log", text: "x".repeat(4096) }) + "\n";
      const freshWeeklyLine =
        JSON.stringify({
          timestamp: "2026-12-12T14:24:00.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              plan_type: "pro",
              primary: {
                used_percent: 6.0,
                window_minutes: 10080,
                resets_at: Math.floor(Date.parse("2026-12-19T04:55:31.000Z") / 1000),
              },
            },
          },
        }) + "\n";
      const expiredTailLine =
        JSON.stringify({
          timestamp: "2026-12-12T14:26:30.000Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              plan_type: "pro",
              primary: {
                used_percent: 50.0,
                window_minutes: 300,
                resets_at: Math.floor(Date.parse("2026-12-12T14:00:00.000Z") / 1000),
              },
            },
          },
        }) + "\n";
      writeFileSync(largeFile, paddingLine.repeat(80) + freshWeeklyLine + expiredTailLine, "utf8");

      const largeSnapshot = readCodexQuotaSnapshot(tmpHome, nowMs);
      expect(largeSnapshot.status).toBe("ok");
      expect(largeSnapshot.buckets).toHaveLength(1);
      expect(largeSnapshot.buckets[0]?.window).toBe("weekly");
      expect(largeSnapshot.buckets[0]?.remainingPct).toBe(94);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
