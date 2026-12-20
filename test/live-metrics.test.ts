import { describe, expect, it } from "bun:test";
import { LiveRunMetricsTracker } from "../src/live-metrics.ts";
import { computeOutputSpeed } from "../src/speed.ts";

describe("LiveRunMetricsTracker", () => {
  it("tracks codex multi-turn usage and generationMs with merged overlapping tool intervals", () => {
    const tracker = new LiveRunMetricsTracker("codex");

    // Turn 1: 1000ms total, three overlapping tools union to [1100..1600] = 500ms -> 500ms gen.
    expect(tracker.ingestLine(JSON.stringify({ type: "turn.started" }), 1000)).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({
          type: "item.started",
          item: { type: "command_execution", id: "c1", command: "bun test" },
        }),
        1100,
      ),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({ type: "item.started", item: { type: "mcp_tool_call", id: "m1" } }),
        1200,
      ),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({ type: "item.started", item: { type: "file_change", id: "f1" } }),
        1300,
      ),
    ).toBeNull();
    // Non-tool items must never be subtracted.
    expect(
      tracker.ingestLine(
        JSON.stringify({
          type: "item.started",
          item: { type: "agent_message", id: "a1", text: "thinking" },
        }),
        1350,
      ),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({
          type: "item.completed",
          item: { type: "agent_message", id: "a1", text: "thinking" },
        }),
        1450,
      ),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({ type: "item.completed", item: { type: "command_execution", id: "c1" } }),
        1400,
      ),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", id: "m1" } }),
        1500,
      ),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({ type: "item.completed", item: { type: "file_change", id: "f1" } }),
        1600,
      ),
    ).toBeNull();

    const turn1 = tracker.ingestLine(
      JSON.stringify({
        type: "turn.completed",
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cached_input_tokens: 20,
          cache_write_input_tokens: 10,
          reasoning_output_tokens: 5,
        },
      }),
      2000,
    );
    expect(turn1).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
      totalTokens: 150,
      generationMs: 500,
    });
    expect(tracker.getGenerationMs()).toBe(500);
    expect(turn1).not.toBeNull();
    expect(tracker.getUsage()).toEqual(turn1!);

    // Turn 2: 1500ms total, disjoint web_search tool [3100..4000] = 900ms -> 600ms gen.
    expect(tracker.ingestLine(JSON.stringify({ type: "turn.started" }), 3000)).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({ type: "item.started", item: { type: "web_search", id: "w1" } }),
        3100,
      ),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({ type: "item.completed", item: { type: "web_search", id: "w1" } }),
        4000,
      ),
    ).toBeNull();
    const turn2 = tracker.ingestLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 25 } }),
      4500,
    );
    expect(turn2).toEqual({
      inputTokens: 150,
      outputTokens: 75,
      cacheReadTokens: 20,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
      totalTokens: 225,
      generationMs: 1100,
    });

    // Turn 3: a still-open tool is closed at turn.completed and subtracted (100ms gen).
    expect(tracker.ingestLine(JSON.stringify({ type: "turn.started" }), 5000)).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({ type: "item.started", item: { type: "command_execution", id: "c9" } }),
        5100,
      ),
    ).toBeNull();
    const turn3 = tracker.ingestLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
      5800,
    );
    expect(turn3?.inputTokens).toBe(160);
    expect(turn3?.outputTokens).toBe(80);
    expect(turn3?.totalTokens).toBe(240);
    expect(turn3?.generationMs).toBe(1200);
    expect(tracker.getGenerationMs()).toBe(1200);
  });

  it("lazily starts a codex turn when turn.started was not seen and ignores non-JSON lines", () => {
    const tracker = new LiveRunMetricsTracker("codex");
    expect(tracker.ingestLine("")).toBeNull();
    expect(tracker.ingestLine("not json")).toBeNull();
    expect(tracker.ingestLine("{}")).toBeNull();

    // First event is item.started at 1000 -> lazy turnStartMs = 1000.
    tracker.ingestLine(
      JSON.stringify({ type: "item.started", item: { type: "command_execution", id: "c1" } }),
      1000,
    );
    tracker.ingestLine(
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", id: "c1" } }),
      1400,
    );
    const usage = tracker.ingestLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 30, output_tokens: 10 } }),
      2000,
    );
    // 1000ms total - 400ms tool = 600ms generation.
    expect(usage).toEqual({
      inputTokens: 30,
      outputTokens: 10,
      totalTokens: 40,
      generationMs: 600,
    });
  });

  it("tracks opencode steps using event timestamps and arrival-time fallback", () => {
    const tracker = new LiveRunMetricsTracker("opencode");
    const base = 1_766_200_000_000;

    expect(
      tracker.ingestLine(JSON.stringify({ type: "step_start", timestamp: base }), base + 5),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({
          type: "tool_use",
          part: {
            callID: "t1",
            tool: "read",
            state: { status: "completed", time: { start: base + 1000, end: base + 3000 } },
          },
        }),
        base + 3000,
      ),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({
          type: "tool_use",
          part: {
            callID: "t2",
            tool: "grep",
            state: { status: "completed", time: { start: base + 2000, end: base + 4000 } },
          },
        }),
        base + 4000,
      ),
    ).toBeNull();
    // Step 1: 6000ms - merged 3000ms = 3000ms gen.
    const step1 = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 6000,
        part: { tokens: { input: 200, output: 150 }, cost: 0.001 },
      }),
      base + 6000,
    );
    expect(step1).toEqual({
      inputTokens: 200,
      outputTokens: 150,
      totalTokens: 350,
      costUsd: 0.001,
      generationMs: 3000,
    });
    expect(tracker.getGenerationMs()).toBe(3000);

    // Step 2 with Unix-second timestamps: 5000ms - 1500ms tool = 3500ms gen.
    const secBase = 1_766_200_000;
    tracker.ingestLine(JSON.stringify({ type: "step_start", timestamp: secBase }), secBase * 1000);
    tracker.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: {
          tool: "read",
          state: { status: "completed", time: { start: secBase + 1, end: secBase + 2.5 } },
        },
      }),
      secBase * 1000 + 2500,
    );
    const step2 = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: secBase + 5,
        part: { tokens: { input: 100, output: 70 } },
      }),
      secBase * 1000 + 5000,
    );
    expect(step2).toEqual({
      inputTokens: 300,
      outputTokens: 220,
      totalTokens: 520,
      costUsd: 0.001,
      generationMs: 6500,
    });

    // Arrival-time fallback when events have no timestamps.
    const arrival = new LiveRunMetricsTracker("opencode");
    arrival.ingestLine(JSON.stringify({ type: "step_start" }), 10_000);
    arrival.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: { callID: "t1", tool: "bash", state: { status: "running" } },
      }),
      10_200,
    );
    arrival.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: { callID: "t1", tool: "bash", state: { status: "completed" } },
      }),
      10_600,
    );
    arrival.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: { callID: "t2", tool: "read", state: { status: "pending" } },
      }),
      11_000,
    );
    arrival.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: { callID: "t2", tool: "read", state: { status: "error" } },
      }),
      11_500,
    );
    const arrivalUsage = arrival.ingestLine(
      JSON.stringify({
        type: "step_finish",
        part: { tokens: { input: 100, output: 50 } },
      }),
      13_000,
    );
    // 3000ms total - (400ms + 500ms tools) = 2100ms gen.
    expect(arrivalUsage).toEqual({
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
      generationMs: 2100,
    });
  });

  it("clips overlapping opencode tool intervals to the step range before subtracting", () => {
    const tracker = new LiveRunMetricsTracker("opencode");
    const base = 1_766_200_000_000;

    tracker.ingestLine(
      JSON.stringify({ type: "step_start", timestamp: base + 1000 }),
      base + 1000,
    );
    tracker.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: {
          callID: "t1",
          tool: "read",
          state: {
            status: "completed",
            time: { start: base + 500, end: base + 1500 },
          },
        },
      }),
      base + 1500,
    );
    const usage = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 3000,
        part: { tokens: { output: 15 } },
      }),
      base + 3000,
    );
    expect(usage?.outputTokens).toBe(15);
    expect(usage?.generationMs).toBe(1500);
    expect(computeOutputSpeed(usage ?? undefined)?.tokensPerSec).toBe(10);
  });

  it("mixes event-timed and arrival-timed opencode steps into complete generationMs", () => {
    const tracker = new LiveRunMetricsTracker("opencode");
    const base = 1_766_200_000_000;

    tracker.ingestLine(JSON.stringify({ type: "step_start", timestamp: base }), base);
    const step1 = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 1000,
        part: { tokens: { input: 10, output: 10 } },
      }),
      base + 1000,
    );
    expect(step1?.generationMs).toBe(1000);

    tracker.ingestLine(JSON.stringify({ type: "step_start" }), 10_000);
    const step2 = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        part: { tokens: { input: 10, output: 90 } },
      }),
      19_000,
    );
    expect(step2?.outputTokens).toBe(100);
    expect(step2?.generationMs).toBe(10_000);
    expect(computeOutputSpeed(step2 ?? undefined)?.tokensPerSec).toBe(10);
  });

  it("never mixes event-timestamp and arrival-timestamp tool intervals across domains", () => {
    const tracker = new LiveRunMetricsTracker("opencode");
    const base = 1_766_200_000_000;

    // Event-timestamp tool on an event-timestamp step.
    tracker.ingestLine(JSON.stringify({ type: "step_start", timestamp: base }), 1000);
    tracker.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: {
          callID: "t1",
          tool: "read",
          state: {
            status: "completed",
            time: { start: base + 1000, end: base + 4000 },
          },
        },
      }),
      2000,
    );
    // Arrival-timestamp tool on the same step must not leak into the event domain.
    tracker.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: { callID: "t2", tool: "bash", state: { status: "running" } },
      }),
      2100,
    );
    tracker.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: { callID: "t2", tool: "bash", state: { status: "completed" } },
      }),
      2600,
    );
    const first = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 5000,
        part: { tokens: { output: 10 } },
      }),
      3000,
    );
    // 5000ms event step - 3000ms event tool = 2000ms; arrival tool 500ms ignored.
    expect(first?.generationMs).toBe(2000);

    // Arrival-timestamp step ignores the event-domain tool interval.
    tracker.ingestLine(JSON.stringify({ type: "step_start" }), 20_000);
    tracker.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: {
          callID: "t3",
          tool: "read",
          state: {
            status: "completed",
            time: { start: base + 1000, end: base + 9000 },
          },
        },
      }),
      20_100,
    );
    const second = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        part: { tokens: { output: 10 } },
      }),
      23_000,
    );
    // Arrival step 3000ms has no arrival-domain tools -> full 3000ms.
    expect(second?.generationMs).toBe(5000);
  });

  it("omits partial generationMs when an opencode output step has no timed step_start", () => {
    const tracker = new LiveRunMetricsTracker("opencode");
    const base = 1_766_200_000_000;

    tracker.ingestLine(JSON.stringify({ type: "step_start", timestamp: base }), base);
    const step1 = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 1000,
        part: { tokens: { input: 10, output: 10 } },
      }),
      base + 1000,
    );
    expect(step1).toEqual({
      inputTokens: 10,
      outputTokens: 10,
      totalTokens: 20,
      generationMs: 1000,
    });

    // Step 2 contributes 90 output tokens without a matching step_start.
    const step2 = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 2000,
        part: { tokens: { input: 0, output: 90 } },
      }),
      base + 2000,
    );
    expect(step2?.outputTokens).toBe(100);
    expect(step2?.generationMs).toBeUndefined();
    expect("generationMs" in (step2 ?? {})).toBe(false);
    expect(tracker.getUsage()?.outputTokens).toBe(100);
    expect(tracker.getUsage()?.generationMs).toBeUndefined();
    expect(tracker.getGenerationMs()).toBeUndefined();

    tracker.reset();
    expect(tracker.getGenerationMs()).toBeUndefined();
    tracker.ingestLine(JSON.stringify({ type: "step_start", timestamp: base + 5000 }), base + 5000);
    const fresh = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 6000,
        part: { tokens: { input: 5, output: 20 } },
      }),
      base + 6000,
    );
    expect(fresh).toEqual({
      inputTokens: 5,
      outputTokens: 20,
      totalTokens: 25,
      generationMs: 1000,
    });
    expect(tracker.getGenerationMs()).toBe(1000);
  });

  it("normalizes opencode cache/reasoning tokens identically to the runner parser", () => {
    const tracker = new LiveRunMetricsTracker("opencode");
    const base = 1_766_200_000_000;
    tracker.ingestLine(JSON.stringify({ type: "step_start", timestamp: base }), base);
    const usage = tracker.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 2000,
        part: {
          tokens: { input: 200, output: 80, reasoning: 20, cache: { read: 1000, write: 100 } },
        },
      }),
      base + 2000,
    );
    expect(usage).toEqual({
      inputTokens: 1300,
      outputTokens: 100,
      reasoningTokens: 20,
      cacheReadTokens: 1000,
      cacheWriteTokens: 100,
      totalTokens: 1400,
      generationMs: 2000,
    });
  });

  it("tracks antigravity agent_response steps, dedupes by step_index, and preserves generationMs on authoritative result", () => {
    const tracker = new LiveRunMetricsTracker("antigravity");

    // Tool steps and ACTIVE agent_response must be ignored.
    expect(
      tracker.ingestLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 1,
            state: "DONE",
            step_type: "tool",
            tool_name: "run_command",
            duration_seconds: 12.5,
            usage: { input_tokens: 999, output_tokens: 999, total_tokens: 1998 },
          },
        }),
        1000,
      ),
    ).toBeNull();
    expect(
      tracker.ingestLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 2,
            state: "ACTIVE",
            step_type: "agent_response",
            duration_seconds: 9.9,
          },
        }),
        1100,
      ),
    ).toBeNull();

    const step2 = tracker.ingestLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 1.5,
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            thinking_tokens: 5,
            cache_read_tokens: 10,
            total_tokens: 120,
          },
        },
      }),
      2000,
    );
    expect(step2).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 5,
      cacheReadTokens: 10,
      totalTokens: 120,
      generationMs: 1500,
    });

    // Duplicate DONE for step_index 2 replaces duration/usage instead of summing.
    const duplicate = tracker.ingestLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 2.25,
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            thinking_tokens: 5,
            cache_read_tokens: 10,
            total_tokens: 120,
          },
        },
      }),
      3000,
    );
    expect(duplicate).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      reasoningTokens: 5,
      cacheReadTokens: 10,
      totalTokens: 120,
      generationMs: 2250,
    });

    // Distinct step_index accumulates.
    const step4 = tracker.ingestLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 4,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 1.75,
          usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
        },
      }),
      4000,
    );
    expect(step4).toEqual({
      inputTokens: 150,
      outputTokens: 30,
      reasoningTokens: 5,
      cacheReadTokens: 10,
      totalTokens: 180,
      generationMs: 4000,
    });
    expect(tracker.getGenerationMs()).toBe(4000);

    // Authoritative result usage overrides token totals while preserving generationMs.
    const result = tracker.ingestLine(
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: "Done",
          usage: {
            input_tokens: 500,
            output_tokens: 200,
            thinking_tokens: 50,
            cache_read_tokens: 100,
            total_tokens: 700,
          },
        },
        total_cost_usd: 0.02,
      }),
      5000,
    );
    expect(result).toEqual({
      inputTokens: 500,
      outputTokens: 200,
      reasoningTokens: 50,
      cacheReadTokens: 100,
      totalTokens: 700,
      costUsd: 0.02,
      generationMs: 4000,
    });
    expect(result).not.toBeNull();
    expect(tracker.getUsage()).toEqual(result!);
  });

  it("merges cost-only antigravity result envelopes with accumulated step usage", () => {
    const tracker = new LiveRunMetricsTracker("antigravity");
    tracker.ingestLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 1.2,
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
        },
      }),
      1000,
    );
    const usage = tracker.ingestLine(
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "Done", usage: {} },
        total_cost_usd: 0.05,
      }),
      2000,
    );
    expect(usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      costUsd: 0.05,
      generationMs: 1200,
    });
  });

  it("reset clears accumulated usage, generationMs, open tools, and active step state", () => {
    const codex = new LiveRunMetricsTracker("codex");
    codex.ingestLine(JSON.stringify({ type: "turn.started" }), 1000);
    codex.ingestLine(
      JSON.stringify({ type: "item.started", item: { type: "command_execution", id: "left-open" } }),
      1300,
    );
    codex.ingestLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 40 } }),
      1500,
    );
    expect(codex.getUsage()?.inputTokens).toBe(100);
    expect(codex.getGenerationMs()).toBe(300);

    codex.reset();
    expect(codex.getUsage()).toBeUndefined();
    expect(codex.getGenerationMs()).toBeUndefined();

    // Attempt 2 starts fresh: old open tool must not leak into the new turn.
    codex.ingestLine(JSON.stringify({ type: "turn.started" }), 2000);
    const attempt2 = codex.ingestLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 30, output_tokens: 10 } }),
      3000,
    );
    expect(attempt2).toEqual({
      inputTokens: 30,
      outputTokens: 10,
      totalTokens: 40,
      generationMs: 1000,
    });

    // OpenCode reset clears an unfinished step timer/usage.
    const oc = new LiveRunMetricsTracker("opencode");
    const base = 1_766_200_000_000;
    oc.ingestLine(JSON.stringify({ type: "step_start", timestamp: base }), base);
    oc.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 1000,
        part: { tokens: { input: 10, output: 5 } },
      }),
      base + 1000,
    );
    expect(oc.getUsage()).toBeDefined();
    oc.ingestLine(JSON.stringify({ type: "step_start", timestamp: base + 2000 }), base + 2000);
    oc.reset();
    expect(oc.getUsage()).toBeUndefined();
    expect(oc.getGenerationMs()).toBeUndefined();
    oc.ingestLine(JSON.stringify({ type: "step_start", timestamp: base + 5000 }), base + 5000);
    const fresh = oc.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 6000,
        part: { tokens: { input: 20, output: 7 } },
      }),
      base + 6000,
    );
    expect(fresh).toEqual({
      inputTokens: 20,
      outputTokens: 7,
      totalTokens: 27,
      generationMs: 1000,
    });

    // Antigravity reset clears step dedupe maps and authoritative usage.
    const agy = new LiveRunMetricsTracker("antigravity");
    agy.ingestLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 2,
          usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
        },
      }),
      1000,
    );
    agy.reset();
    expect(agy.getUsage()).toBeUndefined();
    expect(agy.getGenerationMs()).toBeUndefined();
    const agyFresh = agy.ingestLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 1,
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        },
      }),
      2000,
    );
    expect(agyFresh).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      totalTokens: 7,
      generationMs: 1000,
    });
  });

  it("guards against zero, negative, and invalid timings without reporting negative generationMs", () => {
    const codex = new LiveRunMetricsTracker("codex");
    codex.ingestLine(JSON.stringify({ type: "turn.started" }), 1000);
    codex.ingestLine(
      JSON.stringify({ type: "item.started", item: { type: "command_execution", id: "c1" } }),
      1500,
    );
    // Completion arrives before start -> ignored, never negative tool time.
    codex.ingestLine(
      JSON.stringify({ type: "item.completed", item: { type: "command_execution", id: "c1" } }),
      1400,
    );
    // Turn completes before it started -> wall duration clamps to 0.
    const codexUsage = codex.ingestLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
      900,
    );
    expect(codexUsage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    expect(codexUsage?.generationMs).toBeUndefined();
    expect(codex.getGenerationMs()).toBeUndefined();

    // Output tokens 0 omits generationMs even when timing is positive.
    const codexZeroOut = new LiveRunMetricsTracker("codex");
    codexZeroOut.ingestLine(JSON.stringify({ type: "turn.started" }), 2000);
    const zeroOut = codexZeroOut.ingestLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 0 } }),
      3000,
    );
    expect(zeroOut).toEqual({ inputTokens: 10, outputTokens: 0, totalTokens: 10 });
    expect(zeroOut?.generationMs).toBeUndefined();
    expect(codexZeroOut.getGenerationMs()).toBe(1000);

    // OpenCode: tool duration exceeding step duration clamps generation to 0 and omits generationMs.
    const oc = new LiveRunMetricsTracker("opencode");
    const base = 1_766_200_000_000;
    oc.ingestLine(JSON.stringify({ type: "step_start", timestamp: base }), base);
    oc.ingestLine(
      JSON.stringify({
        type: "tool_use",
        part: {
          tool: "bash",
          state: { status: "completed", time: { start: base, end: base + 5000 } },
        },
      }),
      base + 5000,
    );
    const ocUsage = oc.ingestLine(
      JSON.stringify({
        type: "step_finish",
        timestamp: base + 2000,
        part: { tokens: { input: 100, output: 20 } },
      }),
      base + 2000,
    );
    expect(ocUsage).toEqual({ inputTokens: 100, outputTokens: 20, totalTokens: 120 });
    expect(ocUsage?.generationMs).toBeUndefined();
    expect(oc.getGenerationMs()).toBeUndefined();

    // OpenCode arrival fallback with clock moving backwards clamps to 0.
    const ocBackwards = new LiveRunMetricsTracker("opencode");
    ocBackwards.ingestLine(JSON.stringify({ type: "step_start" }), 5000);
    const backwardsUsage = ocBackwards.ingestLine(
      JSON.stringify({ type: "step_finish", part: { tokens: { input: 5, output: 5 } } }),
      4000,
    );
    expect(backwardsUsage).toEqual({ inputTokens: 5, outputTokens: 5, totalTokens: 10 });
    expect(backwardsUsage?.generationMs).toBeUndefined();
    expect(ocBackwards.getGenerationMs()).toBeUndefined();

    // Antigravity: negative duration is ignored; zero output tokens omits generationMs.
    const agy = new LiveRunMetricsTracker("antigravity");
    const neg = agy.ingestLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: -2,
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        },
      }),
      1000,
    );
    expect(neg).toEqual({ inputTokens: 10, outputTokens: 4, totalTokens: 14 });
    expect(neg?.generationMs).toBeUndefined();
    expect(agy.getGenerationMs()).toBeUndefined();

    const zeroAgyTracker = new LiveRunMetricsTracker("antigravity");
    const zeroAgy = zeroAgyTracker.ingestLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 2,
          usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 },
        },
      }),
      2000,
    );
    expect(zeroAgy).toEqual({ inputTokens: 10, outputTokens: 0, totalTokens: 10 });
    expect(zeroAgy?.generationMs).toBeUndefined();
    expect(zeroAgyTracker.getGenerationMs()).toBe(2000);
  });

  it("returns shallow copies from getUsage and uses the injected clock by default", () => {
    let clock = 0;
    const tracker = new LiveRunMetricsTracker("codex", () => clock);
    clock = 1000;
    tracker.ingestLine(JSON.stringify({ type: "turn.started" }));
    clock = 1600;
    tracker.ingestLine(
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 6 } }),
    );
    const usage = tracker.getUsage();
    expect(usage).toEqual({
      inputTokens: 12,
      outputTokens: 6,
      totalTokens: 18,
      generationMs: 600,
    });
    expect(usage).not.toBe(tracker.getUsage());
    usage!.inputTokens = 999;
    expect(tracker.getUsage()?.inputTokens).toBe(12);
  });
});
