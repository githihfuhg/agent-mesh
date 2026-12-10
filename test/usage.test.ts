import { describe, expect, it } from "bun:test";
import { summarizeLedger } from "../src/ledger.ts";
import { parseCodexJsonOutput } from "../src/runners/codex.ts";
import {
  parseAgyUsageJson,
  parseCodexRateLimitsLine,
  parseOpenCodeStatsJson,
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
});
