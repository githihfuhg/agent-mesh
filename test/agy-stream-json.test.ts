import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendLiveRunChunk,
  createLiveRun,
  findLiveRun,
  finishLiveRun,
  flushLiveRunStdoutBuffer,
  formatLiveChunk,
  readRunLog,
  resetLiveRunStdoutBuffer,
} from "../src/runs.ts";
import {
  buildAntigravityRunArgs,
  extractAgyUsage,
  parseAgyJsonOutput,
} from "../src/runners/antigravity.ts";
import { computeOutputSpeed, formatOutputSpeed } from "../src/speed.ts";
import { buildClaudeRunArgs, runClaude } from "../src/runners/claude.ts";
import {
  detectCliEarlyAbort,
  hasErrorValue,
  runSubprocess,
} from "../src/runners/shared.ts";

describe("antigravity stream-json parsing and live output", () => {
  test("buildAntigravityRunArgs uses stream-json output and prepends leaf-worker anti-recursion preamble", () => {
    const args = buildAntigravityRunArgs("/usr/bin/agy", {
      prompt: "Inspect repo",
      cwd: "/tmp/repo",
      target: { runner: "antigravity", model: "gemini-4-neon-medium" },
      readOnly: true,
    });
    const idx = args.indexOf("--output-format");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("stream-json");
    const prompt = args[args.indexOf("-p") + 1]!;
    expect(prompt).toContain("ALREADY a delegated agent-mesh leaf worker");
    expect(prompt).toContain("mesh_delegate");
    expect(prompt).toContain("mesh_research");
    expect(prompt).toContain("mesh_wait");
    expect(prompt).toContain("mesh_monitor");
    expect(prompt).toContain("Inspect repo");
    // Preamble is prepended ahead of the actual task.
    expect(prompt.indexOf("leaf worker")).toBeLessThan(prompt.indexOf("Inspect repo"));
  });

  test("parseAgyJsonOutput parses full stream-json NDJSON with authoritative result text/usage", () => {
    const lines = [
      JSON.stringify({
        event: "init",
        conversation_id: "conv-1",
        init: { model: "gemini-4-neon-medium", cwd: "/tmp/repo", tools: ["read_file", "grep"] },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 2,
          state: "ACTIVE",
          step_type: "tool",
          tool_name: "read_file",
          tool_info: { name: "read_file", parameters: { Path: "src/runners/index.ts" } },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 2,
          state: "DONE",
          step_type: "tool",
          tool_name: "read_file",
          duration_seconds: 0.36,
          tool_info: { name: "read_file", parameters: { Path: "src/runners/index.ts" }, output: "..." },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 3,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "Checking ",
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          conversation_id: "conv-1",
          step_index: 3,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "files.",
          duration_seconds: 2.88,
          usage: {
            input_tokens: 2620,
            output_tokens: 318,
            thinking_tokens: 308,
            cache_read_tokens: 15116,
            total_tokens: 2938,
          },
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-1",
          status: "SUCCESS",
          response: "Checking files.\n",
          duration_seconds: 8.2,
          num_turns: 1,
          usage: {
            input_tokens: 19793,
            output_tokens: 465,
            thinking_tokens: 419,
            cache_read_tokens: 15116,
            total_tokens: 20258,
          },
        },
      }),
    ].join("\n");

    const parsed = parseAgyJsonOutput(lines);
    expect(parsed.isError).toBe(false);
    expect(parsed.sawJson).toBe(true);
    expect(parsed.errorText).toBeUndefined();
    // Authoritative result.response wins; streamed text_delta is NOT appended a second time.
    expect(parsed.text).toBe("Checking files.");
    expect(parsed.usage).toEqual({
      inputTokens: 19793,
      outputTokens: 465,
      reasoningTokens: 419,
      cacheReadTokens: 15116,
      totalTokens: 20258,
      generationMs: 2880,
    });
  });

  test("parseAgyJsonOutput recovers partial text_delta and summed step usage when stream aborts before result", () => {
    const ndjson = [
      JSON.stringify({ event: "init", conversation_id: "conv-2", init: { tools: [] } }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "Partial ",
          duration_seconds: 1.2,
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            thinking_tokens: 5,
            cache_read_tokens: 10,
            total_tokens: 120,
          },
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "answer",
          duration_seconds: 0.8,
          usage: {
            input_tokens: 50,
            output_tokens: 10,
            thinking_tokens: 3,
            cache_read_tokens: 5,
            total_tokens: 60,
          },
        },
      }),
      JSON.stringify({ event: "summary", total_cost_usd: 0.0125 }),
    ].join("\n");

    const parsed = parseAgyJsonOutput(ndjson);
    expect(parsed.isError).toBe(false);
    expect(parsed.text).toBe("Partial answer");
    expect(parsed.usage).toEqual({
      inputTokens: 150,
      outputTokens: 30,
      reasoningTokens: 8,
      cacheReadTokens: 15,
      totalTokens: 180,
      costUsd: 0.0125,
      generationMs: 2000,
    });
  });

  test("parseAgyJsonOutput sums deduplicated agent_response durations and excludes tool steps", () => {
    const ndjson = [
      JSON.stringify({ event: "init", conversation_id: "conv-gen" }),
      // Tool step duration must NOT count toward generationMs
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "tool",
          tool_name: "run_command",
          duration_seconds: 12.5,
        },
      }),
      // ACTIVE agent_response must not count
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "agent_response",
          duration_seconds: 9.9,
        },
      }),
      // First DONE on step_index 2, later superseded by a second DONE on the same step_index
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 1.5,
        },
      }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 2.25,
        },
      }),
      // Second distinct agent_response step
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 4,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 1.75,
        },
      }),
      // Unindexed DONE agent_response accumulates normally
      JSON.stringify({
        event: "step_update",
        step_update: {
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 0.5,
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: "Complete",
          usage: { input_tokens: 500, output_tokens: 200, total_tokens: 700 },
        },
      }),
    ].join("\n");

    const parsed = parseAgyJsonOutput(ndjson);
    expect(parsed.usage).toEqual({
      inputTokens: 500,
      outputTokens: 200,
      totalTokens: 700,
      generationMs: 4500, // 2.25 + 1.75 + 0.50 = 4.50s (tool 12.5s excluded, step 2 deduped)
    });

    // Zero outputTokens omits generationMs even when agent_response durations exist
    const zeroOut = parseAgyJsonOutput(
      [
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 1,
            state: "DONE",
            step_type: "agent_response",
            duration_seconds: 2.0,
          },
        }),
        JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            response: "",
            usage: { input_tokens: 100, output_tokens: 0, total_tokens: 100 },
          },
        }),
      ].join("\n"),
    );
    expect(zeroOut.usage?.generationMs).toBeUndefined();
  });

  test("parseAgyJsonOutput dedupes duplicate DONE step usage by step_index when no authoritative result exists", () => {
    const duplicateDone = JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 3,
        state: "DONE",
        step_type: "agent_response",
        duration_seconds: 1,
        usage: {
          input_tokens: 20,
          output_tokens: 10,
          total_tokens: 30,
        },
      },
    });
    const parsed = parseAgyJsonOutput([duplicateDone, duplicateDone].join("\n"));
    expect(parsed.isError).toBe(false);
    expect(parsed.usage).toEqual({
      inputTokens: 20,
      outputTokens: 10,
      totalTokens: 30,
      generationMs: 1000,
    });
    expect(parsed.usage?.outputTokens).toBe(10);
    expect(parsed.usage?.generationMs).toBe(1000);
    expect(computeOutputSpeed(parsed.usage)?.tokensPerSec).toBe(10);
    expect(formatOutputSpeed(computeOutputSpeed(parsed.usage))).toBe("10 tok/s");
  });

  test("parseAgyJsonOutput detects error result status, result error, and event error", () => {
    const resultErr = parseAgyJsonOutput(
      [
        JSON.stringify({ event: "init", init: { tools: [] } }),
        JSON.stringify({
          event: "result",
          result: {
            conversation_id: "",
            status: "ERROR",
            response: "",
            error: "HTTP 429 Too Many Requests: quota exceeded",
            duration_seconds: 0,
            num_turns: 0,
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
            finished_reason: "error",
          },
        }),
      ].join("\n"),
    );
    expect(resultErr.isError).toBe(true);
    expect(resultErr.errorText).toBe("HTTP 429 Too Many Requests: quota exceeded");
    expect(resultErr.text).toBe("");

    const eventErr = parseAgyJsonOutput(
      [
        JSON.stringify({ event: "init", init: { tools: [] } }),
        JSON.stringify({ event: "error", error: { message: "authentication failed" } }),
      ].join("\n"),
    );
    expect(eventErr.isError).toBe(true);
    expect(eventErr.errorText).toBe("authentication failed");

    const singleEventErr = parseAgyJsonOutput(
      JSON.stringify({ event: "error", message: "single-line error" }),
    );
    expect(singleEventErr.isError).toBe(true);
    expect(singleEventErr.errorText).toBe("single-line error");
  });

  test("detectCliEarlyAbort recognizes agy stream-json error envelopes without false positives", () => {
    const initLine = JSON.stringify({
      event: "init",
      conversation_id: "conv-1",
      init: { tools: ["read_file"], model: "gemini-4-neon-medium" },
    });
    expect(detectCliEarlyAbort("antigravity", "stdout", initLine, initLine)).toBeNull();

    const proseStep = JSON.stringify({
      event: "step_update",
      step_update: {
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "Docs mention HTTP 429 RESOURCE_EXHAUSTED and 401 unauthorized.",
      },
    });
    expect(detectCliEarlyAbort("antigravity", "stdout", proseStep, proseStep)).toBeNull();

    const rateResult = JSON.stringify({
      event: "result",
      result: {
        status: "RESOURCE_EXHAUSTED",
        response: "",
        error: "Individual quota reached. Resets in 1h5m38s.",
      },
    });
    expect(detectCliEarlyAbort("antigravity", "stdout", rateResult, rateResult)).toMatchObject({
      errorKind: "rate_limited",
      rateLimited: true,
    });

    const errorStatusRateResult = JSON.stringify({
      event: "result",
      result: { status: "ERROR", error: "HTTP 429 Too Many Requests" },
    });
    expect(
      detectCliEarlyAbort(
        "antigravity",
        "stdout",
        errorStatusRateResult,
        errorStatusRateResult,
      ),
    ).toMatchObject({ errorKind: "rate_limited", rateLimited: true });

    const authResult = JSON.stringify({
      event: "result",
      result: {
        status: "UNAUTHENTICATED",
        response: "",
        error: "Please sign in with agy",
      },
    });
    expect(detectCliEarlyAbort("antigravity", "stdout", authResult, authResult)).toMatchObject({
      errorKind: "auth_error",
      rateLimited: false,
      authFixCommand: "agy",
    });

    const eventError = JSON.stringify({
      event: "error",
      error: { message: "HTTP 401 Unauthorized" },
    });
    expect(detectCliEarlyAbort("antigravity", "stdout", eventError, eventError)).toMatchObject({
      errorKind: "auth_error",
      rateLimited: false,
    });
  });

  test("formatLiveChunk handles antigravity stream-json events concisely", () => {
    const init = JSON.stringify({
      event: "init",
      conversation_id: "conv-1",
      init: { model: "gemini-4-neon-medium", tools: Array.from({ length: 30 }, (_, i) => `tool_${i}`) },
    });
    expect(formatLiveChunk("antigravity", init, "stdout")).toBe("");

    const toolActive = JSON.stringify({
      event: "step_update",
      step_update: {
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: { name: "read_file", parameters: { Path: "src/runners/antigravity.ts" } },
      },
    });
    expect(formatLiveChunk("antigravity", toolActive, "stdout")).toBe(
      "> read_file src/runners/antigravity.ts [active]\n",
    );

    const toolDone = JSON.stringify({
      event: "step_update",
      step_update: {
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { parameters: { CommandLine: "bun test" } },
      },
    });
    expect(formatLiveChunk("antigravity", toolDone, "stdout")).toBe(
      "> run_command bun test [done]\n",
    );

    const responseActive = JSON.stringify({
      event: "step_update",
      step_update: {
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "fragmented chunk",
      },
    });
    expect(formatLiveChunk("antigravity", responseActive, "stdout")).toBe("");

    const responseDone = JSON.stringify({
      event: "step_update",
      step_update: {
        state: "DONE",
        step_type: "agent_response",
        text_delta: "\n",
        duration_seconds: 2.88,
      },
    });
    expect(formatLiveChunk("antigravity", responseDone, "stdout")).toBe(
      "-- step finished (2.88s)\n",
    );

    const responseDoneNoDuration = JSON.stringify({
      event: "step_update",
      step_update: { state: "DONE", step_type: "agent_response" },
    });
    expect(formatLiveChunk("antigravity", responseDoneNoDuration, "stdout")).toBe(
      "-- step finished (agent_response)\n",
    );

    const stepError = JSON.stringify({
      event: "step_update",
      step_update: { state: "DONE", step_type: "tool", error: "tool permission denied" },
    });
    expect(formatLiveChunk("antigravity", stepError, "stdout")).toBe(
      "[error] tool permission denied\n",
    );

    const successResult = JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response: "  Final answer  \n" },
    });
    expect(formatLiveChunk("antigravity", successResult, "stdout")).toBe("Final answer\n");

    const errorResult = JSON.stringify({
      event: "result",
      result: { status: "ERROR", response: "", error: "quota exceeded" },
    });
    expect(formatLiveChunk("antigravity", errorResult, "stdout")).toBe("[error] quota exceeded\n");

    const eventError = JSON.stringify({ event: "error", message: "auth failed" });
    expect(formatLiveChunk("antigravity", eventError, "stdout")).toBe("[error] auth failed\n");
  });

  test("appendLiveRunChunk buffers split stdout JSON lines and finishLiveRun flushes leftovers", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-agy-live-"));
    const runsPath = join(tempDir, "active-runs.json");
    const logsDir = join(tempDir, "logs");
    const store = { runsPath, logsDir };
    try {
      const run = createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "antigravity",
          model: "gemini-4-neon-medium",
          task: "Split line test",
          cwd: tempDir,
        },
        store,
      );
      const initLine = JSON.stringify({
        event: "init",
        init: { tools: Array.from({ length: 40 }, (_, i) => `tool_${i}`) },
      });
      const resultLine = JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "Buffered answer\n" },
      });

      appendLiveRunChunk(run.id, "antigravity", initLine.slice(0, 24), "stdout", store);
      expect(findLiveRun(run.id, store)?.logTail ?? "").toBe("");

      appendLiveRunChunk(
        run.id,
        "antigravity",
        `${initLine.slice(24)}\n${resultLine.slice(0, 18)}`,
        "stdout",
        store,
      );
      expect(findLiveRun(run.id, store)?.logTail ?? "").toBe("");

      appendLiveRunChunk(run.id, "antigravity", `${resultLine.slice(18)}\n`, "stdout", store);
      expect(findLiveRun(run.id, store)?.logTail).toBe("Buffered answer\n");
      const log = readRunLog(run.id, store) ?? "";
      expect(log).toContain("Buffered answer");
      expect(log).not.toContain('"event":"init"');
      expect(log).not.toContain("tool_39");

      // A running chunk left without a trailing newline is flushed when the run finishes.
      const tailRun = createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "antigravity",
          task: "Flush test",
          cwd: tempDir,
        },
        store,
      );
      const tailLine = JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "Tail flush" },
      });
      appendLiveRunChunk(tailRun.id, "antigravity", tailLine, "stdout", store);
      expect(findLiveRun(tailRun.id, store)?.logTail ?? "").toBe("");

      finishLiveRun(
        tailRun.id,
        {
          ok: true,
          runner: "antigravity",
          durationMs: 10,
          fallbackUsed: false,
          output: "Tail flush",
        },
        store,
      );
      expect(findLiveRun(tailRun.id, store)?.logTail).toContain("Tail flush");
      expect(readRunLog(tailRun.id, store)).toContain("Tail flush");
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("claude keeps non-streaming json output and runClaude ignores startup/inactivity stall timeouts", async () => {
    const args = buildClaudeRunArgs(
      "/usr/bin/claude",
      { prompt: "hi", cwd: "/tmp/repo", target: { runner: "claude" } },
      null,
    );
    const idx = args.indexOf("--output-format");
    expect(args[idx + 1]).toBe("json");

    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-claude-slow-"));
    const fakeClaude = join(dir, "claude");
    writeFileSync(
      fakeClaude,
      '#!/bin/sh\nsleep 0.2\nprintf \'%s\\n\' \'{"result":"ok","is_error":false}\'\n',
      "utf8",
    );
    chmodSync(fakeClaude, 0o755);
    const previousPath = process.env.PATH;
    const claudeModule = join(import.meta.dir, "..", "src", "runners", "claude.ts");
    const childScript = `
      import { runClaude } from ${JSON.stringify(claudeModule)};
      const res = await runClaude({
        prompt: "slow task",
        cwd: ${JSON.stringify(dir)},
        target: { runner: "claude" },
        readOnly: true,
        timeoutMs: 5000,
        startupTimeoutMs: 50,
        inactivityTimeoutMs: 50,
      });
      process.stdout.write(JSON.stringify({ ok: res.ok, output: res.output, error: res.error }));
    `;
    try {
      const child = Bun.spawnSync(["bun", "-e", childScript], {
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${previousPath ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.exitCode).toBe(0);
      const parsed = JSON.parse(child.stdout.toString()) as {
        ok: boolean;
        output: string;
        error?: string;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.output).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseAgyJsonOutput ignores whitespace-only primary text and preserves streamed delta spacing", () => {
    const ndjson = [
      JSON.stringify({ event: "init" }),
      JSON.stringify({ event: "step_update", step_update: { text_delta: "Hello " } }),
      JSON.stringify({ event: "step_update", step_update: { text_delta: " world" } }),
      JSON.stringify({
        event: "result",
        result: { status: "SUCCESS", response: "   \n  " },
      }),
    ].join("\n");
    const parsed = parseAgyJsonOutput(ndjson);
    expect(parsed.text).toBe("Hello  world");

    const single = parseAgyJsonOutput(
      JSON.stringify({
        event: "step_update",
        step_update: { text_delta: "Single " },
        result: { response: "  " },
      }),
    );
    expect(single.text).toBe("Single");

    // Empty primary result.response must not suppress already-streamed deltas.
    const emptyResult = parseAgyJsonOutput(
      [
        JSON.stringify({ event: "step_update", step_update: { text_delta: "Recovered" } }),
        JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }),
      ].join("\n"),
    );
    expect(emptyResult.text).toBe("Recovered");
  });

  test("hasErrorValue / parseAgyJsonOutput ignore null, blank, empty-object and falsy errors and unify error types", () => {
    for (const value of [undefined, null, false, "", "   ", 0, {}, [], { message: " " }]) {
      expect(hasErrorValue(value)).toBe(false);
    }
    expect(hasErrorValue("boom")).toBe(true);
    expect(hasErrorValue({ message: "boom" })).toBe(true);
    expect(hasErrorValue(true)).toBe(true);

    for (const errorValue of [null, "", "   ", {}, [], false]) {
      const parsed = parseAgyJsonOutput(
        JSON.stringify({
          event: "result",
          result: { status: "SUCCESS", response: "ok", error: errorValue },
        }),
      );
      expect(parsed.isError).toBe(false);
      expect(parsed.text).toBe("ok");
    }

    const singleTypeErr = parseAgyJsonOutput(JSON.stringify({ type: "error", message: "typed" }));
    expect(singleTypeErr.isError).toBe(true);
    expect(singleTypeErr.errorText).toBe("typed");

    const ndjsonTypeErr = parseAgyJsonOutput(
      [
        JSON.stringify({ event: "init" }),
        JSON.stringify({ type: "error", message: "typed" }),
      ].join("\n"),
    );
    expect(ndjsonTypeErr.isError).toBe(true);
    expect(ndjsonTypeErr.errorText).toBe("typed");

    const singleStepStatus = parseAgyJsonOutput(
      JSON.stringify({
        event: "step_update",
        step_update: { status: "ERROR", error: "step failed" },
      }),
    );
    expect(singleStepStatus.isError).toBe(true);
    expect(singleStepStatus.errorText).toBe("step failed");

    const ndjsonStepStatus = parseAgyJsonOutput(
      [
        JSON.stringify({ event: "init" }),
        JSON.stringify({
          event: "step_update",
          step_update: { status: "ERROR", error: "step failed" },
        }),
      ].join("\n"),
    );
    expect(ndjsonStepStatus.isError).toBe(true);
    expect(ndjsonStepStatus.errorText).toBe("step failed");
  });

  test("detectCliEarlyAbort scans only structured error fields and ignores assistant prose", () => {
    const proseInResponse = JSON.stringify({
      event: "result",
      result: {
        status: "ERROR",
        response: "Prose mentions HTTP 429 Too Many Requests and HTTP 401 Unauthorized.",
        text: "rate_limit quota_exceeded",
        error: "model crashed",
      },
    });
    expect(
      detectCliEarlyAbort("antigravity", "stdout", proseInResponse, proseInResponse),
    ).toBeNull();

    const proseInEventResponse = JSON.stringify({
      event: "error",
      message: "model crashed",
      response: "HTTP 429 Too Many Requests",
    });
    expect(
      detectCliEarlyAbort(
        "antigravity",
        "stdout",
        proseInEventResponse,
        proseInEventResponse,
      ),
    ).toBeNull();

    const nullError = JSON.stringify({
      event: "result",
      result: { status: "SUCCESS", response: "HTTP 429 RESOURCE_EXHAUSTED", error: null },
    });
    expect(detectCliEarlyAbort("antigravity", "stdout", nullError, nullError)).toBeNull();

    const realError = JSON.stringify({
      event: "result",
      result: { status: "ERROR", error: "HTTP 429 Too Many Requests" },
    });
    expect(detectCliEarlyAbort("antigravity", "stdout", realError, realError)).toMatchObject({
      errorKind: "rate_limited",
      rateLimited: true,
    });
  });

  test("runSubprocess early-abort detects structured JSON error envelopes larger than 4KB", async () => {
    const bigEnvelope = JSON.stringify({
      event: "result",
      result: {
        status: "ERROR",
        padding: "x".repeat(6000),
        error: "HTTP 429 Too Many Requests: quota exceeded",
      },
    });
    expect(bigEnvelope.length).toBeGreaterThan(4096);

    const startedAt = Date.now();
    const res = await runSubprocess(
      ["sh", "-c", 'printf "%s\\n" "$AGY_BIG_ENVELOPE"; sleep 30'],
      {
        cwd: process.cwd(),
        timeoutMs: 30_000,
        earlyAbortGraceMs: 100,
        env: { AGY_BIG_ENVELOPE: bigEnvelope },
        detectEarlyAbort: (stream, chunk, recent) =>
          detectCliEarlyAbort("antigravity", stream, chunk, recent),
      },
    );
    expect(res.earlyAbort?.errorKind).toBe("rate_limited");
    expect(res.earlyAbort?.rateLimited).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  test("runSubprocess extends past timeoutMs while output is active and finishes successfully", async () => {
    const notices: string[] = [];
    const startedAt = Date.now();
    const res = await runSubprocess(
      ["sh", "-c", "for i in 1 2 3 4 5 6; do echo tick; sleep 0.1; done; echo DONE"],
      {
        cwd: process.cwd(),
        timeoutMs: 250,
        inactivityTimeoutMs: 400,
        maxTimeoutMs: 2_500,
        onStderrChunk: (chunk) => notices.push(chunk),
      },
    );
    const elapsed = Date.now() - startedAt;
    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("DONE");
    expect(elapsed).toBeGreaterThan(250);
    expect(notices.join("")).toContain("active output detected past");
  });

  test("runSubprocess caps active output at hardMaxTimeoutMs", async () => {
    const startedAt = Date.now();
    const res = await runSubprocess(
      ["sh", "-c", "while true; do echo tick; sleep 0.05; done"],
      {
        cwd: process.cwd(),
        timeoutMs: 200,
        inactivityTimeoutMs: 500,
        maxTimeoutMs: 450,
      },
    );
    const elapsed = Date.now() - startedAt;
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
    expect(elapsed).toBeGreaterThanOrEqual(400);
    expect(elapsed).toBeLessThan(3_000);
  });

  test("runSubprocess kills a stalled process via inactivityTimeoutMs", async () => {
    const startedAt = Date.now();
    const res = await runSubprocess(["sh", "-c", "echo started; sleep 5"], {
      cwd: process.cwd(),
      timeoutMs: 5_000,
      inactivityTimeoutMs: 200,
      maxTimeoutMs: 5_000,
    });
    const elapsed = Date.now() - startedAt;
    expect(res.timedOut).toBe(true);
    expect(res.stallKind).toBe("inactivity");
    expect(elapsed).toBeLessThan(2_000);
  });

  test("runSubprocess keeps fixed timeoutMs behavior when inactivityTimeoutMs is not set", async () => {
    const startedAt = Date.now();
    const res = await runSubprocess(["sh", "-c", "echo tick; sleep 5"], {
      cwd: process.cwd(),
      timeoutMs: 200,
    });
    const elapsed = Date.now() - startedAt;
    expect(res.timedOut).toBe(true);
    expect(res.stallKind).toBeUndefined();
    expect(res.exitCode).toBe(124);
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(2_000);
  });

  test("runSubprocess strictly enforces maxTimeoutMs even when it is lower than timeoutMs", async () => {
    const startedAt = Date.now();
    const res = await runSubprocess(["sh", "-c", "sleep 5"], {
      cwd: process.cwd(),
      timeoutMs: 5_000,
      maxTimeoutMs: 250,
    });
    const elapsed = Date.now() - startedAt;
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).toBe(124);
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeLessThan(1_500);
  });

  test("runSubprocess does not set timedOut when process exits while a child keeps stdout open", async () => {
    const startedAt = Date.now();
    const res = await runSubprocess(["sh", "-c", "sleep 2 & exit 0"], {
      cwd: process.cwd(),
      timeoutMs: 150,
    });
    const elapsed = Date.now() - startedAt;
    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(elapsed).toBeLessThan(2_000);
  });

  test("runSubprocess does not trigger earlyAbort from output emitted during timeout shutdown", async () => {
    const script = [
      'const fs = require("node:fs");',
      'process.on("SIGTERM", () => {',
      '  fs.writeSync(1, JSON.stringify({ event: "result", result: { status: "ERROR", error: "HTTP 429 Too Many Requests" } }) + "\\n");',
      "  process.exit(0);",
      "});",
      'process.stdout.write("started\\n");',
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const res = await runSubprocess([process.execPath, "-e", script], {
      cwd: process.cwd(),
      timeoutMs: 5_000,
      inactivityTimeoutMs: 200,
      maxTimeoutMs: 5_000,
      earlyAbortGraceMs: 50,
      detectEarlyAbort: (stream, chunk, recent) =>
        detectCliEarlyAbort("antigravity", stream, chunk, recent),
    });
    expect(res.timedOut).toBe(true);
    expect(res.stallKind).toBe("inactivity");
    expect(res.earlyAbort).toBeUndefined();
  });

  test("parseAgyJsonOutput unifies single-JSON/NDJSON usage and merges cost-only trailing results", () => {
    const stepEvent = {
      event: "step_update",
      step_update: {
        status: "ERROR",
        error: "step failed",
        usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
        total_cost_usd: 0.02,
      },
    };
    const single = parseAgyJsonOutput(JSON.stringify(stepEvent));
    const ndjson = parseAgyJsonOutput(
      [JSON.stringify({ event: "init" }), JSON.stringify(stepEvent)].join("\n"),
    );
    expect(single.isError).toBe(true);
    expect(ndjson.isError).toBe(true);
    expect(single.usage).toEqual({
      inputTokens: 10,
      outputTokens: 3,
      totalTokens: 13,
      costUsd: 0.02,
    });
    expect(ndjson.usage).toEqual(single.usage);

    const merged = parseAgyJsonOutput(
      [
        JSON.stringify({ event: "init" }),
        JSON.stringify({
          event: "step_update",
          step_update: {
            text_delta: "Done",
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          },
        }),
        JSON.stringify({
          event: "result",
          result: { status: "SUCCESS", response: "Done", usage: {} },
          total_cost_usd: 0.05,
        }),
      ].join("\n"),
    );
    expect(merged.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      costUsd: 0.05,
    });
    expect(merged.text).toBe("Done");

    // Zero-only usage must not produce an empty usage object.
    expect(extractAgyUsage({ usage: { total_tokens: 0 } })).toBeUndefined();
    const noTokensSingle = parseAgyJsonOutput(
      JSON.stringify({ result: "ok", usage: { total_tokens: 0 } }),
    );
    expect(noTokensSingle.usage).toBeUndefined();
    const noTokensNdjson = parseAgyJsonOutput(
      [
        JSON.stringify({ event: "init" }),
        JSON.stringify({ event: "result", result: { response: "ok", usage: { total_tokens: 0 } } }),
      ].join("\n"),
    );
    expect(noTokensNdjson.usage).toBeUndefined();
  });

  test("resetLiveRunStdoutBuffer isolates attempts, bounds pending lines, and finish clears buffers", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-agy-reset-"));
    const runsPath = join(tempDir, "active-runs.json");
    const logsDir = join(tempDir, "logs");
    const store = { runsPath, logsDir };
    try {
      const run = createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "antigravity",
          task: "Attempt isolation",
          cwd: tempDir,
        },
        store,
      );
      appendLiveRunChunk(
        run.id,
        "antigravity",
        '{"event":"result","result":{"status":"SUCCESS","response":"PARTIAL',
        "stdout",
        store,
      );
      expect(findLiveRun(run.id, store)?.logTail ?? "").toBe("");

      resetLiveRunStdoutBuffer(run.id);
      appendLiveRunChunk(
        run.id,
        "antigravity",
        `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Clean second" } })}\n`,
        "stdout",
        store,
      );
      const cleanTail = findLiveRun(run.id, store)?.logTail ?? "";
      expect(cleanTail).toContain("Clean second");
      expect(cleanTail).not.toContain("PARTIAL");
      expect(cleanTail).not.toContain('"event":"result"');

      // A non-newline stream cannot grow unbounded: flushing emits at most the capped buffer.
      appendLiveRunChunk(run.id, "antigravity", "x".repeat(120_000), "stdout", store);
      flushLiveRunStdoutBuffer(run.id, { store });
      const hugeLog = readRunLog(run.id, store) ?? "";
      expect(hugeLog).toContain("x");
      expect(hugeLog.length).toBeLessThan(100_000);

      appendLiveRunChunk(
        run.id,
        "antigravity",
        `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "After huge" } })}\n`,
        "stdout",
        store,
      );
      expect(findLiveRun(run.id, store)?.logTail ?? "").toContain("After huge");

      const finished = createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "antigravity",
          task: "Finish flush",
          cwd: tempDir,
        },
        store,
      );
      appendLiveRunChunk(
        finished.id,
        "antigravity",
        JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Tail before finish" } }),
        "stdout",
        store,
      );
      finishLiveRun(
        finished.id,
        {
          ok: true,
          runner: "antigravity",
          durationMs: 10,
          fallbackUsed: false,
          output: "Tail before finish",
        },
        store,
      );
      appendLiveRunChunk(
        finished.id,
        "antigravity",
        `${JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "After finish" } })}\n`,
        "stdout",
        store,
      );
      const finishedTail = findLiveRun(finished.id, store)?.logTail ?? "";
      expect(finishedTail).toContain("Tail before finish");
      expect(finishedTail).toContain("After finish");
      expect(finishedTail).not.toContain('Tail before finish{"event"');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("opencode retries reset the live stdout buffer before retrying", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-oc-retry-"));
    const fakeOpencode = join(dir, "opencode");
    writeFileSync(
      fakeOpencode,
      [
        "#!/bin/sh",
        'case " $* " in',
        '  *"#high"*)',
        `    printf '%s' '{"type":"text","part":{"text":"PARTIAL'`,
        '    echo "Variant unavailable for model" >&2',
        "    exit 1",
        "    ;;",
        "esac",
        `echo '{"type":"text","part":{"text":"Clean retry"}}'`,
      ].join("\n") + "\n",
      "utf8",
    );
    chmodSync(fakeOpencode, 0o755);
    const previousPath = process.env.PATH;
    const opencodeModule = join(import.meta.dir, "..", "src", "runners", "opencode.ts");
    const runsModule = join(import.meta.dir, "..", "src", "runs.ts");
    const childScript = `
      import { runOpenCode } from ${JSON.stringify(opencodeModule)};
      import { appendLiveRunChunk, createLiveRun, findLiveRun } from ${JSON.stringify(runsModule)};
      const dir = ${JSON.stringify(dir)};
      const store = { runsPath: dir + "/active-runs.json", logsDir: dir + "/logs" };
      const run = createLiveRun({
        op: "delegate",
        role: "coder_routine",
        runner: "opencode",
        model: "provider/model",
        variant: "high",
        task: "retry",
        cwd: dir,
      }, store);
      const res = await runOpenCode({
        prompt: "retry test",
        cwd: dir,
        target: { runner: "opencode", model: "provider/model", variant: "high" },
        runId: run.id,
        onOutputChunk: (chunk, stream) => appendLiveRunChunk(run.id, "opencode", chunk, stream, store),
      });
      const rec = findLiveRun(run.id, store);
      process.stdout.write(JSON.stringify({ ok: res.ok, output: res.output, logTail: rec?.logTail ?? "" }));
    `;
    try {
      const child = Bun.spawnSync(["bun", "-e", childScript], {
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${previousPath ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.exitCode).toBe(0);
      const parsed = JSON.parse(child.stdout.toString()) as {
        ok: boolean;
        output: string;
        logTail: string;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.output).toBe("Clean retry");
      expect(parsed.logTail).toContain("Clean retry");
      expect(parsed.logTail).not.toContain("PARTIAL");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runClaude timeout reports a simple timeout instead of stale stall diagnostics", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-claude-timeout-"));
    const fakeClaude = join(dir, "claude");
    writeFileSync(fakeClaude, "#!/bin/sh\nsleep 5\n", "utf8");
    chmodSync(fakeClaude, 0o755);
    const previousPath = process.env.PATH;
    const claudeModule = join(import.meta.dir, "..", "src", "runners", "claude.ts");
    const childScript = `
      import { runClaude } from ${JSON.stringify(claudeModule)};
      const res = await runClaude({
        prompt: "timeout task",
        cwd: ${JSON.stringify(dir)},
        target: { runner: "claude" },
        timeoutMs: 150,
        startupTimeoutMs: 50,
        inactivityTimeoutMs: 50,
      });
      process.stdout.write(JSON.stringify({ ok: res.ok, errorKind: res.errorKind, error: res.error }));
    `;
    try {
      const child = Bun.spawnSync(["bun", "-e", childScript], {
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${previousPath ?? ""}` },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.exitCode).toBe(0);
      const parsed = JSON.parse(child.stdout.toString()) as {
        ok: boolean;
        errorKind: string;
        error?: string;
      };
      expect(parsed.ok).toBe(false);
      expect(parsed.errorKind).toBe("timeout");
      expect(parsed.error).toBe("claude timed out after 150ms");
      expect(parsed.error).not.toMatch(/stall/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
