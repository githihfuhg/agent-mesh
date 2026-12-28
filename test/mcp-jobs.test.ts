import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_MCP_START_WAIT_MS,
  DEFAULT_MCP_WAIT_WINDOW_MS,
  MAX_MCP_WAIT_WINDOW_MS,
  McpJobRegistry,
} from "../src/mcp/jobs.ts";
import { createAgentMeshServer } from "../src/mcp/server.ts";
import { applyPreset } from "../src/presets.ts";
import { chatRunsFilePath, createLiveRun, finishLiveRun } from "../src/runs.ts";
import type { ChatSummary, RunRequest, RunResult } from "../src/types.ts";

type ToolHandler = (
  args: Record<string, unknown>,
  extra?: unknown,
) => Promise<{
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
}>;

function getToolHandler(server: unknown, name: string): ToolHandler {
  const registered = (
    server as { _registeredTools: Record<string, { handler: ToolHandler }> }
  )._registeredTools;
  const tool = registered[name];
  if (!tool) throw new Error(`Tool ${name} not registered`);
  return tool.handler;
}

describe("MCP auto-detach, mesh_wait, attachments, and raised timeouts", () => {
  let tempDir = "";
  let profilesFile = "";
  let runsPath = "";
  let chatsDir = "";
  let logsDir = "";
  let quotaPath = "";
  let ledgerFilePath = "";
  let prevAgentMeshSubagent: string | undefined;

  beforeEach(() => {
    prevAgentMeshSubagent = process.env.AGENT_MESH_SUBAGENT;
    delete process.env.AGENT_MESH_SUBAGENT;
    tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-jobs-"));
    profilesFile = join(tempDir, "profiles.json");
    runsPath = join(tempDir, "active-runs.json");
    chatsDir = join(tempDir, "chats");
    logsDir = join(tempDir, "logs");
    quotaPath = join(tempDir, "quota.json");
    ledgerFilePath = join(tempDir, "ledger.jsonl");
    applyPreset("antigravity-20", { profilesPath: profilesFile });
  });

  afterEach(() => {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
    if (prevAgentMeshSubagent === undefined) {
      delete process.env.AGENT_MESH_SUBAGENT;
    } else {
      process.env.AGENT_MESH_SUBAGENT = prevAgentMeshSubagent;
    }
  });

  it("ships raised 15-minute (900000ms) defaultTimeoutMs across built-in presets and profiles.example.json", () => {
    const repoRoot = join(import.meta.dir, "..");
    const files = [
      join(repoRoot, "config", "profiles.example.json"),
      join(repoRoot, "config", "presets", "antigravity-20.json"),
      join(repoRoot, "config", "presets", "antigravity-100.json"),
      join(repoRoot, "config", "presets", "opencode-ultra.json"),
    ];
    for (const file of files) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        defaultTimeoutMs?: number;
        config?: { defaultTimeoutMs?: number };
      };
      const timeout = parsed.defaultTimeoutMs ?? parsed.config?.defaultTimeoutMs;
      expect(timeout).toBe(900_000);
    }
  });

  it("blocks mesh_delegate and mesh_research inside AGENT_MESH_SUBAGENT=1 workers", async () => {
    let called = false;
    const server = createAgentMeshServer({
      profilesPath: profilesFile,
      quotaPath,
      ledgerFilePath,
      runsStore: { runsPath, chatsDir, logsDir },
      runTargetFn: async () => {
        called = true;
        throw new Error("runTargetFn should not be called inside a worker subagent");
      },
    });
    const prev = process.env.AGENT_MESH_SUBAGENT;
    process.env.AGENT_MESH_SUBAGENT = "1";
    try {
      const expected =
        "Nested agent-mesh delegation is disabled inside an agent-mesh worker subagent. Execute this task directly using local tools.";
      const delegate = getToolHandler(server, "mesh_delegate");
      const delegateRes = await delegate({
        task: "Nested",
        cwd: tempDir,
        inheritContext: false,
      });
      expect(delegateRes.isError).toBe(true);
      expect(delegateRes.content[0]?.text).toBe(expected);

      const research = getToolHandler(server, "mesh_research");
      const researchRes = await research({
        query: "Nested",
        cwd: tempDir,
        inheritContext: false,
      });
      expect(researchRes.isError).toBe(true);
      expect(researchRes.content[0]?.text).toBe(expected);
      expect(called).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.AGENT_MESH_SUBAGENT;
      else process.env.AGENT_MESH_SUBAGENT = prev;
    }
  });

  it("uses the current checker chain for every request unless explicitly overridden", async () => {
    const seen: string[] = [];
    const server = createAgentMeshServer({
      profilesPath: profilesFile, quotaPath, ledgerFilePath,
      runsStore: { runsPath, chatsDir, logsDir },
      runTargetFn: async ({ target }) => {
        seen.push(target.model!);
        return { ok: true, runner: target.runner, model: target.model, output: "OK",
          durationMs: 1, exitCode: 0, rateLimited: false, errorKind: "none" };
      },
    });
    const delegate = getToolHandler(server, "mesh_delegate");
    const args = { task: "Review", cwd: tempDir, role: "checker", runner: "codex",
      model: "old-model", variant: "high", inheritContext: false };
    const profile = JSON.parse(readFileSync(profilesFile, "utf8"));
    for (const model of ["new-model", "updated-model"]) {
      profile.roles.checker.chain = [{ runner: "codex", model, variant: "medium" }];
      writeFileSync(profilesFile, JSON.stringify(profile));
      await delegate(args);
    }
    await delegate({ ...args, overrideRole: true });
    expect(seen).toEqual(["new-model", "updated-model", "old-model"]);
  });

  it("returns fast mesh_delegate results synchronously in one call", async () => {
    const server = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: { runsPath, chatsDir, logsDir },
      quotaPath,
      ledgerFilePath,
      waitWindowMs: 250,
      runTargetFn: async (req: RunRequest): Promise<RunResult> => ({
        ok: true,
        runner: req.target.runner,
        model: req.target.model,
        output: "fast-result",
        durationMs: 12,
        exitCode: 0,
        rateLimited: false,
        errorKind: "none",
      }),
    });

    const delegate = getToolHandler(server, "mesh_delegate");
    const res = await delegate({
      task: "Quick edit",
      cwd: tempDir,
      role: "coder_routine",
      inheritContext: false,
      chatId: "chat-fast",
    });

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.status).toBe("done");
    expect(res.structuredContent?.ok).toBe(true);
    const body = JSON.parse(res.content[0]!.text) as { ok: boolean; output: string };
    expect(body.ok).toBe(true);
    expect(body.output).toBe("fast-result");
  });

  it("auto-detaches long-running mesh_delegate before MCP timeout and completes via mesh_wait", async () => {
    let releaseWork!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });

    const server = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: { runsPath, chatsDir, logsDir },
      quotaPath,
      ledgerFilePath,
      waitWindowMs: 40,
      runTargetFn: async (req: RunRequest): Promise<RunResult> => {
        req.onOutputChunk?.("working on step 1\n", "stdout");
        await gate;
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "long-running-complete",
          durationMs: 185_000,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    const delegate = getToolHandler(server, "mesh_delegate");
    const wait = getToolHandler(server, "mesh_wait");

    // 1. Initial call detaches cleanly after 40ms with status: "running"
    const initial = await delegate({
      task: "Long refactor",
      cwd: tempDir,
      role: "coder_routine",
      inheritContext: false,
      chatId: "chat-long",
    });
    expect(initial.isError).toBeUndefined();
    expect(initial.structuredContent?.status).toBe("running");
    const runId = String(initial.structuredContent?.runId ?? "");
    expect(runId).toMatch(/^run_/);
    const initialBody = JSON.parse(initial.content[0]!.text) as {
      status: string;
      runId: string;
      nextAction: string;
    };
    expect(initialBody.status).toBe("running");
    expect(initialBody.nextAction).toContain("mesh_wait");

    // 2. Foreign chat cannot mesh_wait on chat-long's runId (strict per-chat isolation)
    const denied = await wait({ runId, chatId: "chat-other", waitMs: 20 });
    expect(denied.isError).toBe(true);
    expect(denied.content[0]!.text).toContain("Run not found in this chat");

    // 3. Same chat calling mesh_wait while still running gets running again cleanly
    const stillRunning = await wait({ runId, chatId: "chat-long", waitMs: 20 });
    expect(stillRunning.isError).toBeUndefined();
    expect(stillRunning.structuredContent?.status).toBe("running");

    // 4. Finish background task -> mesh_wait returns the full completed output
    releaseWork();
    const done = await wait({ runId, chatId: "chat-long", waitMs: 500 });
    expect(done.isError).toBeUndefined();
    expect(done.structuredContent?.status).toBe("done");
    expect(done.structuredContent?.ok).toBe(true);
    const doneBody = JSON.parse(done.content[0]!.text) as { ok: boolean; output: string };
    expect(doneBody.ok).toBe(true);
    expect(doneBody.output).toBe("long-running-complete");
  });

  it("supports background: true on mesh_research and falls back to persisted LiveRunRecord in mesh_wait", async () => {
    const server = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: { runsPath, chatsDir, logsDir },
      quotaPath,
      ledgerFilePath,
      waitWindowMs: 200,
      runTargetFn: async (req: RunRequest): Promise<RunResult> => {
        await new Promise((r) => setTimeout(r, 30));
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "bg-research-findings",
          durationMs: 30,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    const research = getToolHandler(server, "mesh_research");
    const wait = getToolHandler(server, "mesh_wait");

    const started = await research({
      query: "Trace auth flow",
      cwd: tempDir,
      background: true,
      inheritContext: false,
      chatId: "chat-bg",
    });
    expect(started.structuredContent?.status).toBe("running");
    const runId = String(started.structuredContent?.runId ?? "");

    const completed = await wait({ runId, chatId: "chat-bg", waitMs: 500 });
    expect(completed.isError).toBeUndefined();
    expect(completed.content[0]!.text).toContain("bg-research-findings");

    // Persisted fallback when runId is not in memory (e.g. after server restart)
    const persisted = createLiveRun(
      {
        op: "delegate",
        role: "coder_routine",
        runner: "antigravity",
        model: "gemini-4-neon-medium",
        task: "Persisted task",
        cwd: tempDir,
        chatId: "chat-persisted",
      },
      { runsPath, chatsDir, logsDir, chatId: "chat-persisted" },
    );
    finishLiveRun(
      persisted.id,
      {
        ok: true,
        runner: "antigravity",
        model: "gemini-4-neon-medium",
        durationMs: 4200,
        fallbackUsed: false,
        output: "persisted-output",
      },
      { runsPath, chatsDir, logsDir, chatId: "chat-persisted" },
    );

    const fetched = await wait({ runId: persisted.id, chatId: "chat-persisted" });
    expect(fetched.isError).toBeUndefined();
    expect(fetched.content[0]!.text).toContain("persisted-output");

    const foreignPersisted = await wait({ runId: persisted.id, chatId: "chat-wrong" });
    expect(foreignPersisted.isError).toBe(true);
  });

  it("validates and forwards attachments through mesh_delegate and rejects missing attachments cleanly", async () => {
    const repoDir = join(tempDir, "repo");
    mkdirSync(repoDir, { recursive: true });
    const shotPath = join(repoDir, "ui.png");
    writeFileSync(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    let capturedAttachments: RunRequest["attachments"];
    const server = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: { runsPath, chatsDir, logsDir },
      quotaPath,
      ledgerFilePath,
      waitWindowMs: 250,
      runTargetFn: async (req: RunRequest): Promise<RunResult> => {
        capturedAttachments = req.attachments;
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "ok-with-image",
          durationMs: 15,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    const delegate = getToolHandler(server, "mesh_delegate");

    const okRes = await delegate({
      task: "Fix alignment shown in screenshot",
      cwd: repoDir,
      role: "ui_design",
      attachments: ["ui.png"],
      inheritContext: false,
      chatId: "chat-att",
    });
    expect(okRes.isError).toBeUndefined();
    expect(capturedAttachments).toHaveLength(1);
    expect(capturedAttachments?.[0]?.path).toBe(shotPath);
    expect(capturedAttachments?.[0]?.kind).toBe("image");

    const missingRes = await delegate({
      task: "Fix alignment",
      cwd: repoDir,
      role: "ui_design",
      attachments: ["does-not-exist.png"],
      inheritContext: false,
      chatId: "chat-att",
    });
    expect(missingRes.isError).toBe(true);
    expect(missingRes.content[0]!.text).toContain("Attachment not found");
  });

  it("exports short bounded MCP wait defaults and caps wait/waitAny cleanly", async () => {
    expect(DEFAULT_MCP_START_WAIT_MS).toBe(1_500);
    expect(DEFAULT_MCP_WAIT_WINDOW_MS).toBe(8_000);
    expect(MAX_MCP_WAIT_WINDOW_MS).toBe(15_000);

    const server = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: { runsPath, chatsDir, logsDir },
      quotaPath,
      ledgerFilePath,
    });
    const waitTool = (
      server as unknown as {
        _registeredTools: Record<
          string,
          {
            inputSchema?: {
              shape?: {
                runId?: { isOptional?: () => boolean };
                runIds?: { isOptional?: () => boolean };
                waitMs?: { safeParse?: (v: unknown) => { success: boolean } };
              };
            };
          }
        >;
      }
    )._registeredTools.mesh_wait;
    expect(waitTool?.inputSchema?.shape?.runId?.isOptional?.()).toBe(true);
    expect(waitTool?.inputSchema?.shape?.runIds?.isOptional?.()).toBe(true);
    expect(waitTool?.inputSchema?.shape?.waitMs?.safeParse?.(15_000).success).toBe(true);
    expect(waitTool?.inputSchema?.shape?.waitMs?.safeParse?.(60_000).success).toBe(true);
    expect(waitTool?.inputSchema?.shape?.waitMs?.safeParse?.(150_000).success).toBe(true);
    expect(waitTool?.inputSchema?.shape?.waitMs?.safeParse?.(150_001).success).toBe(false);

    // Older callers passing waitMs: 60000 are accepted by Zod and clamped to maxWaitWindowMs
    const clampedServer = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: { runsPath, chatsDir, logsDir },
      quotaPath,
      ledgerFilePath,
      waitWindowMs: 40,
      runTargetFn: async (req: RunRequest): Promise<RunResult> => {
        await new Promise((r) => setTimeout(r, 20));
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "clamped-ok",
          durationMs: 20,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });
    const clampedStart = await getToolHandler(clampedServer, "mesh_research")({
      query: "Quick check",
      cwd: tempDir,
      background: true,
      inheritContext: false,
      chatId: "chat-clamp",
    });
    const clampedRunId = String(clampedStart.structuredContent?.runId);
    const clampedRes = await getToolHandler(clampedServer, "mesh_wait")({
      runId: clampedRunId,
      chatId: "chat-clamp",
      waitMs: 60_000,
    });
    expect(clampedRes.isError).toBeUndefined();
    expect(clampedRes.content[0]!.text).toContain("clamped-ok");

    // Registry respects maxWaitMs clamp even when caller requests larger waitMs
    const registry = new McpJobRegistry();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    registry.start({
      runId: "run_cap",
      op: "research",
      role: "research",
      chatId: "chat-cap",
      execute: async () => {
        await gate;
        return { content: [{ type: "text", text: "done" }] };
      },
    });

    const t0 = Date.now();
    const res = await registry.wait("run_cap", { waitMs: 60_000, maxWaitMs: 35 });
    const elapsed = Date.now() - t0;
    expect(res?.done).toBe(false);
    expect(elapsed).toBeLessThan(250);

    // Repeated timed-out waits clean up listeners cleanly without leaking
    for (let i = 0; i < 5; i++) {
      const r = await registry.wait("run_cap", { waitMs: 5, maxWaitMs: 10 });
      expect(r?.done).toBe(false);
    }
    expect(
      (registry as unknown as { listeners: Map<string, Set<() => void>> }).listeners.size,
    ).toBe(0);
    release();
    const finalWait = await registry.wait("run_cap", { waitMs: 200 });
    expect(finalWait?.done).toBe(true);

    // waitAny respects waitMs deadline even when coalescing would otherwise wait 25ms more
    let releaseFast!: () => void;
    let releaseSlow!: () => void;
    registry.start({
      runId: "run_coalesce_fast",
      op: "research",
      role: "research",
      execute: async () => {
        await new Promise<void>((r) => {
          releaseFast = r;
        });
        return { content: [{ type: "text", text: "fast" }] };
      },
    });
    registry.start({
      runId: "run_coalesce_slow",
      op: "research",
      role: "research",
      execute: async () => {
        await new Promise<void>((r) => {
          releaseSlow = r;
        });
        return { content: [{ type: "text", text: "slow" }] };
      },
    });
    setTimeout(() => releaseFast(), 18);
    const tCoalesce = Date.now();
    const coalesceRes = await registry.waitAny(["run_coalesce_fast", "run_coalesce_slow"], {
      waitMs: 20,
      maxWaitMs: 20,
    });
    const coalesceElapsed = Date.now() - tCoalesce;
    expect(coalesceRes.settledRunIds).toEqual(["run_coalesce_fast"]);
    expect(coalesceRes.pendingRunIds).toEqual(["run_coalesce_slow"]);
    // Without deadline clamping, 18ms + 25ms coalesce = 43ms+; clamped stays close to 20ms.
    expect(coalesceElapsed).toBeLessThan(40);
    expect(
      (registry as unknown as { listeners: Map<string, Set<() => void>> }).listeners.size,
    ).toBe(0);
    releaseSlow();
  });

  it("fast auto-detaches slow mesh_research with default 1.5s start window without blocking parallel launches", async () => {
    let release1!: () => void;
    let release2!: () => void;
    const gate1 = new Promise<void>((r) => {
      release1 = r;
    });
    const gate2 = new Promise<void>((r) => {
      release2 = r;
    });
    let callCount = 0;

    // No waitWindowMs override: uses production DEFAULT_MCP_START_WAIT_MS (1500ms)
    const server = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: { runsPath, chatsDir, logsDir },
      quotaPath,
      ledgerFilePath,
      runTargetFn: async (req: RunRequest): Promise<RunResult> => {
        const idx = ++callCount;
        await (idx === 1 ? gate1 : gate2);
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: `parallel-result-${idx}`,
          durationMs: 25,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    const research = getToolHandler(server, "mesh_research");
    const wait = getToolHandler(server, "mesh_wait");

    const startedAt = Date.now();
    const [r1, r2] = await Promise.all([
      research({
        query: "Slow area 1",
        cwd: tempDir,
        inheritContext: false,
        chatId: "chat-fast-detach",
      }),
      research({
        query: "Slow area 2",
        cwd: tempDir,
        inheritContext: false,
        chatId: "chat-fast-detach",
      }),
    ]);
    const launchElapsed = Date.now() - startedAt;

    expect(r1.structuredContent?.status).toBe("running");
    expect(r2.structuredContent?.status).toBe("running");
    // Both detached around ~1.5s in parallel, nowhere near 150s
    expect(launchElapsed).toBeGreaterThanOrEqual(1_400);
    expect(launchElapsed).toBeLessThan(3_000);

    release1();
    release2();
    const done = await wait({
      runIds: [String(r1.structuredContent?.runId), String(r2.structuredContent?.runId)],
      chatId: "chat-fast-detach",
      waitMs: 500,
    });
    expect(done.isError).toBeUndefined();
    expect(done.structuredContent?.status).toBe("done");
    const body = JSON.parse(done.content[0]!.text) as {
      completed: Array<{ runId: string; output: string }>;
      running: unknown[];
    };
    expect(body.completed).toHaveLength(2);
    expect(body.running).toHaveLength(0);
  });

  it("supports batch mesh_wait(runIds) with immediate settled return, waitAny wake-up, and strict chatId isolation", async () => {
    const gates = new Map<string, () => void>();
    const server = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: { runsPath, chatsDir, logsDir },
      quotaPath,
      ledgerFilePath,
      waitWindowMs: 40,
      runTargetFn: async (req: RunRequest): Promise<RunResult> => {
        const key = req.prompt.includes("TASK_A")
          ? "A"
          : req.prompt.includes("TASK_B")
            ? "B"
            : "FOREIGN";
        await new Promise<void>((resolve) => {
          gates.set(key, resolve);
        });
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: `RESULT_${key}`,
          durationMs: 20,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    const delegate = getToolHandler(server, "mesh_delegate");
    const wait = getToolHandler(server, "mesh_wait");

    // Validation error when neither runId nor runIds is passed
    const missingArg = await wait({ chatId: "chat-batch" });
    expect(missingArg.isError).toBe(true);

    // Launch two runs in chat-batch and one run in chat-foreign in background
    const startA = await delegate({
      task: "TASK_A",
      cwd: tempDir,
      background: true,
      inheritContext: false,
      chatId: "chat-batch",
    });
    const startB = await delegate({
      task: "TASK_B",
      cwd: tempDir,
      background: true,
      inheritContext: false,
      chatId: "chat-batch",
    });
    const startForeign = await delegate({
      task: "TASK_FOREIGN",
      cwd: tempDir,
      background: true,
      inheritContext: false,
      chatId: "chat-foreign",
    });

    const runIdA = String(startA.structuredContent?.runId);
    const runIdB = String(startB.structuredContent?.runId);
    const runIdForeign = String(startForeign.structuredContent?.runId);

    // All-foreign batch returns isError: true without leaking
    const allForeign = await wait({
      runIds: [runIdForeign],
      chatId: "chat-batch",
      waitMs: 100,
    });
    expect(allForeign.isError).toBe(true);
    expect(allForeign.content[0]!.text).toContain("Run not found in this chat");

    // Release TASK_A after 35ms while TASK_B stays pending; waitAny wakes up early (~35ms, not 1500ms)
    setTimeout(() => gates.get("A")?.(), 35);
    const t0 = Date.now();
    const batch1 = await wait({
      runIds: [runIdA, runIdB, runIdForeign],
      chatId: "chat-batch",
      waitMs: 1_500,
    });
    const wakeElapsed = Date.now() - t0;
    expect(batch1.isError).toBeUndefined();
    expect(wakeElapsed).toBeLessThan(600);
    const body1 = JSON.parse(batch1.content[0]!.text) as {
      status: string;
      completed: Array<{ runId: string; ok: boolean; output: string }>;
      running: Array<{ runId: string; role: string; elapsedMs: number }>;
      notFound?: string[];
      nextAction?: string;
    };
    expect(body1.status).toBe("running");
    expect(body1.completed.map((c) => c.runId)).toEqual([runIdA]);
    expect(body1.completed[0]?.ok).toBe(true);
    expect(body1.completed[0]?.output).toContain("RESULT_A");
    expect(body1.running.map((r) => r.runId)).toEqual([runIdB]);
    expect(body1.notFound).toEqual([runIdForeign]);
    expect(body1.nextAction).toContain(runIdB);

    // Calling mesh_wait again with already-settled runIdA + running runIdB returns IMMEDIATELY (0ms wait)
    const tImmediate = Date.now();
    const batchImmediate = await wait({
      runIds: [runIdA, runIdB],
      chatId: "chat-batch",
      waitMs: 2_000,
    });
    expect(Date.now() - tImmediate).toBeLessThan(100);
    const bodyImmediate = JSON.parse(batchImmediate.content[0]!.text) as {
      status: string;
      completed: Array<{ runId: string }>;
      running: Array<{ runId: string }>;
    };
    expect(bodyImmediate.status).toBe("running");
    expect(bodyImmediate.completed.map((c) => c.runId)).toEqual([runIdA]);
    expect(bodyImmediate.running.map((r) => r.runId)).toEqual([runIdB]);

    // Release TASK_B -> waiting on remaining [runIdB] completes cleanly with status "done"
    gates.get("B")?.();
    const batch2 = await wait({
      runIds: [runIdB],
      chatId: "chat-batch",
      waitMs: 500,
    });
    const body2 = JSON.parse(batch2.content[0]!.text) as {
      status: string;
      completed: Array<{ runId: string; output: string }>;
      running: unknown[];
      nextAction?: string;
    };
    expect(body2.status).toBe("done");
    expect(body2.completed.map((c) => c.runId)).toEqual([runIdB]);
    expect(body2.completed[0]?.output).toContain("RESULT_B");
    expect(body2.running).toEqual([]);
    expect(body2.nextAction).toBeUndefined();

    // Batch mesh_wait with 1 completed + 1 missing run returns terminal status "failed" (NOT "running")
    const completedPlusMissing = await wait({
      runIds: [runIdB, "run_does_not_exist"],
      chatId: "chat-batch",
      waitMs: 100,
    });
    expect(completedPlusMissing.isError).toBeUndefined();
    expect(completedPlusMissing.structuredContent?.status).toBe("failed");
    expect(completedPlusMissing.structuredContent?.ok).toBe(false);
    expect(completedPlusMissing.structuredContent?.runningCount).toBe(0);
    expect(completedPlusMissing.structuredContent?.completedCount).toBe(1);
    expect(completedPlusMissing.structuredContent?.notFound).toEqual(["run_does_not_exist"]);

    // Batch mesh_wait refreshes persisted running runs that finish in another process during waitAny
    const externalRun = createLiveRun(
      {
        op: "research",
        role: "research",
        runner: "opencode",
        model: "opencode/big-pickle",
        task: "External worker run",
        cwd: tempDir,
        chatId: "chat-batch",
      },
      { runsPath, chatsDir, logsDir, chatId: "chat-batch" },
    );
    let releaseLocal!: () => void;
    const refreshServer = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: { runsPath, chatsDir, logsDir },
      quotaPath,
      ledgerFilePath,
      waitWindowMs: 500,
      runTargetFn: async (req: RunRequest): Promise<RunResult> => {
        await new Promise<void>((r) => {
          releaseLocal = r;
        });
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: "local-finished",
          durationMs: 25,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });
    const localStart = await getToolHandler(refreshServer, "mesh_research")({
      query: "Local wait",
      cwd: tempDir,
      background: true,
      inheritContext: false,
      chatId: "chat-batch",
    });
    const localRunId = String(localStart.structuredContent?.runId);
    setTimeout(() => {
      finishLiveRun(
        externalRun.id,
        {
          ok: true,
          runner: "opencode",
          model: "opencode/big-pickle",
          durationMs: 30,
          fallbackUsed: false,
          output: "external-finished-during-wait",
        },
        { runsPath, chatsDir, logsDir, chatId: "chat-batch" },
      );
      releaseLocal();
    }, 30);
    const refreshedBatch = await getToolHandler(refreshServer, "mesh_wait")({
      runIds: [localRunId, externalRun.id],
      chatId: "chat-batch",
      waitMs: 500,
    });
    expect(refreshedBatch.structuredContent?.status).toBe("done");
    expect(refreshedBatch.structuredContent?.runningCount).toBe(0);
    expect(refreshedBatch.structuredContent?.completedCount).toBe(2);
    const refreshedBody = JSON.parse(refreshedBatch.content[0]!.text) as {
      completed: Array<{ runId: string; output: string }>;
    };
    expect(
      refreshedBody.completed.find((c) => c.runId === externalRun.id)?.output,
    ).toContain("external-finished-during-wait");

    // Clean up foreign run cleanly before afterEach removes tempDir
    gates.get("FOREIGN")?.();
    await wait({
      runId: runIdForeign,
      chatId: "chat-foreign",
      waitMs: 500,
    });
  });

  it("records monitorAt on mesh_monitor (including cross-process) and never blocks mesh_monitor on slow title sync", async () => {
    const localStore = { runsPath, chatsDir, logsDir };
    let releaseSlowFetch!: () => void;
    const slowFetchGate = new Promise<void>((resolve) => {
      releaseSlowFetch = resolve;
    });
    let fetchCalls = 0;

    const slowServer = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: localStore,
      quotaPath,
      ledgerFilePath,
      titleSyncTimeoutMs: 50,
      chatTitlesSync: {
        env: {
          ANTIGRAVITY_LS_ADDRESS: "localhost:50004",
          ANTIGRAVITY_CSRF_TOKEN: "tok",
        },
        fetchFn: async () => {
          fetchCalls += 1;
          await slowFetchGate;
          return new Response(
            JSON.stringify({
              conversations: [
                { id: "chat-monitored", annotations: { title: "Slow Host Title" } },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      },
    });

    const monitor = getToolHandler(slowServer, "mesh_monitor");
    const wait = getToolHandler(slowServer, "mesh_wait");
    const listChats = getToolHandler(slowServer, "mesh_app_list_chats");

    // 1. mesh_monitor must NOT block on slow title sync (returns quickly after ~50ms timeout)
    const t0 = Date.now();
    const monRes = await monitor({ chatId: "chat-monitored" });
    const monitorElapsed = Date.now() - t0;
    expect(monRes.isError).toBeUndefined();
    expect(monRes.structuredContent?.chatId).toBe("chat-monitored");
    expect(monitorElapsed).toBeLessThan(300);

    // 2. A second chat doing only mesh_wait has activity but NO monitorAt
    await wait({ runId: "run_missing", chatId: "chat-worker-only" });

    // 3. Subsequent non-monitor call on chat-monitored preserves its monitorAt
    await wait({ runId: "run_missing", chatId: "chat-monitored" });

    const list1 = await listChats({});
    const chats1 = list1.structuredContent?.chats as Array<
      ChatSummary & { mcpActivityAt?: number; mcpActivitySeq?: number }
    >;
    const monitored1 = chats1.find((c) => c.chatId === "chat-monitored");
    const workerOnly1 = chats1.find((c) => c.chatId === "chat-worker-only");
    expect(monitored1?.monitorAt).toBeGreaterThan(0);
    expect(workerOnly1?.monitorAt).toBeUndefined();

    // 4. Separate server instance picks up monitorAt cross-process (within 30s window)
    //    and non-monitor calls in another process NEVER overwrite .monitor.json
    const activityDir = join(tempDir, "mcp-activity");
    const recentMonitorAt = Date.now() - 15_000;
    const recentPath = chatRunsFilePath("chat-recent-monitor", activityDir).replace(
      /\.json$/,
      ".monitor.json",
    );
    writeFileSync(
      recentPath,
      JSON.stringify({ chatId: "chat-recent-monitor", monitorAt: recentMonitorAt }),
    );
    const staleMonitorAt = Date.now() - 40_000;
    const stalePath = chatRunsFilePath("chat-stale-monitor", activityDir).replace(
      /\.json$/,
      ".monitor.json",
    );
    writeFileSync(
      stalePath,
      JSON.stringify({ chatId: "chat-stale-monitor", monitorAt: staleMonitorAt }),
    );

    const peerServer = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: localStore,
      chatTitlesSync: { disableHostDiscovery: true },
    });
    // Process B calls mesh_monitor -> writes .monitor.json
    await getToolHandler(peerServer, "mesh_monitor")({ chatId: "chat-cross-mon" });
    // Process A calls non-monitor mesh_wait on the SAME chat -> must NOT erase Process B's monitorAt
    await wait({ runId: "run_missing", chatId: "chat-cross-mon" });

    const observerServer = createAgentMeshServer({
      profilesPath: profilesFile,
      runsStore: localStore,
      chatTitlesSync: { disableHostDiscovery: true },
    });
    const peerList = await getToolHandler(peerServer, "mesh_app_list_chats")({});
    const peerChats = peerList.structuredContent?.chats as ChatSummary[];
    expect(peerChats.find((c) => c.chatId === "chat-monitored")?.monitorAt).toBe(
      monitored1?.monitorAt,
    );
    expect(peerChats.find((c) => c.chatId === "chat-worker-only")?.monitorAt).toBeUndefined();
    expect(peerChats.find((c) => c.chatId === "chat-recent-monitor")?.monitorAt).toBe(
      recentMonitorAt,
    );
    expect(peerChats.find((c) => c.chatId === "chat-stale-monitor")).toBeUndefined();

    const crossMonFromPeer = peerChats.find((c) => c.chatId === "chat-cross-mon")?.monitorAt;
    expect(crossMonFromPeer).toBeGreaterThan(0);

    const observerList = await getToolHandler(observerServer, "mesh_app_list_chats")({});
    const observerChats = observerList.structuredContent?.chats as ChatSummary[];
    expect(observerChats.find((c) => c.chatId === "chat-cross-mon")?.monitorAt).toBe(
      crossMonFromPeer,
    );

    // 5. Once the slow background title sync finishes, subsequent mesh_monitor picks up the warmed title
    releaseSlowFetch();
    await new Promise((r) => setTimeout(r, 40));
    const monRes2 = await monitor({ chatId: "chat-monitored" });
    expect(monRes2.structuredContent?.chatTitle).toBe("Slow Host Title");
    expect(fetchCalls).toBeGreaterThanOrEqual(1);
  });
});
