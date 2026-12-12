import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentMeshServer } from "../src/mcp/server.ts";
import { applyPreset } from "../src/presets.ts";
import { createLiveRun, finishLiveRun } from "../src/runs.ts";
import type { RunRequest, RunResult } from "../src/types.ts";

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

  beforeEach(() => {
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
});
