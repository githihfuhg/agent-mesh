import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { loadProfiles } from "../src/config.ts";
import { exampleProfilesPath } from "../src/paths.ts";
import { executeWithFallback } from "../src/runners/index.ts";
import {
  appendLiveRunChunk,
  chatRunsFilePath,
  clearLiveRunAttemptMetrics,
  createLiveRun,
  findLiveRun,
  finishLiveRun,
  formatLiveChunk,
  getLiveRunMetrics,
  listLiveRuns,
  readRunLog,
  readScopedRunLog,
  resetLiveRunStdoutBuffer,
  summarizeChats,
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
      `${JSON.stringify({ type: "text", part: { text: "Editing retry.ts..." } })}\n`,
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

  it("clears previous live usage when finishLiveRun has no usage outcome", () => {
    const store = { runsPath, logsDir };
    const run = createLiveRun(
      {
        op: "delegate",
        role: "coder_routine",
        runner: "codex",
        task: "Clear stale usage",
        cwd: tempDir,
      },
      store,
    );
    appendLiveRunChunk(
      run.id,
      "codex",
      `${JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 100, output_tokens: 40 },
      })}\n`,
      "stdout",
      store,
    );
    expect(findLiveRun(run.id, store)?.usage?.outputTokens).toBe(40);

    finishLiveRun(
      run.id,
      {
        ok: false,
        runner: "codex",
        durationMs: 500,
        fallbackUsed: false,
        output: "",
        error: "failed without usage",
      },
      store,
    );
    const finished = findLiveRun(run.id, store);
    expect(finished?.status).toBe("failed");
    expect(finished?.usage).toBeUndefined();
  });

  it("clears live usage before a fallback attempt and keeps the finished failure usage undefined", () => {
    const store = { runsPath, logsDir };
    const run = createLiveRun(
      {
        op: "delegate",
        role: "coder_routine",
        runner: "codex",
        task: "Retry clears usage",
        cwd: tempDir,
      },
      store,
    );
    appendLiveRunChunk(
      run.id,
      "codex",
      `${JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 80, output_tokens: 30 },
      })}\n`,
      "stdout",
      store,
    );
    clearLiveRunAttemptMetrics(run.id, { store });
    expect(findLiveRun(run.id, store)?.usage).toBeUndefined();

    finishLiveRun(
      run.id,
      {
        ok: false,
        runner: "opencode",
        durationMs: 1000,
        fallbackUsed: true,
        output: "",
        error: "fallback failed without usage",
      },
      store,
    );
    expect(findLiveRun(run.id, store)?.usage).toBeUndefined();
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

  it("isolates runs per chatId in separate chat files and enforces chat-scoped listing, lookup, and log access", () => {
    const chatsDir = join(tempDir, "chats");
    const store = { runsPath, chatsDir, logsDir };

    const alpha = createLiveRun(
      {
        op: "research",
        role: "research",
        runner: "opencode",
        task: "Alpha task",
        cwd: tempDir,
        chatId: "chat-alpha",
      },
      store,
    );
    appendLiveRunChunk(
      alpha.id,
      "opencode",
      `${JSON.stringify({ type: "text", part: { text: "Alpha secret output" } })}\n`,
      "stdout",
      { ...store, chatId: "chat-alpha" },
    );
    finishLiveRun(
      alpha.id,
      {
        ok: true,
        runner: "opencode",
        durationMs: 120,
        fallbackUsed: false,
        output: "Alpha done",
      },
      { ...store, chatId: "chat-alpha" },
    );

    const beta = createLiveRun(
      {
        op: "delegate",
        role: "coder_routine",
        runner: "codex",
        task: "Beta task",
        cwd: tempDir,
        chatId: "chat-beta",
      },
      store,
    );
    appendLiveRunChunk(
      beta.id,
      "codex",
      `${JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: "Beta confidential log" },
      })}\n`,
      "stdout",
      { ...store, chatId: "chat-beta" },
    );

    const unscoped = createLiveRun(
      {
        op: "research",
        role: "research",
        runner: "opencode",
        task: "CLI unscoped task",
        cwd: tempDir,
      },
      store,
    );
    finishLiveRun(
      unscoped.id,
      {
        ok: true,
        runner: "opencode",
        durationMs: 80,
        fallbackUsed: false,
        output: "CLI done",
      },
      store,
    );

    expect(existsSync(chatRunsFilePath("chat-alpha", chatsDir))).toBe(true);
    expect(existsSync(chatRunsFilePath("chat-beta", chatsDir))).toBe(true);
    expect(chatRunsFilePath("chat-alpha", chatsDir)).not.toBe(
      chatRunsFilePath("chat-beta", chatsDir),
    );

    const alphaRuns = listLiveRuns({ ...store, scope: "chat", chatId: "chat-alpha" });
    expect(alphaRuns).toHaveLength(1);
    expect(alphaRuns[0]!.id).toBe(alpha.id);
    expect(alphaRuns[0]!.chatId).toBe("chat-alpha");

    // Fail-closed when scope is "chat" without chatId
    expect(listLiveRuns({ ...store, scope: "chat" })).toEqual([]);

    // Global and unscoped list all 3 runs sorted newest-first
    const globalRuns = listLiveRuns({ ...store, scope: "global" });
    const unscopedList = listLiveRuns(store);
    expect(globalRuns).toHaveLength(3);
    expect(unscopedList).toHaveLength(3);
    expect(globalRuns.map((r) => r.id)).toEqual(unscopedList.map((r) => r.id));
    for (let i = 1; i < globalRuns.length; i++) {
      expect(Date.parse(globalRuns[i - 1]!.startedAt)).toBeGreaterThanOrEqual(
        Date.parse(globalRuns[i]!.startedAt),
      );
    }

    // Scoped lookup
    expect(findLiveRun(beta.id, { ...store, scope: "chat", chatId: "chat-alpha" })).toBeNull();
    expect(findLiveRun(alpha.id, { ...store, scope: "chat", chatId: "chat-alpha" })?.id).toBe(
      alpha.id,
    );
    expect(findLiveRun(beta.id, { ...store, scope: "global" })?.id).toBe(beta.id);

    // Scoped log access
    const denied = readScopedRunLog(beta.id, { ...store, scope: "chat", chatId: "chat-alpha" });
    expect(denied).toEqual({ allowed: false, error: expect.any(String) });

    const allowedOwn = readScopedRunLog(alpha.id, {
      ...store,
      scope: "chat",
      chatId: "chat-alpha",
    });
    expect(allowedOwn).toEqual({
      allowed: true,
      log: expect.stringContaining("Alpha secret output"),
    });

    const allowedGlobal = readScopedRunLog(beta.id, { ...store, scope: "global" });
    expect(allowedGlobal).toEqual({
      allowed: true,
      log: expect.stringContaining("Beta confidential log"),
    });

    // Chat summaries: 3 entries, running chat first, unscoped labeled "Unassigned / CLI"
    const summaries = summarizeChats(globalRuns);
    expect(summaries).toHaveLength(3);
    expect(summaries[0]!.chatId).toBe("chat-beta");
    expect(summaries[0]!.runningCount).toBe(1);
    const cliSummary = summaries.find((s) => s.chatId === null);
    expect(cliSummary).toBeDefined();
    expect(cliSummary!.label).toBe("Unassigned / CLI");
    expect(cliSummary!.totalCount).toBe(1);
    expect(cliSummary!.runningCount).toBe(0);
  });

  it("sanitizes traversal/special-character chatIds into safe collision-free filenames inside chatsDir", () => {
    const chatsDir = join(tempDir, "chats");
    const traversal = chatRunsFilePath("../../etc/passwd", chatsDir);
    const special = chatRunsFilePath("chat/a:b?c", chatsDir);
    const underscore = chatRunsFilePath("chat_a_b_c", chatsDir);

    const resolvedChatsDir = resolve(chatsDir);
    for (const p of [traversal, special, underscore]) {
      const resolvedPath = resolve(p);
      expect(resolvedPath.startsWith(resolvedChatsDir + sep)).toBe(true);
      expect(p).not.toContain("..");
    }

    expect(special).not.toBe(underscore);
  });

  it("recovers stale running runs inside per-chat files and never prunes chats with active running runs", () => {
    const chatsDir = join(tempDir, "chats");
    const store = { runsPath, chatsDir, logsDir };

    // Stale running run inside a per-chat file recovers to failed
    const stale = createLiveRun(
      {
        op: "research",
        role: "research",
        runner: "opencode",
        task: "Stale chat task",
        cwd: tempDir,
        chatId: "chat-stale",
      },
      store,
    );
    const recovered = listLiveRuns({
      ...store,
      scope: "chat",
      chatId: "chat-stale",
      now: Date.now() + 31 * 60_000,
    });
    expect(recovered).toHaveLength(1);
    expect(recovered[0]!.id).toBe(stale.id);
    expect(recovered[0]!.status).toBe("failed");

    // Fresh read at ordinary clock time confirms stale-recovery persisted "failed" to disk
    const persisted = listLiveRuns({
      ...store,
      scope: "chat",
      chatId: "chat-stale",
    });
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.id).toBe(stale.id);
    expect(persisted[0]!.status).toBe("failed");
    expect(persisted[0]!.error).toContain("stale");

    // 1 active running chat (with older mtime) + 45 completed chats
    const activeChatId = "chat-active-running";
    createLiveRun(
      {
        op: "delegate",
        role: "coder_routine",
        runner: "opencode",
        task: "Long running task",
        cwd: tempDir,
        chatId: activeChatId,
      },
      store,
    );
    const activeFile = chatRunsFilePath(activeChatId, chatsDir);
    const ancient = new Date(Date.now() - 24 * 60 * 60_000);
    utimesSync(activeFile, ancient, ancient);

    for (let i = 0; i < 45; i++) {
      const cid = `chat-done-${i}`;
      const run = createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "opencode",
          task: `Completed task ${i}`,
          cwd: tempDir,
          chatId: cid,
        },
        store,
      );
      finishLiveRun(
        run.id,
        {
          ok: true,
          runner: "opencode",
          durationMs: 10,
          fallbackUsed: false,
          output: `Done ${i}`,
        },
        { ...store, chatId: cid },
      );
    }

    expect(existsSync(activeFile)).toBe(true);
    const remainingFiles = readdirSync(chatsDir).filter((f) => f.endsWith(".json"));
    const inactiveCount = remainingFiles.filter(
      (f) => join(chatsDir, f) !== activeFile,
    ).length;
    expect(inactiveCount).toBeLessThanOrEqual(40);
  });

  it("propagates chatId through executeWithFallback into per-chat storage and ExecuteResult", async () => {
    const chatsDir = join(tempDir, "chats");
    const store = { runsPath, chatsDir, logsDir };
    const { config } = loadProfiles(exampleProfilesPath());

    const res = await executeWithFallback({
      op: "research",
      role: "research",
      prompt: "Research query:\nCheck per-chat propagation",
      cwd: tempDir,
      chatId: "conv-123",
      harness: "antigravity",
      inheritContext: false,
      config,
      quotaPath: join(tempDir, "quota.json"),
      ledgerFilePath: join(tempDir, "ledger.jsonl"),
      runsStore: store,
      trackLiveRun: true,
      runTargetFn: async (req) => {
        req.onOutputChunk?.("Checking chat propagation...\n", "stdout");
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "Propagated cleanly.",
          durationMs: 100,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    expect(res.chatId).toBe("conv-123");
    expect(res.runId).toBeDefined();

    const chatRuns = listLiveRuns({ ...store, scope: "chat", chatId: "conv-123" });
    expect(chatRuns.map((r) => r.id)).toContain(res.runId!);
    expect(chatRuns[0]!.chatId).toBe("conv-123");
    expect(chatRuns[0]!.harness).toBe("antigravity");
    expect(chatRuns[0]!.logTail).toContain("Checking chat propagation...");

    expect(listLiveRuns({ ...store, scope: "chat", chatId: "conv-other" })).toEqual([]);
  });

  it("preserves an older running run when per-chat history exceeds MAX_RUNS_PER_CHAT", () => {
    const chatsDir = join(tempDir, "chats");
    const store = { runsPath, chatsDir, logsDir };
    const chatId = "chat-busy";

    const olderRunning = createLiveRun(
      {
        op: "delegate",
        role: "coder_routine",
        runner: "opencode",
        task: "Long-lived active subagent",
        cwd: tempDir,
        chatId,
      },
      store,
    );

    const completedIds: string[] = [];
    for (let i = 0; i < 35; i++) {
      const done = createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "opencode",
          task: `Completed subagent ${i}`,
          cwd: tempDir,
          chatId,
        },
        store,
      );
      finishLiveRun(
        done.id,
        {
          ok: true,
          runner: "opencode",
          durationMs: 15,
          fallbackUsed: false,
          output: `Finished ${i}`,
        },
        { ...store, chatId },
      );
      completedIds.push(done.id);
    }

    const runs = listLiveRuns({ ...store, scope: "chat", chatId });
    expect(runs).toHaveLength(30);
    expect(runs.some((r) => r.id === olderRunning.id && r.status === "running")).toBe(true);
    // Newest completed run is still retained and ordered before the older running run
    expect(runs[0]!.id).toBe(completedIds[completedIds.length - 1]!);
    // Can still append chunks and finish the preserved older running run
    appendLiveRunChunk(
      olderRunning.id,
      "opencode",
      `${JSON.stringify({ type: "text", part: { text: "Still alive!" } })}\n`,
      "stdout",
      { ...store, chatId },
    );
    const updated = findLiveRun(olderRunning.id, { ...store, scope: "chat", chatId });
    expect(updated?.logTail).toContain("Still alive!");
  });

  it("preserves malformed or unparseable chat JSON files during pruning instead of deleting them", () => {
    const chatsDir = join(tempDir, "chats");
    const store = { runsPath, chatsDir, logsDir };
    mkdirSync(chatsDir, { recursive: true });

    const malformedFile = join(chatsDir, "mid-write-0123456789ab.json");
    writeFileSync(malformedFile, '{"partial": true', "utf8");
    const ancient = new Date(Date.now() - 24 * 60 * 60_000);
    utimesSync(malformedFile, ancient, ancient);

    for (let i = 0; i < 45; i++) {
      const cid = `chat-prune-${i}`;
      const run = createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "opencode",
          task: `Prune task ${i}`,
          cwd: tempDir,
          chatId: cid,
        },
        store,
      );
      finishLiveRun(
        run.id,
        {
          ok: true,
          runner: "opencode",
          durationMs: 10,
          fallbackUsed: false,
          output: `Done ${i}`,
        },
        { ...store, chatId: cid },
      );
    }

    expect(existsSync(malformedFile)).toBe(true);
    const remainingFiles = readdirSync(chatsDir).filter((f) => f.endsWith(".json"));
    const inactiveCount = remainingFiles.filter(
      (f) => join(chatsDir, f) !== malformedFile,
    ).length;
    expect(inactiveCount).toBeLessThanOrEqual(40);
  });

  it("streams codex live usage and generationMs into LiveRunRecord and resets tracker cleanly", async () => {
    const store = { runsPath, logsDir };
    const run = createLiveRun(
      {
        op: "delegate",
        role: "coder_routine",
        runner: "codex",
        task: "Live codex metrics",
        cwd: tempDir,
      },
      store,
    );

    appendLiveRunChunk(
      run.id,
      "codex",
      `${JSON.stringify({ type: "turn.started" })}\n`,
      "stdout",
      store,
    );
    await Bun.sleep(25);
    appendLiveRunChunk(
      run.id,
      "codex",
      `${JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 80, output_tokens: 30, cached_input_tokens: 10 },
      })}\n`,
      "stdout",
      store,
    );

    const mid = findLiveRun(run.id, store);
    expect(mid?.usage?.inputTokens).toBe(80);
    expect(mid?.usage?.outputTokens).toBe(30);
    expect(mid?.usage?.cacheReadTokens).toBe(10);
    expect(mid?.usage?.totalTokens).toBe(110);
    expect(mid?.usage?.generationMs).toBeGreaterThan(0);
    expect(getLiveRunMetrics(run.id)).toEqual(mid?.usage);

    // Resetting between fallback attempts clears both tracker and live metrics state.
    resetLiveRunStdoutBuffer(run.id);
    expect(getLiveRunMetrics(run.id)).toBeUndefined();

    appendLiveRunChunk(
      run.id,
      "codex",
      `${JSON.stringify({ type: "turn.started" })}\n`,
      "stdout",
      store,
    );
    await Bun.sleep(15);
    appendLiveRunChunk(
      run.id,
      "codex",
      `${JSON.stringify({
        type: "turn.completed",
        usage: { input_tokens: 20, output_tokens: 5 },
      })}\n`,
      "stdout",
      store,
    );

    const attempt2 = findLiveRun(run.id, store);
    expect(attempt2?.usage?.inputTokens).toBe(20);
    expect(attempt2?.usage?.outputTokens).toBe(5);
    expect(attempt2?.usage?.totalTokens).toBe(25);
    expect(attempt2?.usage?.generationMs).toBeGreaterThan(0);
  });

  it("streams opencode live usage with event-timestamp generationMs on step_finish", () => {
    const store = { runsPath, logsDir };
    const run = createLiveRun(
      {
        op: "delegate",
        role: "coder_routine",
        runner: "opencode",
        task: "Live opencode metrics",
        cwd: tempDir,
      },
      store,
    );
    const base = 1_766_200_000_000;
    appendLiveRunChunk(
      run.id,
      "opencode",
      `${JSON.stringify({ type: "step_start", timestamp: base })}\n`,
      "stdout",
      store,
    );
    appendLiveRunChunk(
      run.id,
      "opencode",
      `${JSON.stringify({
        type: "tool_use",
        part: {
          callID: "t1",
          tool: "read",
          state: { status: "completed", time: { start: base + 1000, end: base + 2000 } },
        },
      })}\n`,
      "stdout",
      store,
    );
    expect(findLiveRun(run.id, store)?.usage).toBeUndefined();

    appendLiveRunChunk(
      run.id,
      "opencode",
      `${JSON.stringify({
        type: "step_finish",
        timestamp: base + 5000,
        part: { tokens: { input: 200, output: 100 }, cost: 0.002 },
      })}\n`,
      "stdout",
      store,
    );

    const mid = findLiveRun(run.id, store);
    expect(mid?.usage).toEqual({
      inputTokens: 200,
      outputTokens: 100,
      totalTokens: 300,
      costUsd: 0.002,
      generationMs: 4000,
    });
    expect(getLiveRunMetrics(run.id)).toEqual(mid?.usage);
  });

  it("persists usage for a silent antigravity result event even when formatted text is empty", () => {
    const store = { runsPath, logsDir };
    const run = createLiveRun(
      {
        op: "research",
        role: "research",
        runner: "antigravity",
        task: "Silent usage update",
        cwd: tempDir,
      },
      store,
    );
    appendLiveRunChunk(
      run.id,
      "antigravity",
      `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "DONE",
          step_type: "agent_response",
          duration_seconds: 1.5,
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      })}\n`,
      "stdout",
      store,
    );
    appendLiveRunChunk(
      run.id,
      "antigravity",
      `${JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: "",
          usage: {
            input_tokens: 100,
            output_tokens: 40,
            thinking_tokens: 10,
            total_tokens: 140,
          },
        },
      })}\n`,
      "stdout",
      store,
    );
    const mid = findLiveRun(run.id, store);
    expect(mid?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 40,
      reasoningTokens: 10,
      totalTokens: 140,
      generationMs: 1500,
    });
    expect(mid?.logTail).toContain("step finished");
  });

  it("backfills codex generationMs from flushed live metrics into RunResult, live run, and ledger", async () => {
    const store = { runsPath, logsDir };
    const ledgerFilePath = join(tempDir, "ledger.jsonl");
    const { config } = loadProfiles(exampleProfilesPath());
    const res = await executeWithFallback({
      op: "delegate",
      role: "coder_routine",
      prompt: "Check speed backfill",
      cwd: tempDir,
      inheritContext: false,
      config,
      override: { runner: "codex" },
      quotaPath: join(tempDir, "quota.json"),
      ledgerFilePath,
      runsStore: store,
      trackLiveRun: true,
      runTargetFn: async (req) => {
        req.onOutputChunk?.(`${JSON.stringify({ type: "turn.started" })}\n`, "stdout");
        await Bun.sleep(25);
        // No trailing newline: must be captured by the final flush before reading live metrics.
        req.onOutputChunk?.(
          JSON.stringify({
            type: "turn.completed",
            usage: { input_tokens: 100, output_tokens: 40 },
          }),
          "stdout",
        );
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "Backfilled",
          durationMs: 50,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
          usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
        };
      },
    });

    expect(res.result.usage?.inputTokens).toBe(100);
    expect(res.result.usage?.outputTokens).toBe(40);
    expect(res.result.usage?.generationMs).toBeGreaterThan(0);
    const generationMs = res.result.usage?.generationMs ?? 0;

    const runs = listLiveRuns(store);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.usage?.generationMs).toBe(generationMs);

    const ledgerLines = readFileSync(ledgerFilePath, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim());
    expect(ledgerLines).toHaveLength(1);
    const row = JSON.parse(ledgerLines[0]!) as { usage?: { generationMs?: number } };
    expect(row.usage?.generationMs).toBe(generationMs);
  });

  it("never deletes an active running run's older log file when >200 newer finished logs exist", () => {
    const chatsDir = join(tempDir, "chats");
    const store = { runsPath, chatsDir, logsDir };

    const activeRun = createLiveRun(
      {
        id: "run_active_long_lived",
        op: "delegate",
        role: "coder_routine",
        runner: "opencode",
        task: "Long-lived active subagent",
        cwd: tempDir,
        chatId: "chat-active-log",
      },
      store,
    );
    appendLiveRunChunk(
      activeRun.id,
      "opencode",
      `${JSON.stringify({ type: "text", part: { text: "Important active log line" } })}\n`,
      "stdout",
      { ...store, chatId: "chat-active-log" },
    );

    const activeLogPath = join(logsDir, `${activeRun.id}.log`);
    const ancient = new Date(Date.now() - 48 * 60 * 60_000);
    utimesSync(activeLogPath, ancient, ancient);

    // Seed 205 newer finished log files in logsDir
    const nowMs = Date.now();
    for (let i = 0; i < 205; i++) {
      const finishedLog = join(logsDir, `run_finished_${i}.log`);
      writeFileSync(finishedLog, `[done ${i}]\n`, "utf8");
      const ts = new Date(nowMs - (205 - i) * 1000);
      utimesSync(finishedLog, ts, ts);
    }

    // Trigger createLiveRun (which runs pruneOldLogs)
    const triggerRun = createLiveRun(
      {
        id: "run_trigger_prune",
        op: "research",
        role: "research",
        runner: "opencode",
        task: "Trigger log pruning",
        cwd: tempDir,
        chatId: "chat-trigger-log",
      },
      store,
    );

    expect(existsSync(activeLogPath)).toBe(true);
    expect(readRunLog(activeRun.id, store)).toContain("Important active log line");
    expect(existsSync(join(logsDir, `${triggerRun.id}.log`))).toBe(true);
    const remainingLogs = readdirSync(logsDir).filter((f) => f.endsWith(".log"));
    expect(remainingLogs.length).toBeLessThanOrEqual(200);
  });
});
