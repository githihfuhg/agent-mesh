import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeLedger } from "../src/ledger.ts";
import { parseCodexJsonOutput } from "../src/runners/codex.ts";
import {
  collectOpenCodeGoQuota,
  parseAgyUsageJson,
  parseCodexRateLimitsLine,
  parseOpenCodeGoUsageJson,
  parseOpenCodeStatsJson,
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
});
