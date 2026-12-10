import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfiles } from "../src/config.ts";
import { exampleProfilesPath } from "../src/paths.ts";
import { executeWithFallback } from "../src/runners/index.ts";
import {
  appendLiveRunChunk,
  createLiveRun,
  finishLiveRun,
  formatLiveChunk,
  listLiveRuns,
  readRunLog,
} from "../src/runs.ts";

describe("live subagent run tracking and streaming", () => {
  let tempDir = "";
  let runsPath = "";
  let logsDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-runs-"));
    runsPath = join(tempDir, "active-runs.json");
    logsDir = join(tempDir, "logs");
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("formats opencode and codex NDJSON chunks into concise readable live lines", () => {
    const ocTool = formatLiveChunk(
      "opencode",
      JSON.stringify({
        type: "tool_use",
        part: { tool: "read", state: { title: "src/hooks.ts", status: "completed" } },
      }),
      "stdout",
    );
    expect(ocTool).toContain("> read src/hooks.ts [completed]");

    const ocText = formatLiveChunk(
      "opencode",
      JSON.stringify({ type: "text", part: { text: "Found 2 callers" } }),
      "stdout",
    );
    expect(ocText).toBe("Found 2 callers\n");

    const codexCmd = formatLiveChunk(
      "codex",
      JSON.stringify({
        type: "item.started",
        item: { type: "command_execution", command: "bun test" },
      }),
      "stdout",
    );
    expect(codexCmd).toBe("$ bun test\n");
  });

  it("tracks create -> stream chunks -> finish lifecycle and marks stale runs failed", () => {
    const store = { runsPath, logsDir };
    const created = createLiveRun(
      {
        op: "delegate",
        role: "coder_routine",
        runner: "opencode",
        model: "opencode-go/glm-5.3",
        task: "Refactor auth retry handler",
        cwd: tempDir,
      },
      store,
    );

    expect(created.status).toBe("running");
    appendLiveRunChunk(
      created.id,
      "opencode",
      JSON.stringify({ type: "text", part: { text: "Editing retry.ts..." } }),
      "stdout",
      store,
    );

    const mid = listLiveRuns(store);
    expect(mid).toHaveLength(1);
    expect(mid[0]!.status).toBe("running");
    expect(mid[0]!.logTail).toContain("Editing retry.ts...");

    finishLiveRun(
      created.id,
      {
        ok: true,
        runner: "opencode",
        model: "opencode-go/glm-5.3",
        durationMs: 1234,
        fallbackUsed: false,
        output: "Done! Updated retry.ts and tests pass.",
        usage: { inputTokens: 500, outputTokens: 120, totalTokens: 620 },
      },
      store,
    );

    const after = listLiveRuns(store);
    expect(after[0]!.status).toBe("ok");
    expect(after[0]!.durationMs).toBe(1234);
    expect(after[0]!.resultPreview).toContain("Updated retry.ts");
    const fullLog = readRunLog(created.id, store);
    expect(fullLog).toContain("Editing retry.ts...");
    expect(fullLog).toContain("finished ok=true");

    // Stale running run (> 30m old) auto-recovers to failed
    const stale = createLiveRun(
      {
        op: "research",
        role: "research",
        runner: "opencode",
        task: "Stale test",
        cwd: tempDir,
      },
      store,
    );
    const futureNow = Date.now() + 31 * 60_000;
    const recovered = listLiveRuns({ ...store, now: futureNow });
    const found = recovered.find((r) => r.id === stale.id);
    expect(found?.status).toBe("failed");
    expect(found?.error).toContain("stale");
  });

  it("integrates live streaming into executeWithFallback", async () => {
    const store = { runsPath, logsDir };
    const { config } = loadProfiles(exampleProfilesPath());
    const res = await executeWithFallback({
      op: "research",
      role: "research",
      prompt: "Research query:\nTrace preset loading",
      cwd: tempDir,
      inheritContext: false,
      config,
      quotaPath: join(tempDir, "quota.json"),
      ledgerFilePath: join(tempDir, "ledger.jsonl"),
      runsStore: store,
      trackLiveRun: true,
      runTargetFn: async (req) => {
        req.onOutputChunk?.("Scanning src/presets.ts...\n", "stdout");
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "src/presets.ts:10 loads built-in and user presets.",
          durationMs: 250,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
          usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
        };
      },
    });

    expect(res.runId).toBeDefined();
    const runs = listLiveRuns(store);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe(res.runId!);
    expect(runs[0]!.status).toBe("ok");
    expect(runs[0]!.logTail).toContain("Scanning src/presets.ts...");
    expect(runs[0]!.resultPreview).toContain("src/presets.ts:10");
  });
});
