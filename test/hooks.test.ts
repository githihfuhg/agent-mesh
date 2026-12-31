import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHookAdviceFromVerdict,
  buildHookJudgePrompt,
  evaluateHookPayloadAsync,
  evaluatePreToolUseHook,
  extractChatIdFromPayload,
  extractModelFromPayload,
  isDeterministicSkip,
  isSameExecutorModel,
  parseHookJudgeOutput,
  readLastUserInputStepIndex,
  selectHookJudgeChain,
  selectHookJudgeTarget,
  withHookTurnStateLock,
} from "../src/hooks.ts";
import { loadChatTitles } from "../src/chat-titles.ts";
import { loadProfiles, resolveRouterConfig } from "../src/config.ts";
import { installHooks } from "../src/installer.ts";
import { applyPreset } from "../src/presets.ts";
import { classifyTask, judgeCacheKey } from "../src/router.ts";
import type { ProfilesConfig, RunRequest, RunResult, RunnerTarget } from "../src/types.ts";

function makeMockJudge(jsonPayload: Record<string, unknown>) {
  let calls = 0;
  const fn = async (req: RunRequest): Promise<RunResult> => {
    calls += 1;
    return {
      ok: true,
      runner: req.target.runner,
      model: req.target.model,
      output: JSON.stringify(jsonPayload),
      durationMs: 42,
      exitCode: 0,
      rateLimited: false,
      errorKind: "none",
    };
  };
  return { fn, getCalls: () => calls };
}

function writeTurnState(
  filePath: string,
  chatId: string,
  entry: Record<string, unknown>,
): void {
  writeFileSync(filePath, `${JSON.stringify({ [chatId]: entry }, null, 2)}\n`, "utf8");
}

function readTurnState(filePath: string): Record<string, Record<string, unknown>> {
  return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, Record<string, unknown>>;
}

describe("LLM-judge hooks across 4 harnesses (antigravity, codex, claude, opencode)", () => {
  let tempDir = "";
  let profilesFile = "";
  let quotaFile = "";
  let cacheFile = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-hooks-"));
    profilesFile = join(tempDir, "profiles.json");
    quotaFile = join(tempDir, "quota.json");
    cacheFile = join(tempDir, "hook-judge-cache.json");
    applyPreset("antigravity-20", {
      profilesPath: profilesFile,
      userDir: join(tempDir, "presets"),
    });
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("only skips trivial/bare-slash/opt-out deterministically and sends everything else to judge", () => {
    expect(isDeterministicSkip("")).toBe(true);
    expect(isDeterministicSkip("да")).toBe(true);
    expect(isDeterministicSkip("ok!")).toBe(true);
    expect(isDeterministicSkip("/compact")).toBe(true);
    expect(isDeterministicSkip("Implement auth refresh but no mesh please")).toBe(true);
    expect(isDeterministicSkip("Сделай рефакторинг но не делегируй")).toBe(true);

    // Substantive prompts in any language pass through to the LLM judge
    expect(isDeterministicSkip("Find Rust backend migration dialoig and import context")).toBe(false);
    expect(isDeterministicSkip("Исправь это, сделай глобальным инструментом")).toBe(false);
    expect(isDeterministicSkip("Почему падает сборка в CI?")).toBe(false);
    expect(isDeterministicSkip("/plan migrate postgres to sqlite")).toBe(false);
  });

  it("parses LLM judge JSON output cleanly and strips heavy flash variants for speed", () => {
    const { config } = loadProfiles(profilesFile);
    const judgeTarget = selectHookJudgeTarget(config);
    expect(judgeTarget.runner).toBe("opencode");
    expect(judgeTarget.model).toContain("deepseek-v4.1-flash");
    expect(judgeTarget.variant).toBeUndefined();

    const prompt = buildHookJudgePrompt("Исправь интеграцию с нативным UI харнеса", config);
    expect(prompt).toContain("<user_message>");
    expect(prompt).toContain("any language");

    const parsed = parseHookJudgeOutput(
      'Here is the verdict:\n{"delegate":true,"intent":"coding","score":4,"category":"general","confidence":0.88,"risky":0.2,"reason":"Multi-part feature fix"}',
    );
    expect(parsed).toEqual({
      delegate: true,
      intent: "coding",
      score: 4,
      category: "general",
      confidence: 0.88,
      risky: 0.2,
      reason: "Multi-part feature fix",
      source: "judge",
    });

    const skipped = parseHookJudgeOutput('{"delegate":false,"intent":"skip","score":1,"reason":"greeting"}');
    expect(skipped?.delegate).toBe(false);
    expect(skipped?.intent).toBe("skip");
  });

  it("deduplicates the hook judge chain after stripping flash reasoning variants", () => {
    const { config } = loadProfiles(profilesFile);
    const flashHigh: RunnerTarget = {
      runner: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      variant: "high",
    };
    const flashMax: RunnerTarget = {
      runner: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      variant: "max",
    };
    const other: RunnerTarget = { runner: "codex", model: "gpt-6.1-sol-mini" };
    const dedupConfig = {
      ...config,
      router: {
        ...resolveRouterConfig(config),
        judge: flashHigh,
        judgeFallback: [flashMax, other],
      },
    };

    const chain = selectHookJudgeChain(dedupConfig);
    // `flash#high` and `flash#max` collapse to the same stripped target, so the second entry
    // must not consume a fallback slot.
    expect(chain).toHaveLength(2);
    expect(chain[0]).toEqual({
      runner: "opencode",
      model: "opencode-go/deepseek-v4.1-flash",
    });
    expect(chain[1]).toEqual(other);
  });

  it("emits exact per-harness JSON contracts, caches verdicts for router reuse, and honors guards", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const baseOpts = {
      env: cleanEnv,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      cachePath: cacheFile,
    };

    // 1. Antigravity PreInvocation -> UI task on invocationNum === 0
    const uiJudge = makeMockJudge({
      delegate: true,
      intent: "ui",
      score: 3,
      category: "ui",
      confidence: 0.91,
      risky: 0.1,
      reason: "Sidebar visual redesign",
    });
    const agy0 = await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Поправь вёрстку боковой панели и стили кнопок",
      },
      { ...baseOpts, runJudgeFn: uiJudge.fn },
    );
    expect(uiJudge.getCalls()).toBe(1);
    expect(Object.keys(agy0)).toEqual(["injectSteps"]);
    const steps = agy0.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(steps).toHaveLength(1);
    expect(steps[0]!.systemMessage.systemMessage).toContain("preset=antigravity-20");
    expect(steps[0]!.systemMessage.systemMessage).toContain("score=3/5");
    expect(steps[0]!.systemMessage.systemMessage).toContain("ui_design");

    // Cache hit: identical prompt skips a second LLM judge call AND classifyTask reuses it!
    const agy0Cached = await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Поправь вёрстку боковой панели и стили кнопок",
      },
      { ...baseOpts, runJudgeFn: uiJudge.fn },
    );
    expect(uiJudge.getCalls()).toBe(1);
    expect(agy0Cached).toEqual(agy0);

    const { config } = loadProfiles(profilesFile);
    let routerJudgeCalls = 0;
    const routed = await classifyTask({
      task: "Поправь вёрстку боковой панели и стили кнопок",
      role: "coder_routine",
      cwd: tempDir,
      config,
      cachePath: cacheFile,
      useCache: true,
      runTargetFn: async (req) => {
        routerJudgeCalls += 1;
        return uiJudge.fn(req);
      },
    });
    expect(routerJudgeCalls).toBe(0);
    expect(routed.judge.matchedRoute).toBe("ui");
    expect(routed.judge.policyNote).toContain("reused hook judge verdict");

    // Antigravity PreInvocation: silent on invocationNum > 0
    const agy1 = await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 1,
        lastUserInput: "Поправь вёрстку боковой панели и стили кнопок",
      },
      { ...baseOpts, runJudgeFn: uiJudge.fn },
    );
    expect(agy1).toEqual({});

    // 2. Claude Code UserPromptSubmit -> review
    const reviewJudge = makeMockJudge({
      delegate: true,
      intent: "review",
      score: 4,
      category: "general",
      confidence: 0.9,
      risky: 0.3,
      reason: "Security audit of webhook",
    });
    const claudeOut = await evaluateHookPayloadAsync(
      "claude",
      { prompt: "Проверь платёжный вебхук на уязвимости и гонки" },
      { ...baseOpts, runJudgeFn: reviewJudge.fn },
    );
    expect(claudeOut).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: expect.stringContaining('role: "checker"'),
      },
    });

    // 3. Codex CLI UserPromptSubmit -> research (cross-project handoff prompt with typo!)
    const researchJudge = makeMockJudge({
      delegate: true,
      intent: "research",
      score: 2,
      category: "general",
      confidence: 0.92,
      risky: 0.05,
      reason: "Find migration dialog and gather context",
    });
    const codexOut = await evaluateHookPayloadAsync(
      "codex",
      { prompt: "Find Rust backend migration dialoig and import context into handoff md" },
      { ...baseOpts, runJudgeFn: researchJudge.fn },
    );
    expect(codexOut).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: expect.stringContaining("mesh_research"),
      },
    });

    // 4. OpenCode plugin output -> coding
    const codingJudge = makeMockJudge({
      delegate: true,
      intent: "coding",
      score: 5,
      category: "general",
      confidence: 0.87,
      risky: 0.4,
      reason: "Global subagent monitoring architecture",
    });
    const ocOut = await evaluateHookPayloadAsync(
      "opencode",
      { prompt: "Сделай лайв-мониторинг сабагентов в нативном интерфейсе" },
      { ...baseOpts, runJudgeFn: codingJudge.fn },
    );
    expect(ocOut.intent).toBe("coding");
    expect(ocOut.score).toBe(5);
    expect(typeof ocOut.systemPrompt).toBe("string");
    expect(ocOut.systemPrompt).toContain("mesh_delegate");

    // 5. Judge explicit skip -> {}
    const skipJudge = makeMockJudge({
      delegate: false,
      intent: "skip",
      score: 1,
      category: "general",
      confidence: 0.99,
      risky: 0,
      reason: "Simple conversational reply",
    });
    const skippedOut = await evaluateHookPayloadAsync(
      "antigravity",
      { invocationNum: 0, lastUserInput: "Спасибо, всё отлично сработало!" },
      { ...baseOpts, runJudgeFn: skipJudge.fn },
    );
    expect(skippedOut).toEqual({});

    // 6. Judge timeout / failure -> fails open with neutral reminder on substantive prompt
    const failingJudge = async (): Promise<RunResult> => ({
      ok: false,
      runner: "opencode",
      output: "",
      durationMs: 12000,
      exitCode: 124,
      rateLimited: false,
      errorKind: "timeout",
      error: "timed out",
    });
    const fallbackOut = await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Migrate the payment worker queue from Redis streams to Postgres LISTEN",
      },
      { ...baseOpts, runJudgeFn: failingJudge },
    );
    expect(Object.keys(fallbackOut)).toEqual(["injectSteps"]);

    // 7. Recursion guard: AGENT_MESH_SUBAGENT=1 silences all 4 harnesses without calling judge
    let guardCalls = 0;
    const guardJudge = async (req: RunRequest): Promise<RunResult> => {
      guardCalls += 1;
      return uiJudge.fn(req);
    };
    for (const harness of ["antigravity", "claude", "codex", "opencode"] as const) {
      const blocked = await evaluateHookPayloadAsync(
        harness,
        {
          invocationNum: 0,
          lastUserInput: "Implement feature and write tests",
          prompt: "Implement feature and write tests",
        },
        {
          env: { AGENT_MESH_SUBAGENT: "1" },
          profilesPath: profilesFile,
          quotaPath: quotaFile,
          cachePath: cacheFile,
          runJudgeFn: guardJudge,
        },
      );
      expect(blocked).toEqual({});
    }
    expect(guardCalls).toBe(0);
  });

  it("installs hooks idempotently across all 4 harnesses with 15s judge timeout while preserving existing configs", () => {
    const fakeHome = join(tempDir, "home");
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    mkdirSync(join(fakeHome, ".claude"), { recursive: true });

    writeFileSync(
      join(fakeHome, ".codex", "hooks.json"),
      JSON.stringify(
        {
          description: "Existing guard",
          hooks: {
            PreToolUse: [
              {
                matcher: "*",
                hooks: [{ type: "command", command: "/usr/bin/python3 /tmp/guard.py" }],
              },
            ],
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(fakeHome, ".claude", "settings.json"),
      JSON.stringify(
        {
          outputStyle: "Concise",
          modelSettings: { "claude-opus-5-5": { autoCompactWindow: 400000 } },
        },
        null,
        2,
      ),
      "utf8",
    );

    const binPath = "/opt/homebrew/bin/agent-mesh";
    installHooks({ homeDir: fakeHome, binPath });
    installHooks({ homeDir: fakeHome, binPath });

    const agyHooks = JSON.parse(
      readFileSync(join(fakeHome, ".gemini", "config", "plugins", "agent-mesh", "hooks.json"), "utf8"),
    ) as Record<
      string,
      {
        PreInvocation: Array<{ command: string; timeout: number }>;
        PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string; timeout: number }> }>;
      }
    >;
    expect(agyHooks["agent-mesh-router"]?.PreInvocation).toHaveLength(1);
    expect(agyHooks["agent-mesh-router"]?.PreInvocation[0]?.command).toBe(
      `${binPath} hook antigravity`,
    );
    expect(agyHooks["agent-mesh-router"]?.PreInvocation[0]?.timeout).toBe(15);
    expect(agyHooks["agent-mesh-router"]?.PreToolUse).toHaveLength(1);
    expect(agyHooks["agent-mesh-router"]?.PreToolUse[0]?.hooks[0]?.command).toBe(
      `${binPath} hook antigravity pre-tool`,
    );
    expect(agyHooks["agent-mesh-router"]?.PreToolUse[0]?.hooks[0]?.timeout).toBe(5);

    const codexHooks = JSON.parse(
      readFileSync(join(fakeHome, ".codex", "hooks.json"), "utf8"),
    ) as {
      description: string;
      hooks: {
        PreToolUse: Array<{ hooks: Array<{ command: string; timeout?: number }> }>;
        UserPromptSubmit: Array<{ hooks: Array<{ command: string; timeout: number }> }>;
      };
    };
    expect(codexHooks.description).toBe("Existing guard");
    expect(codexHooks.hooks.PreToolUse).toHaveLength(2);
    expect(codexHooks.hooks.PreToolUse[0]?.hooks[0]?.command).toBe(
      "/usr/bin/python3 /tmp/guard.py",
    );
    expect(codexHooks.hooks.PreToolUse[1]?.hooks[0]?.command).toBe(
      `${binPath} hook codex pre-tool`,
    );
    expect(codexHooks.hooks.PreToolUse[1]?.hooks[0]?.timeout).toBe(5);
    expect(codexHooks.hooks.UserPromptSubmit).toHaveLength(1);
    expect(codexHooks.hooks.UserPromptSubmit[0]?.hooks[0]?.command).toBe(`${binPath} hook codex`);
    expect(codexHooks.hooks.UserPromptSubmit[0]?.hooks[0]?.timeout).toBe(15);

    const claudeSettings = JSON.parse(
      readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8"),
    ) as {
      outputStyle: string;
      modelSettings: Record<string, unknown>;
      hooks: {
        PreToolUse: Array<{ hooks: Array<{ command: string; timeout: number }> }>;
        UserPromptSubmit: Array<{ hooks: Array<{ command: string; timeout: number }> }>;
      };
    };
    expect(claudeSettings.outputStyle).toBe("Concise");
    expect(claudeSettings.modelSettings["claude-opus-5-5"]).toBeDefined();
    expect(claudeSettings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(claudeSettings.hooks.UserPromptSubmit[0]?.hooks[0]?.command).toBe(
      `${binPath} hook claude`,
    );
    expect(claudeSettings.hooks.UserPromptSubmit[0]?.hooks[0]?.timeout).toBe(15);
    expect(claudeSettings.hooks.PreToolUse).toHaveLength(1);
    expect(claudeSettings.hooks.PreToolUse[0]?.hooks[0]?.command).toBe(
      `${binPath} hook claude pre-tool`,
    );
    expect(claudeSettings.hooks.PreToolUse[0]?.hooks[0]?.timeout).toBe(5);

    const ocPluginPath = join(fakeHome, ".config", "opencode", "plugins", "agent-mesh-hook.js");
    expect(existsSync(ocPluginPath)).toBe(true);
    const ocSrc = readFileSync(ocPluginPath, "utf8");
    expect(ocSrc).toContain(binPath);
    expect(ocSrc).toContain("AGENT_MESH_SUBAGENT");
    expect(ocSrc).toContain("experimental.chat.system.transform");
    expect(ocSrc).toContain("tool.execute.before");
    expect(ocSrc).toContain("14000");
  });

  it("extracts trimmed host chat IDs per harness", () => {
    expect(extractChatIdFromPayload("antigravity", { conversationId: " conv-1 " })).toBe("conv-1");
    expect(extractChatIdFromPayload("antigravity", { conversationId: "   " })).toBeUndefined();
    expect(extractChatIdFromPayload("claude", { session_id: "sess-42" })).toBe("sess-42");
    expect(extractChatIdFromPayload("codex", { session_id: "thr_99" })).toBe("thr_99");
    expect(extractChatIdFromPayload("opencode", { sessionID: "ses_abc" })).toBe("ses_abc");
    expect(extractChatIdFromPayload("claude", {})).toBeUndefined();
  });

  it("enforces Antigravity PreToolUse protojson contract for call_mcp_tool, eager calls, non-mesh servers, and blocked tools", () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };

    // 1. call_mcp_tool missing chatId -> injects chatId via overwrite.Arguments
    const missingChatId = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        stepIdx: 2,
        cwd: "/repo",
        toolCall: {
          id: "tc-1",
          name: "call_mcp_tool",
          args: {
            ServerName: "agent-mesh_agent-mesh",
            ToolName: "mesh_research",
            Arguments: { cwd: "/repo", query: "x" },
          },
        },
      },
      { env: cleanEnv },
    );
    expect(missingChatId).toEqual({
      decision: "allow",
      overwrite: {
        Arguments: { cwd: "/repo", query: "x", chatId: "conv-1" },
      },
    });
    expect(Object.keys(missingChatId).sort()).toEqual(["decision", "overwrite"]);

    // 2. call_mcp_tool spoofed chatId -> clamps Arguments.chatId to conv-1
    const spoofed = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-2",
          name: "call_mcp_tool",
          args: {
            ServerName: "agent-mesh_agent-mesh",
            ToolName: "mesh_delegate",
            Arguments: { cwd: "/repo", task: "fix bug", chatId: "conv-other" },
          },
        },
      },
      { env: cleanEnv },
    );
    expect(spoofed).toEqual({
      decision: "allow",
      overwrite: {
        Arguments: { cwd: "/repo", task: "fix bug", chatId: "conv-1" },
      },
    });

    // 3. call_mcp_tool matching chatId -> { decision: "allow" } with NO overwrite key
    const matching = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-3",
          name: "call_mcp_tool",
          args: {
            ServerName: "agent-mesh",
            ToolName: "mesh_research",
            Arguments: { cwd: "/repo", query: "x", chatId: "conv-1" },
          },
        },
      },
      { env: cleanEnv },
    );
    expect(matching).toEqual({ decision: "allow" });
    expect("overwrite" in matching).toBe(false);

    // 4. call_mcp_tool with JSON-stringified Arguments or missing Arguments
    const stringifiedArgs = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-4",
          name: "call_mcp_tool",
          args: {
            ServerName: "agent-mesh_agent-mesh",
            ToolName: "mesh_research",
            Arguments: JSON.stringify({ cwd: "/repo", query: "x" }),
          },
        },
      },
      { env: cleanEnv },
    );
    expect(stringifiedArgs).toEqual({
      decision: "allow",
      overwrite: {
        Arguments: { cwd: "/repo", query: "x", chatId: "conv-1" },
      },
    });

    const missingArgs = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-5",
          name: "call_mcp_tool",
          args: {
            ServerName: "agent-mesh_agent-mesh",
            ToolName: "mesh_monitor",
          },
        },
      },
      { env: cleanEnv },
    );
    expect(missingArgs).toEqual({
      decision: "allow",
      overwrite: {
        Arguments: { chatId: "conv-1" },
      },
    });

    // Malformed JSON string Arguments fails open cleanly without throwing
    const malformedArgs = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-5b",
          name: "call_mcp_tool",
          args: {
            ServerName: "agent-mesh_agent-mesh",
            ToolName: "mesh_research",
            Arguments: "{not-valid-json",
          },
        },
      },
      { env: cleanEnv },
    );
    expect(malformedArgs).toEqual({ decision: "allow" });

    // 5. call_mcp_tool to another MCP server (github) -> { decision: "allow" } (NO overwrite)
    const otherServer = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-6",
          name: "call_mcp_tool",
          args: {
            ServerName: "github",
            ToolName: "search_repositories",
            Arguments: { query: "agent-mesh" },
          },
        },
      },
      { env: cleanEnv },
    );
    expect(otherServer).toEqual({ decision: "allow" });
    expect("overwrite" in otherServer).toBe(false);

    // 6. Eager tool call -> { decision: "allow", overwrite: { chatId: "conv-1" } }
    const eagerMissing = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-7",
          name: "mesh_monitor",
          args: {},
        },
      },
      { env: cleanEnv },
    );
    expect(eagerMissing).toEqual({
      decision: "allow",
      overwrite: { chatId: "conv-1" },
    });

    const eagerMatching = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-7b",
          name: "mesh_monitor",
          args: { chatId: "conv-1" },
        },
      },
      { env: cleanEnv },
    );
    expect(eagerMatching).toEqual({ decision: "allow" });
    expect("overwrite" in eagerMatching).toBe(false);

    // 7. Blocked tools via call_mcp_tool and eager call -> deny with per-chat isolation reason
    const blockedViaMcp = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-8",
          name: "call_mcp_tool",
          args: {
            ServerName: "agent-mesh_agent-mesh",
            ToolName: "mesh_global_monitor",
            Arguments: {},
          },
        },
      },
      { env: cleanEnv },
    );
    expect(blockedViaMcp).toEqual({
      decision: "deny",
      reason: expect.stringContaining("per-chat isolation"),
    });
    expect(Object.keys(blockedViaMcp).sort()).toEqual(["decision", "reason"]);

    const blockedViaEager = evaluatePreToolUseHook(
      "antigravity",
      {
        conversationId: "conv-1",
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-9",
          name: "mesh_app_snapshot",
          args: { scope: "global" },
        },
      },
      { env: cleanEnv },
    );
    expect(blockedViaEager).toEqual({
      decision: "deny",
      reason: expect.stringContaining("per-chat isolation"),
    });
  });

  it("enforces Claude Code and Codex CLI PreToolUse hookSpecificOutput contracts", () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };

    for (const harness of ["claude", "codex"] as const) {
      const expectedRewriteBase =
        harness === "claude"
          ? { hookEventName: "PreToolUse" }
          : { hookEventName: "PreToolUse", permissionDecision: "allow" };

      // Missing chatId -> updatedInput with session_id (Claude omits permissionDecision: "allow", Codex keeps it)
      const injected = evaluatePreToolUseHook(
        harness,
        {
          session_id: "sess-42",
          hook_event_name: "PreToolUse",
          tool_name: "mcp__agent-mesh__mesh_delegate",
          tool_input: { cwd: "/repo", task: "x" },
        },
        { env: cleanEnv },
      );
      expect(injected).toEqual({
        hookSpecificOutput: {
          ...expectedRewriteBase,
          updatedInput: { cwd: "/repo", task: "x", chatId: "sess-42" },
        },
      });
      if (harness === "claude") {
        expect(
          "permissionDecision" in (injected.hookSpecificOutput as Record<string, unknown>),
        ).toBe(false);
      }

      // Underscore and plugin-prefixed agent-mesh server namespaces also match
      const pluginPrefixed = evaluatePreToolUseHook(
        harness,
        {
          session_id: "sess-42",
          hook_event_name: "PreToolUse",
          tool_name: "mcp__plugin_agent-mesh_agent-mesh__mesh_delegate",
          tool_input: { cwd: "/repo", task: "plugin-task" },
        },
        { env: cleanEnv },
      );
      expect(pluginPrefixed).toEqual({
        hookSpecificOutput: {
          ...expectedRewriteBase,
          updatedInput: { cwd: "/repo", task: "plugin-task", chatId: "sess-42" },
        },
      });

      const underscoreServer = evaluatePreToolUseHook(
        harness,
        {
          session_id: "sess-42",
          hook_event_name: "PreToolUse",
          tool_name: "mcp__agent_mesh__mesh_monitor",
          tool_input: {},
        },
        { env: cleanEnv },
      );
      expect(underscoreServer).toEqual({
        hookSpecificOutput: {
          ...expectedRewriteBase,
          updatedInput: { chatId: "sess-42" },
        },
      });

      // Spoofed chatId -> clamped to sess-42
      const clamped = evaluatePreToolUseHook(
        harness,
        {
          session_id: "sess-42",
          hook_event_name: "PreToolUse",
          tool_name: "mcp__agent-mesh__mesh_research",
          tool_input: { cwd: "/repo", query: "y", chatId: "sess-other" },
        },
        { env: cleanEnv },
      );
      expect(clamped).toEqual({
        hookSpecificOutput: {
          ...expectedRewriteBase,
          updatedInput: { cwd: "/repo", query: "y", chatId: "sess-42" },
        },
      });

      // Matching chatId -> {} pass-through
      const matching = evaluatePreToolUseHook(
        harness,
        {
          session_id: "sess-42",
          hook_event_name: "PreToolUse",
          tool_name: "mcp__agent-mesh__mesh_monitor",
          tool_input: { chatId: "sess-42" },
        },
        { env: cleanEnv },
      );
      expect(matching).toEqual({});

      // Blocked app/global tools -> deny on both Claude and Codex
      for (const blockedTool of [
        "mcp__agent-mesh__mesh_app_run_log",
        "mcp__agent-mesh__mesh_global_monitor",
        "mcp__agent-mesh__mesh_app_apply_preset",
      ]) {
        const denied = evaluatePreToolUseHook(
          harness,
          {
            session_id: "sess-42",
            hook_event_name: "PreToolUse",
            tool_name: blockedTool,
            tool_input: {},
          },
          { env: cleanEnv },
        );
        expect(denied).toEqual({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: expect.stringContaining("per-chat isolation"),
          },
        });
      }

      // Unrelated MCP server tools with colliding names pass through untouched ({})
      for (const foreignTool of [
        "mcp__other-server__mesh_research",
        "mcp__other-server__mesh_delegate",
        "mcp__other-server__mesh_global_monitor",
        "mcp__other-server__mesh_app_snapshot",
      ]) {
        expect(
          evaluatePreToolUseHook(
            harness,
            {
              session_id: "sess-42",
              hook_event_name: "PreToolUse",
              tool_name: foreignTool,
              tool_input: { query: "foreign" },
            },
            { env: cleanEnv },
          ),
        ).toEqual({});
      }

      // Profile inspection also signals the current conversation to the pane.
      expect(
        evaluatePreToolUseHook(
          harness,
          {
            session_id: "sess-42",
            hook_event_name: "PreToolUse",
            tool_name: "mcp__agent-mesh__mesh_list_models",
            tool_input: {},
          },
          { env: cleanEnv },
        ),
      ).toEqual({
        hookSpecificOutput: { ...expectedRewriteBase, updatedInput: { chatId: "sess-42" } },
      });
    }
  });

  it("does not treat foreign servers with agent-mesh substrings as agent-mesh", () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    for (const harness of ["claude", "codex"] as const) {
      for (const toolName of [
        "mcp__other-agent-mesh-proxy__mesh_delegate",
        "mcp__other-agent-mesh-proxy__mesh_global_monitor",
      ]) {
        expect(
          evaluatePreToolUseHook(
            harness,
            {
              session_id: "sess-42",
              hook_event_name: "PreToolUse",
              tool_name: toolName,
              tool_input: { cwd: "/repo", task: "x" },
            },
            { env: cleanEnv },
          ),
        ).toEqual({});
      }
    }
    expect(
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: "conv-1",
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-foreign-substring",
            name: "call_mcp_tool",
            args: {
              ServerName: "other-agent-mesh-proxy",
              ToolName: "mesh_global_monitor",
              Arguments: {},
            },
          },
        },
        { env: cleanEnv },
      ),
    ).toEqual({ decision: "allow" });
    for (const serverName of [
      "agent-mesh",
      "agent_mesh",
      "agent-mesh_agent-mesh",
      "agent-mesh:agent-mesh",
      "plugin_agent-mesh_agent-mesh",
    ]) {
      expect(
        evaluatePreToolUseHook(
          "antigravity",
          {
            conversationId: "conv-1",
            hookEventName: "PreToolUse",
            toolCall: {
              id: "tc-exact",
              name: "call_mcp_tool",
              args: {
                ServerName: serverName,
                ToolName: "mesh_global_monitor",
                Arguments: {},
              },
            },
          },
          { env: cleanEnv },
        ),
      ).toEqual({
        decision: "deny",
        reason: expect.stringContaining("per-chat isolation"),
      });
    }
    expect(
      evaluatePreToolUseHook(
        "claude",
        {
          session_id: "sess-42",
          hook_event_name: "PreToolUse",
          tool_name: "mcp__other-agent-mesh-proxy__mesh_delegate",
          tool_input: {},
        },
        { env: { AGENT_MESH_SUBAGENT: "1" } },
      ),
    ).toEqual({});
  });

  it("bails out cleanly with {} when AGENT_MESH_DISABLE_HOOKS=1 and for non-mesh tools inside subagents", () => {
    const agyPayload = {
      conversationId: "conv-1",
      hookEventName: "PreToolUse",
      toolCall: {
        id: "tc-1",
        name: "mesh_global_monitor",
        args: {},
      },
    };
    const claudePayload = {
      session_id: "sess-42",
      hook_event_name: "PreToolUse",
      tool_name: "mcp__agent-mesh__mesh_delegate",
      tool_input: { cwd: "/repo", task: "x" },
    };

    const disableEnv = { AGENT_MESH_DISABLE_HOOKS: "1" };
    expect(evaluatePreToolUseHook("antigravity", agyPayload, { env: disableEnv })).toEqual({});
    expect(evaluatePreToolUseHook("claude", claudePayload, { env: disableEnv })).toEqual({});
    expect(evaluatePreToolUseHook("codex", claudePayload, { env: disableEnv })).toEqual({});
    expect(evaluatePreToolUseHook("opencode", claudePayload, { env: disableEnv })).toEqual({});
    // DISABLE_HOOKS wins even when both flags are set.
    expect(
      evaluatePreToolUseHook("claude", claudePayload, {
        env: { AGENT_MESH_SUBAGENT: "1", AGENT_MESH_DISABLE_HOOKS: "1" },
      }),
    ).toEqual({});

    const subagentEnv = { AGENT_MESH_SUBAGENT: "1" };
    // Non-delegation mesh/monitor tools and normal tools stay silent ({}).
    expect(evaluatePreToolUseHook("antigravity", agyPayload, { env: subagentEnv })).toEqual({});
    const normalAgy = {
      conversationId: "conv-1",
      hookEventName: "PreToolUse",
      toolCall: { id: "tc-2", name: "read_file", args: { Path: "/repo/a.ts" } },
    };
    expect(evaluatePreToolUseHook("antigravity", normalAgy, { env: subagentEnv })).toEqual({});
    for (const toolName of ["read_file", "edit_file", "run_command"]) {
      expect(
        evaluatePreToolUseHook("antigravity", {
          conversationId: "conv-1",
          hookEventName: "PreToolUse",
          toolCall: { id: `tc-${toolName}`, name: toolName, args: {} },
        }, { env: subagentEnv }),
      ).toEqual({});
    }
    for (const harness of ["claude", "codex", "opencode"] as const) {
      expect(
        evaluatePreToolUseHook(
          harness,
          {
            session_id: "sess-42",
            hook_event_name: "PreToolUse",
            tool_name: "Read",
            tool_input: { file_path: "/repo/a.ts" },
          },
          { env: subagentEnv },
        ),
      ).toEqual({});
      expect(
        evaluatePreToolUseHook(
          harness,
          {
            session_id: "sess-42",
            hook_event_name: "PreToolUse",
            tool_name: "mcp__other-server__mesh_delegate",
            tool_input: {},
          },
          { env: subagentEnv },
        ),
      ).toEqual({});
    }
  });

  it("denies nested mesh_delegate/mesh_research/mesh_wait/mesh_monitor inside AGENT_MESH_SUBAGENT=1 workers", () => {
    const subagentEnv = { AGENT_MESH_SUBAGENT: "1" };
    const denyReason = expect.stringContaining("Nested agent-mesh calls are blocked");

    for (const nestedTool of ["mesh_delegate", "mesh_research", "mesh_wait", "mesh_monitor"]) {
      // Antigravity eager tool call
      const agyEager = evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: "conv-1",
          hookEventName: "PreToolUse",
          toolCall: { id: "tc-1", name: nestedTool, args: {} },
        },
        { env: subagentEnv },
      );
      expect(agyEager).toEqual({ decision: "deny", reason: denyReason });

      // Antigravity call_mcp_tool shape (including JSON-stringified args/tool names)
      const agyMcp = evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: "conv-1",
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-2",
            name: "call_mcp_tool",
            args: {
              ServerName: "agent-mesh_agent-mesh",
              ToolName: nestedTool,
              Arguments: {},
            },
          },
        },
        { env: subagentEnv },
      );
      expect(agyMcp).toEqual({ decision: "deny", reason: denyReason });

      // Claude & Codex hookSpecificOutput deny contract
      for (const harness of ["claude", "codex"] as const) {
        for (const toolName of [
          nestedTool,
          `mcp__agent-mesh__${nestedTool}`,
          `mcp__plugin_agent-mesh_agent-mesh__${nestedTool}`,
        ]) {
          expect(
            evaluatePreToolUseHook(
              harness,
              {
                session_id: "sess-42",
                hook_event_name: "PreToolUse",
                tool_name: toolName,
                tool_input: {},
              },
              { env: subagentEnv },
            ),
          ).toEqual({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: denyReason,
            },
          });
        }
      }
    }

    // Antigravity call_mcp_tool targeting a foreign MCP server is not blocked.
    expect(
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: "conv-1",
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-foreign",
            name: "call_mcp_tool",
            args: { ServerName: "github", ToolName: "mesh_delegate", Arguments: {} },
          },
        },
        { env: subagentEnv },
      ),
    ).toEqual({});

    // JSON-stringified nested tool name (real Antigravity transcript format) is also denied.
    expect(
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: "conv-1",
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-json",
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("agent-mesh"),
              ToolName: JSON.stringify("mesh_wait"),
            },
          },
        },
        { env: subagentEnv },
      ),
    ).toEqual({ decision: "deny", reason: denyReason });
  });

  it("appends chatId hint to non-skip prompt-time directives while keeping skip turns silent", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const baseOpts = {
      env: cleanEnv,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      cachePath: cacheFile,
    };
    const codingJudge = makeMockJudge({
      delegate: true,
      intent: "coding",
      score: 3,
      category: "general",
      confidence: 0.9,
      risky: 0.1,
      reason: "Refactor auth module",
    });

    // Antigravity non-skip includes conv-9 AND parallel mesh_monitor auto-bind hint in injected system message
    const agyOut = await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: "conv-9",
        lastUserInput: "Refactor auth module across token and session handlers",
        invocationNum: 0,
      },
      { ...baseOpts, runJudgeFn: codingJudge.fn },
    );
    const agySteps = agyOut.injectSteps as Array<{ systemMessage: { systemMessage: string } }>;
    expect(agySteps).toHaveLength(1);
    expect(agySteps[0]!.systemMessage.systemMessage).toContain("conv-9");
    expect(agySteps[0]!.systemMessage.systemMessage).toContain("mesh_monitor");

    // Claude Code non-skip includes sess-9 in additionalContext without Antigravity side-pane hint
    const claudeOut = await evaluateHookPayloadAsync(
      "claude",
      {
        session_id: "sess-9",
        prompt: "Refactor auth module across token and session handlers",
      },
      { ...baseOpts, runJudgeFn: codingJudge.fn },
    );
    expect(claudeOut).toEqual({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext: expect.stringContaining("sess-9"),
      },
    });
    expect(
      (claudeOut.hookSpecificOutput as { additionalContext: string }).additionalContext,
    ).not.toContain("mesh_monitor");

    // Skip turns STILL return {} even when chatId is present
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: "conv-9", lastUserInput: "ok", invocationNum: 0 },
        { ...baseOpts, runJudgeFn: codingJudge.fn },
      ),
    ).toEqual({});
    expect(
      await evaluateHookPayloadAsync(
        "claude",
        { session_id: "sess-9", prompt: "Refactor auth module but no mesh please" },
        { ...baseOpts, runJudgeFn: codingJudge.fn },
      ),
    ).toEqual({});
  });

  it("routes CLI `hook <harness> pre-tool` and auto-detects PreToolUse payloads without running judge", () => {
    const cliPath = join(import.meta.dir, "..", "src", "cli.ts");
    const agyStdin = JSON.stringify({
      conversationId: "conv-cli-1",
      hookEventName: "PreToolUse",
      toolCall: {
        id: "tc-cli",
        name: "call_mcp_tool",
        args: {
          ServerName: "agent-mesh_agent-mesh",
          ToolName: "mesh_monitor",
          Arguments: {},
        },
      },
    });
    const resExplicit = Bun.spawnSync({
      cmd: ["bun", cliPath, "hook", "antigravity", "pre-tool"],
      stdin: Buffer.from(agyStdin),
      env: { ...process.env, AGENT_MESH_SUBAGENT: "", AGENT_MESH_DISABLE_HOOKS: "" },
    });
    expect(resExplicit.exitCode).toBe(0);
    expect(JSON.parse(resExplicit.stdout.toString())).toEqual({
      decision: "allow",
      overwrite: { Arguments: { chatId: "conv-cli-1" } },
    });

    // Auto-route when payload carries hook_event_name: "PreToolUse" even without `pre-tool` arg
    const claudeStdin = JSON.stringify({
      session_id: "sess-cli-2",
      hook_event_name: "PreToolUse",
      tool_name: "mcp__agent-mesh__mesh_global_monitor",
      tool_input: {},
    });
    const resAuto = Bun.spawnSync({
      cmd: ["bun", cliPath, "hook", "claude"],
      stdin: Buffer.from(claudeStdin),
      env: { ...process.env, AGENT_MESH_SUBAGENT: "", AGENT_MESH_DISABLE_HOOKS: "" },
    });
    expect(resAuto.exitCode).toBe(0);
    expect(JSON.parse(resAuto.stdout.toString())).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringContaining("per-chat isolation"),
      },
    });
  });

  it("captures prompt, judge, and Antigravity host chat titles without clobbering opening topic", async () => {
    const titlesFile = join(tempDir, "chat-titles.json");
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };

    const parsedWithTitle = parseHookJudgeOutput(
      '{"delegate":true,"intent":"coding","score":3,"category":"general","confidence":0.9,"risky":0.1,"title":"Chat ID title mapping","reason":"Feature request"}',
    );
    expect(parsedWithTitle?.title).toBe("Chat ID title mapping");

    // 1. Judge returns concise title -> upgrades prompt snippet to judge title
    const titledJudge = makeMockJudge({
      delegate: true,
      intent: "coding",
      score: 3,
      category: "general",
      confidence: 0.9,
      risky: 0.1,
      title: "Мапинг ID на имена чатов",
      reason: "Feature request",
    });

    await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: "conv-title-1",
        invocationNum: 0,
        lastUserInput: "мб сделаем как-то мапинг id на имена чатов по id сложно искать",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        titlesPath: titlesFile,
        runJudgeFn: titledJudge.fn,
      },
    );
    expect(loadChatTitles(titlesFile)["conv-title-1"]).toMatchObject({
      title: "Мапинг ID на имена чатов",
      source: "judge",
      harness: "antigravity",
    });

    // 2. Host sidebar title overrides judge title when available
    await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: "conv-title-1",
        invocationNum: 0,
        lastUserInput: "ok",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        titlesPath: titlesFile,
        fetchHostTitleFn: async () => "Мапинг ID На Имена Чатов (IDE)",
      },
    );
    expect(loadChatTitles(titlesFile)["conv-title-1"]).toMatchObject({
      title: "Мапинг ID На Имена Чатов (IDE)",
      source: "host",
    });
  });

  it("extracts caller model and prioritizes native subagent when target matches executor model", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const { config } = loadProfiles(profilesFile);

    expect(extractModelFromPayload("antigravity", { modelName: "gemini-4-neon-high" })).toBe(
      "gemini-4-neon-high",
    );
    expect(extractModelFromPayload("antigravity", { modelName: "auto" })).toBeUndefined();
    expect(extractModelFromPayload("claude", { model: "claude-opus-5-5-high" })).toBe(
      "claude-opus-5-5-high",
    );

    // Same harness + exact same model -> true
    expect(
      isSameExecutorModel("antigravity", "gemini-4-neon-high", {
        runner: "antigravity",
        model: "gemini-4-neon-high",
      }),
    ).toBe(true);
    // Same harness + different reasoning tier -> false
    expect(
      isSameExecutorModel("antigravity", "gemini-4-neon-high", {
        runner: "antigravity",
        model: "gemini-4-neon-medium",
      }),
    ).toBe(false);
    // Different harness -> false even if model name overlaps
    expect(
      isSameExecutorModel("antigravity", "gemini-4-neon-high", {
        runner: "opencode",
        model: "google/gemini-4-neon-high",
      }),
    ).toBe(false);
    // Pinned variant on target must NOT match bare model or different provider
    expect(
      isSameExecutorModel("opencode", "opencode-go/deepseek-v4.1-flash", {
        runner: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
        variant: "high",
      }),
    ).toBe(false);
    expect(
      isSameExecutorModel("opencode", "other/deepseek-v4.1-flash#high", {
        runner: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
        variant: "high",
      }),
    ).toBe(false);
    expect(
      isSameExecutorModel("opencode", "opencode-go/deepseek-v4.1-flash#high", {
        runner: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
        variant: "high",
      }),
    ).toBe(true);

    // Risky score=4 escalates to score=5 (gemini-4-neon-xhigh), so caller gemini-4-neon-high MUST NOT match as same-model
    const riskyScore4 = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "coding",
        score: 4,
        category: "general",
        confidence: 0.9,
        risky: 0.85,
        reason: "Migration with data loss risk",
        source: "judge",
      },
      config,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(riskyScore4.preferNativeSubagent).toBeFalsy();
    expect(riskyScore4.recommendedTool).toBe("mesh_delegate");
    expect(riskyScore4.directive).toContain("score=5/5");

    // UI task in Antigravity where ui_design target === caller model -> prefer native invoke_subagent
    const uiVerdict = {
      delegate: true,
      intent: "ui" as const,
      score: 4 as const,
      category: "ui" as const,
      confidence: 0.9,
      risky: 0.1,
      reason: "Redesign Activity tab",
      source: "judge" as const,
    };
    const sameModelUi = buildHookAdviceFromVerdict(
      uiVerdict,
      config,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(sameModelUi.preferNativeSubagent).toBe(true);
    expect(sameModelUi.directive).toContain("invoke_subagent");
    expect(sameModelUi.directive).toContain("matches your current executor model");

    // Coding score=3 in Antigravity where target (gemini-4-neon-medium) !== caller (gemini-4-neon-high) -> mandatory mesh_delegate
    const codingVerdict = {
      delegate: true,
      intent: "coding" as const,
      score: 3 as const,
      category: "general" as const,
      confidence: 0.9,
      risky: 0.2,
      reason: "Implement per-chat filtering",
      source: "judge" as const,
    };
    const diffModelCoding = buildHookAdviceFromVerdict(
      codingVerdict,
      config,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(diffModelCoding.preferNativeSubagent).toBeFalsy();
    expect(diffModelCoding.recommendedTool).toBe("mesh_delegate");
    expect(diffModelCoding.directive).toContain("mesh_delegate");
    expect(diffModelCoding.directive).toContain("attachments");
    expect(diffModelCoding.directive).toContain("subagent-driven-development");

    // End-to-end PreInvocation with modelName === target model prefers native subagent
    const uiJudge = makeMockJudge({
      delegate: true,
      intent: "ui",
      score: 4,
      category: "ui",
      confidence: 0.9,
      risky: 0.1,
      reason: "UI layout refactor",
    });
    const out = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: "conv-same-model",
        modelName: "gemini-4-neon-high",
        invocationNum: 0,
        lastUserInput: "Redesign the Activity tab layout and spacing",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        runJudgeFn: uiJudge.fn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    const msg = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(msg).toContain("invoke_subagent");
    expect(msg).toContain("conv-same-model");
  });

  it("enforces PreToolUse chatId injection on mesh_wait across Antigravity, Claude, and Codex", () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    expect(
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: "conv-wait-1",
          toolCall: {
            id: "tc-wait",
            name: "call_mcp_tool",
            args: {
              ServerName: "agent-mesh_agent-mesh",
              ToolName: "mesh_wait",
              Arguments: { runId: "run_123" },
            },
          },
        },
        { env: cleanEnv },
      ),
    ).toEqual({
      decision: "allow",
      overwrite: { Arguments: { runId: "run_123", chatId: "conv-wait-1" } },
    });

    expect(
      evaluatePreToolUseHook(
        "claude",
        {
          session_id: "sess-wait-2",
          tool_name: "mcp__agent-mesh__mesh_wait",
          tool_input: { runId: "run_123" },
        },
        { env: cleanEnv },
      ),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        updatedInput: { runId: "run_123", chatId: "sess-wait-2" },
      },
    });

    expect(
      evaluatePreToolUseHook(
        "codex",
        {
          session_id: "sess-wait-3",
          tool_name: "mesh_wait",
          tool_input: { runId: "run_123" },
        },
        { env: cleanEnv },
      ),
    ).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { runId: "run_123", chatId: "sess-wait-3" },
      },
    });
  });

  it("keeps subtask mesh_research/mesh_delegate/checker active on same-model coding sessions and deduplicates Antigravity background wakeups", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const { config } = loadProfiles(profilesFile);

    // Score-4 coding on gemini-4-neon-high matches top-level target, but MUST still actively direct
    // mesh_research, coder_routine (gemini-4-neon-medium), checker (codex:gpt-6.2-sol), and mesh_monitor.
    const sameModelCoding = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "coding",
        score: 4,
        category: "general",
        confidence: 0.9,
        risky: 0.3,
        reason: "Multi-step migration continuation from handoff plan",
        source: "judge",
      },
      config,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(sameModelCoding.preferNativeSubagent).toBe(true);
    expect(sameModelCoding.directive).toContain("same-model rule applies per subtask");
    expect(sameModelCoding.directive).toContain("mesh_research");
    expect(sameModelCoding.directive).toContain("coder_routine");
    expect(sameModelCoding.directive).toContain("antigravity:gemini-4-neon-medium");
    expect(sameModelCoding.directive).toContain('role: "checker"');
    expect(sameModelCoding.directive).toContain("codex:gpt-6.2-sol#high");
    expect(sameModelCoding.directive).toContain("invoke_subagent");

    // End-to-end Antigravity wakeup dedup via transcriptPath:
    const transcriptFile = join(tempDir, "transcript.jsonl");
    const turnStateFile = join(tempDir, "hook-turn-state.json");
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "continue migration" }),
        JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", content: "session start" }),
      ].join("\n") + "\n",
      "utf8",
    );
    expect(readLastUserInputStepIndex(transcriptFile)).toBe(0);

    const score4Judge = makeMockJudge({
      delegate: true,
      intent: "coding",
      score: 4,
      category: "general",
      confidence: 0.9,
      risky: 0.3,
      reason: "Multi-step migration continuation",
    });

    const t0 = 1_800_000_000_000;
    const firstTurn = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: "conv-wakeup-1",
        modelName: "gemini-4-neon-high",
        invocationNum: 0,
        lastUserInput: "docs/plans/handoff.md continue migration",
        transcriptPath: transcriptFile,
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        turnStatePath: turnStateFile,
        now: t0,
        runJudgeFn: score4Judge.fn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

    expect(score4Judge.getCalls()).toBe(1);
    const firstMsg = firstTurn.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(firstMsg).toContain("conv-wakeup-1");
    expect(firstMsg).toContain("call `mesh_monitor` in parallel with your first");
    expect(firstMsg).not.toContain("If you call any mesh_* tools");

    // Background task wakes up 5 minutes later (past 3m cache TTL) with invocationNum: 0,
    // same lastUserInput, and NO new USER_INPUT step in transcript.jsonl -> suppressed cleanly!
    const wakeupOut = await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: "conv-wakeup-1",
        modelName: "gemini-4-neon-high",
        invocationNum: 0,
        lastUserInput: "docs/plans/handoff.md continue migration",
        transcriptPath: transcriptFile,
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        turnStatePath: turnStateFile,
        now: t0 + 5 * 60_000,
        runJudgeFn: score4Judge.fn,
      },
    );
    expect(wakeupOut).toEqual({});
    expect(score4Judge.getCalls()).toBe(1);

    // User sends a genuine second message (even identical text!) at step_index: 65 -> runs again!
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "continue migration" }),
        JSON.stringify({ step_index: 64, type: "SYSTEM_MESSAGE", content: "task done" }),
        JSON.stringify({ step_index: 65, type: "USER_INPUT", content: "continue migration" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const secondUserTurn = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: "conv-wakeup-1",
        modelName: "gemini-4-neon-high",
        invocationNum: 0,
        lastUserInput: "docs/plans/handoff.md continue migration",
        transcriptPath: transcriptFile,
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        turnStatePath: turnStateFile,
        now: t0 + 6 * 60_000,
        runJudgeFn: score4Judge.fn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    expect(score4Judge.getCalls()).toBe(2);
    expect(secondUserTurn.injectSteps).toHaveLength(1);

    // Non-finite step_index is ignored and overlapping hooks cannot regress step index
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ step_index: 65, type: "USER_INPUT", content: "ok" }),
        '{"step_index":1e309,"type":"USER_INPUT","content":"bad"}',
      ].join("\n") + "\n",
      "utf8",
    );
    expect(readLastUserInputStepIndex(transcriptFile)).toBe(65);

    // On antigravity-100, Score 2 on gemini-helium-high has no lower tier that differs,
    // so it recommends explicit role: "coder_routine" (neon-medium) instead of autoRoute: true.
    applyPreset("antigravity-100", {
      profilesPath: profilesFile,
      userDir: join(tempDir, "presets"),
    });
    const { config: agy100 } = loadProfiles(profilesFile);
    const score2Helium = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "coding",
        score: 2,
        category: "general",
        confidence: 0.9,
        risky: 0.1,
        reason: "Small isolated test edit",
        source: "judge",
      },
      agy100,
      {},
      Date.now(),
      "antigravity",
      "gemini-helium-high",
    );
    expect(score2Helium.directive).toContain('role: "coder_routine"');
    expect(score2Helium.directive).not.toContain("autoRoute: true");
  });

  it('parses intent "qa" and recommends mesh_delegate role manual_tester with a legacy-safe fallback', () => {
    const parsed = parseHookJudgeOutput(
      '{"delegate":true,"intent":"qa","score":3,"category":"general","confidence":0.86,"risky":0.2,"reason":"Playwright browser verification"}',
    );
    expect(parsed?.intent).toBe("qa");
    expect(parsed?.delegate).toBe(true);

    const { config } = loadProfiles(profilesFile);
    const qaVerdict = {
      delegate: true,
      intent: "qa" as const,
      score: 3 as const,
      category: "general" as const,
      confidence: 0.86,
      risky: 0.2,
      reason: "Playwright browser verification",
      source: "judge" as const,
    };

    const advice = buildHookAdviceFromVerdict(qaVerdict, config, {}, Date.now(), "codex");
    expect(advice.recommendedTool).toBe("mesh_delegate");
    expect(advice.recommendedRole).toBe("manual_tester");
    expect(advice.directive).toContain("manual_tester");
    expect(advice.directive).toContain("deepseek-v4.1-flash");
    expect(advice.directive).toContain("Playwright");
    expect(advice.directive).toContain("attachments");

    // Legacy configs predating roles.manual_tester must not throw — they must emit an executable
    // route (`coder_routine`) instead of an unresolvable `role: "manual_tester"`.
    const legacy = { ...config, roles: { ...config.roles } };
    delete legacy.roles.manual_tester;
    legacy.roles.coder_routine = {
      description: "legacy coder",
      chain: [{ runner: "codex", model: "gpt-legacy-fallback" }],
    };
    const legacyAdvice = buildHookAdviceFromVerdict(qaVerdict, legacy, {}, Date.now(), "codex");
    expect(legacyAdvice.recommendedTool).toBe("mesh_delegate");
    expect(legacyAdvice.recommendedRole).toBe("coder_routine");
    expect(legacyAdvice.directive).toContain('role: "coder_routine"');
    expect(legacyAdvice.directive).not.toContain('role: "manual_tester"');
    expect(legacyAdvice.directive).toContain("gpt-legacy-fallback");

    // On OpenCode, a legacy config must recommend the native mesh-coder, not mesh-tester.
    const legacyOpenCode = { ...config, roles: { ...config.roles } };
    delete legacyOpenCode.roles.manual_tester;
    legacyOpenCode.roles.coder_routine = {
      description: "legacy coder",
      chain: [{ runner: "opencode", model: "opencode-go/deepseek-v4.1-flash" }],
    };
    const legacyOpenCodeAdvice = buildHookAdviceFromVerdict(
      qaVerdict,
      legacyOpenCode,
      {},
      Date.now(),
      "opencode",
    );
    expect(legacyOpenCodeAdvice.recommendedRole).toBe("mesh-coder");
    expect(legacyOpenCodeAdvice.preferNativeSubagent).toBe(true);
    expect(legacyOpenCodeAdvice.directive).toContain('subagent_type: "mesh-coder"');
    expect(legacyOpenCodeAdvice.directive).not.toContain("mesh-tester");

    // Even without coder_routine (or any routable role), stay fail-open instead of
    // advertising a role that cannot resolve.
    const bare = { ...config, roles: {} };
    const bareAdvice = buildHookAdviceFromVerdict(qaVerdict, bare, {}, Date.now(), "codex");
    expect(bareAdvice.intent).toBe("qa");
    expect(bareAdvice.directive).toBeNull();
    expect(bareAdvice.recommendedRole).toBeUndefined();

    // Legacy profiles with only read-only roles must never route writable QA to
    // `checker`/`research`; stay fail-open instead.
    const readOnlyOnly: ProfilesConfig = {
      ...config,
      roles: {
        research: {
          description: "legacy research",
          readOnly: true,
          chain: [{ runner: "codex", model: "gpt-6.1-sol-mini" }],
        },
        checker: {
          description: "legacy checker",
          readOnly: true,
          chain: [{ runner: "codex", model: "gpt-6.2-sol" }],
        },
      },
    };
    const readOnlyAdvice = buildHookAdviceFromVerdict(
      qaVerdict,
      readOnlyOnly,
      {},
      Date.now(),
      "codex",
    );
    expect(readOnlyAdvice.intent).toBe("qa");
    expect(readOnlyAdvice.directive).toBeNull();
    expect(readOnlyAdvice.recommendedRole).toBeUndefined();

    // `general` fail-open on a legacy config must not advertise the missing manual tester.
    const generalVerdict = { ...qaVerdict, intent: "general" as const };
    const legacyGeneral = buildHookAdviceFromVerdict(
      generalVerdict,
      legacy,
      {},
      Date.now(),
      "codex",
    );
    expect(legacyGeneral.directive).toContain("Active global routing");
    expect(legacyGeneral.directive).not.toContain("manual_tester");
    expect(legacyGeneral.directive).not.toContain("mesh-tester");

    const legacyGeneralOpenCode = buildHookAdviceFromVerdict(
      generalVerdict,
      legacyOpenCode,
      {},
      Date.now(),
      "opencode",
    );
    expect(legacyGeneralOpenCode.directive).toContain("Active OpenCode routing");
    expect(legacyGeneralOpenCode.directive).not.toContain("mesh-tester");
  });

  it("falls back to router.judgeFallback[0] when the primary hook judge is rate-limited and caches the winning model", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const called: RunnerTarget[] = [];
    const runJudgeFn = async (req: RunRequest): Promise<RunResult> => {
      called.push(req.target);
      if (req.target.runner === "opencode") {
        return {
          ok: false,
          runner: req.target.runner,
          model: req.target.model,
          output: "429 too many requests",
          durationMs: 25,
          exitCode: 1,
          rateLimited: true,
          errorKind: "rate_limited",
          error: "429 too many requests",
        };
      }
      return makeMockJudge({
        delegate: true,
        intent: "review",
        score: 4,
        category: "general",
        confidence: 0.9,
        risky: 0.2,
        reason: "Fallback judge security audit",
      }).fn(req);
    };

    const out = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Проведи независимое ревью платёжного модуля на гонки и уязвимости",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        runJudgeFn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

    expect(called).toHaveLength(2);
    expect(called[0]!.runner).toBe("opencode");
    expect(called[1]!.runner).toBe("antigravity");
    const message = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(message).toContain('role: "checker"');

    // The cache records the winning fallback judge so classifyTask can attribute it accurately.
    const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as Array<{
      intent?: string;
      judgeModel?: string;
    }>;
    expect(cached[0]?.intent).toBe("review");
    expect(cached[0]?.judgeModel).toBe("gemini-helium-medium");
  });

  it("skips a primary hook judge already cooling down in quota state and uses judgeFallback[0] directly", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const now = Date.now();
    writeFileSync(
      quotaFile,
      `${JSON.stringify(
        {
          "opencode:opencode-go/deepseek-v4.1-flash": {
            key: "opencode:opencode-go/deepseek-v4.1-flash",
            failures: 1,
            cooldownUntil: now + 10 * 60_000,
            lastError: "429 too many requests",
            updatedAt: new Date(now).toISOString(),
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const called: RunnerTarget[] = [];
    const runJudgeFn = async (req: RunRequest): Promise<RunResult> => {
      called.push(req.target);
      return makeMockJudge({
        delegate: true,
        intent: "research",
        score: 2,
        category: "general",
        confidence: 0.93,
        risky: 0.05,
        reason: "Locate permissions logic",
      }).fn(req);
    };

    const out = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Найди где настраиваются права доступа и собери краткий отчёт",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        now,
        runJudgeFn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

    expect(called).toHaveLength(1);
    expect(called[0]!.runner).toBe("antigravity");
    const message = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(message).toContain("mesh_research");
  });

  it("bounds hook judge fallbacks by opts.timeoutMs and fails open instead of hanging", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const attemptTimeouts: number[] = [];
    const runJudgeFn = async (req: RunRequest): Promise<RunResult> => {
      attemptTimeouts.push(req.timeoutMs ?? Number.POSITIVE_INFINITY);
      if (req.target.runner === "opencode") {
        // Primary burns ~half of the total budget, then fails.
        await new Promise((resolve) => setTimeout(resolve, 200));
        return {
          ok: false,
          runner: req.target.runner,
          model: req.target.model,
          output: "",
          durationMs: 200,
          exitCode: 124,
          rateLimited: false,
          errorKind: "timeout",
          error: "timed out",
        };
      }
      // Fallback never resolves; the total deadline must cut it instead of hanging.
      return new Promise<RunResult>(() => undefined);
    };

    const startedAt = Date.now();
    const out = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Migrate the payment worker queue from Redis streams to Postgres LISTEN",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        timeoutMs: 400,
        runJudgeFn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    const elapsedMs = Date.now() - startedAt;

    expect(attemptTimeouts).toHaveLength(2);
    // The fallback receives only the remaining budget (after the primary's ~200ms), never
    // the full host budget.
    expect(attemptTimeouts[1]!).toBeGreaterThan(0);
    expect(attemptTimeouts[1]!).toBeLessThanOrEqual(250);
    // Whole chain is tightly bounded by the 400ms budget (primary ~200ms + fallback share).
    expect(elapsedMs).toBeGreaterThanOrEqual(300);
    expect(elapsedMs).toBeLessThan(650);
    // Substantive prompt -> fail-open general routing reminder, not {} and not a hang.
    const message = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(message).toContain("Active global routing");
  });

  it("uses the default 12s hook budget and reserves a fallback slice without an opts.timeoutMs override", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    // Simulate shipped presets: both judge targets declare timeoutMs: 25_000, well above
    // the host hook budget, so only the hook's own 12s deadline can bound the chain.
    const profiles = JSON.parse(readFileSync(profilesFile, "utf8")) as {
      router?: { judge?: { timeoutMs?: number }; judgeFallback?: Array<{ timeoutMs?: number }> };
    };
    profiles.router = profiles.router ?? {};
    profiles.router.judge = { ...(profiles.router.judge ?? {}), timeoutMs: 25_000 };
    profiles.router.judgeFallback = (profiles.router.judgeFallback ?? [{}]).map((t) => ({
      ...t,
      timeoutMs: 25_000,
    }));
    writeFileSync(profilesFile, `${JSON.stringify(profiles, null, 2)}\n`, "utf8");

    const attemptTimeouts: number[] = [];
    const runJudgeFn = async (req: RunRequest): Promise<RunResult> => {
      attemptTimeouts.push(req.timeoutMs ?? Number.POSITIVE_INFINITY);
      if (attemptTimeouts.length === 1) {
        // Primary fails immediately; no wall-clock delay is needed to prove the budget.
        return {
          ok: false,
          runner: req.target.runner,
          model: req.target.model,
          output: "",
          durationMs: 1,
          exitCode: 124,
          rateLimited: false,
          errorKind: "timeout",
          error: "timed out",
        };
      }
      return makeMockJudge({
        delegate: true,
        intent: "research",
        score: 2,
        category: "general",
        confidence: 0.9,
        risky: 0.05,
        reason: "Fallback judge under the default hook budget",
      }).fn(req);
    };

    const out = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Find where the quota policy is applied and summarize the call chain",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        runJudgeFn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

    expect(attemptTimeouts).toHaveLength(2);
    // Candidate 1 gets the reserved per-attempt slice of the default 12s hook budget.
    expect(attemptTimeouts[0]).toBe(Math.floor(12_000 * 0.55));
    // Candidate 2 gets the remaining budget, capped by the same 12s hook deadline.
    expect(attemptTimeouts[1]!).toBeGreaterThan(0);
    expect(attemptTimeouts[1]!).toBeLessThanOrEqual(12_000);
    const message = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(message).toContain("Fallback judge under the default hook budget");
  });

  it("reserves a weighted primary budget and splits the remaining time for 3-target hook judge chains", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const profiles = JSON.parse(readFileSync(profilesFile, "utf8")) as {
      router?: Record<string, unknown>;
    };
    profiles.router = profiles.router ?? {};
    profiles.router.judge = {
      runner: "opencode",
      model: "opencode-go/hook-primary",
      timeoutMs: 45_000,
    };
    profiles.router.judgeFallback = [
      { runner: "codex", model: "gpt-6.1-sol-mini", timeoutMs: 45_000 },
      { runner: "antigravity", model: "gemini-helium-low", timeoutMs: 45_000 },
    ];
    writeFileSync(profilesFile, `${JSON.stringify(profiles, null, 2)}\n`, "utf8");

    const attemptTimeouts: number[] = [];
    const runJudgeFn = async (req: RunRequest): Promise<RunResult> => {
      attemptTimeouts.push(req.timeoutMs ?? Number.POSITIVE_INFINITY);
      if (attemptTimeouts.length < 3) {
        return {
          ok: false,
          runner: req.target.runner,
          model: req.target.model,
          output: "",
          durationMs: 1,
          exitCode: 124,
          rateLimited: false,
          errorKind: "timeout",
          error: "timed out",
        };
      }
      return makeMockJudge({
        delegate: true,
        intent: "research",
        score: 2,
        category: "general",
        confidence: 0.9,
        risky: 0.05,
        reason: "Third judge under an even budget slice",
      }).fn(req);
    };

    const out = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Find where the quota policy is applied and summarize the call chain",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        timeoutMs: 9_000,
        runJudgeFn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

    expect(attemptTimeouts).toHaveLength(3);
    // Primary gets 55% of the 9s budget (4950ms); the middle candidate splits the
    // remaining 45% with the last candidate: floor((9000 - 4950) / 2) = 2025ms.
    const expectedPrimaryCap = Math.floor(9_000 * 0.55);
    const expectedMiddleCap = Math.floor((9_000 - expectedPrimaryCap) / 2);
    expect(attemptTimeouts[0]).toBe(expectedPrimaryCap);
    expect(attemptTimeouts[1]).toBe(expectedMiddleCap);
    expect(attemptTimeouts[2]!).toBeGreaterThan(expectedMiddleCap);
    expect(attemptTimeouts[2]!).toBeLessThanOrEqual(9_000);
    const message = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(message).toContain("Third judge under an even budget slice");
  });

  it("reserves fallback budget below the host hook timeout when presets configure a 25s judge", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    // Simulate shipped presets: judge and fallback both declare timeoutMs: 25_000.
    const profiles = JSON.parse(readFileSync(profilesFile, "utf8")) as {
      router?: { judge?: { timeoutMs?: number }; judgeFallback?: Array<{ timeoutMs?: number }> };
    };
    profiles.router = profiles.router ?? {};
    profiles.router.judge = { ...(profiles.router.judge ?? {}), timeoutMs: 25_000 };
    profiles.router.judgeFallback = (profiles.router.judgeFallback ?? [{}]).map((t) => ({
      ...t,
      timeoutMs: 25_000,
    }));
    writeFileSync(profilesFile, `${JSON.stringify(profiles, null, 2)}\n`, "utf8");

    const attemptTimeouts: number[] = [];
    let calls = 0;
    const runJudgeFn = async (req: RunRequest): Promise<RunResult> => {
      calls += 1;
      attemptTimeouts.push(req.timeoutMs ?? Number.POSITIVE_INFINITY);
      if (calls === 1) {
        // Primary hangs indefinitely: only its attempt share may elapse.
        return new Promise<RunResult>(() => undefined);
      }
      return makeMockJudge({
        delegate: true,
        intent: "qa",
        score: 4,
        category: "general",
        confidence: 0.92,
        risky: 0.2,
        reason: "Fallback judge after hanging primary",
      }).fn(req);
    };

    const startedAt = Date.now();
    const out = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Run Playwright against the checkout flow and report any regressions",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        timeoutMs: 300,
        runJudgeFn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    const elapsedMs = Date.now() - startedAt;

    expect(calls).toBe(2);
    // Primary is capped to its reserved slice (~55% of 300ms); fallback gets what's left.
    expect(attemptTimeouts[0]!).toBeLessThanOrEqual(165);
    expect(attemptTimeouts[1]!).toBeGreaterThan(0);
    expect(attemptTimeouts[1]!).toBeLessThan(300);
    expect(elapsedMs).toBeLessThan(1000);
    const message = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(message).toContain('role: "manual_tester"');
    expect(message).toContain("Fallback judge after hanging primary");
  });

  it("strengthens general, coding, same-model, and ui directives with thin-orchestrator anti-inline wording", () => {
    const { config } = loadProfiles(profilesFile);
    const inlineGuard = "Stay a thin orchestrator — do not read many files or implement multi-file edits inline;";

    const generalVerdict = {
      delegate: true,
      intent: "general" as const,
      score: 3 as const,
      category: "general" as const,
      confidence: 0.8,
      risky: 0.1,
      reason: "Fallback routing reminder",
      source: "fallback" as const,
    };

    for (const harness of ["antigravity", "claude", "codex", "opencode"] as const) {
      const advice = buildHookAdviceFromVerdict(
        generalVerdict,
        config,
        {},
        Date.now(),
        harness,
        "gemini-4-neon-high",
      );
      const directive = advice.directive ?? "";
      expect(directive).toContain("thin orchestrator");
      expect(directive).toContain("do not read many files");
      expect(directive).toContain("implement multi-file edits inline");
      expect(directive).toContain("parallel `mesh_research` calls");
      expect(directive).toContain("never abandon running ones");
      expect(directive).toContain("wait via `mesh_wait`");
      expect(directive).toContain("mesh_delegate");
      expect(directive).toContain("autoRoute: true");
      expect(directive).toContain("coder_routine");
      expect(directive).toContain("ui_design");
      expect(directive).toContain("manual_tester");
      expect(directive).toContain('role: "checker"');
      expect(directive).toContain("native");
    }

    const codingVerdict = {
      delegate: true,
      intent: "coding" as const,
      score: 3 as const,
      category: "general" as const,
      confidence: 0.9,
      risky: 0.2,
      reason: "Implement feature",
      source: "judge" as const,
    };
    const diffModelCoding = buildHookAdviceFromVerdict(
      codingVerdict,
      config,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(diffModelCoding.directive).toContain(inlineGuard);

    const sameModelCoding = buildHookAdviceFromVerdict(
      { ...codingVerdict, score: 4 as const },
      config,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(sameModelCoding.directive).toContain(inlineGuard);
    expect(sameModelCoding.directive).toContain("same-model rule applies per subtask");

    const uiVerdict = {
      delegate: true,
      intent: "ui" as const,
      score: 4 as const,
      category: "ui" as const,
      confidence: 0.9,
      risky: 0.1,
      reason: "Redesign settings layout",
      source: "judge" as const,
    };
    const meshUi = buildHookAdviceFromVerdict(
      uiVerdict,
      config,
      {},
      Date.now(),
      "antigravity",
      "gemini-helium-high",
    );
    expect(meshUi.directive).toContain(inlineGuard);

    const sameModelUi = buildHookAdviceFromVerdict(
      uiVerdict,
      config,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(sameModelUi.directive).toContain(inlineGuard);
    expect(sameModelUi.directive).toContain("matches your current executor model");

    applyPreset("opencode-ultra", {
      profilesPath: profilesFile,
      userDir: join(tempDir, "presets"),
    });
    const { config: ocConfig } = loadProfiles(profilesFile);
    const ocCoding = buildHookAdviceFromVerdict(
      { ...codingVerdict, score: 4 as const },
      ocConfig,
      {},
      Date.now(),
      "opencode",
    );
    expect(ocCoding.directive).toContain(inlineGuard);
    expect(ocCoding.directive).not.toContain("mesh_delegate");
    const ocUi = buildHookAdviceFromVerdict(
      uiVerdict,
      ocConfig,
      {},
      Date.now(),
      "opencode",
    );
    expect(ocUi.directive).toContain(inlineGuard);
    const ocGeneral = buildHookAdviceFromVerdict(
      generalVerdict,
      ocConfig,
      {},
      Date.now(),
      "opencode",
    );
    expect(ocGeneral.directive).toContain(inlineGuard);
  });

  it("nudges once after >=6 inline read_file calls in Antigravity mid-turn PreInvocation while ignoring internal paths", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "guard-reads-state.json");
    const transcriptFile = join(tempDir, "guard-reads-transcript.jsonl");
    const chatId = "conv-guard-reads";

    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 0,
      lastPromptKey: "prompt-key-reads",
      updatedAt: 1,
    });

    const readCall = (path: string) => ({
      name: "read_file",
      args: { Path: JSON.stringify(path) },
    });
    const transcriptLines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "implement feature" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          readCall("/repo/src/a.ts"),
          readCall("/repo/src/b.ts"),
          readCall("/repo/src/c.ts"),
          readCall("/Users/dev/.gemini/antigravity/mcp/agent-mesh/schema1.json"),
          readCall("/Users/dev/.gemini/antigravity/mcp/agent-mesh/schema2.json"),
          readCall("/Users/dev/.gemini/antigravity/skills/demo/SKILL.md"),
        ],
      }),
    ];
    const writeTranscript = () => {
      writeFileSync(transcriptFile, `${transcriptLines.join("\n")}\n`, "utf8");
    };
    writeTranscript();

    let judgeCalls = 0;
    const runJudgeFn = async (): Promise<RunResult> => {
      judgeCalls += 1;
      throw new Error("mid-turn PreInvocation must never invoke the judge");
    };
    const opts = {
      env: cleanEnv,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      cachePath: cacheFile,
      turnStatePath: turnStateFile,
      runJudgeFn,
    };

    const beforeThreshold = await evaluateHookPayloadAsync(
      "antigravity",
      { conversationId: chatId, invocationNum: 1, transcriptPath: transcriptFile },
      opts,
    );
    expect(beforeThreshold).toEqual({});
    expect(judgeCalls).toBe(0);

    transcriptLines.push(
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          readCall("/repo/src/d.ts"),
          readCall("/repo/src/e.ts"),
          readCall("/repo/src/f.ts"),
        ],
      }),
    );
    writeTranscript();

    const nudged = (await evaluateHookPayloadAsync(
      "antigravity",
      { conversationId: chatId, invocationNum: 1, transcriptPath: transcriptFile },
      opts,
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    expect(Object.keys(nudged)).toEqual(["injectSteps"]);
    const message = nudged.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(message).toContain("[agent-mesh guardrail] You have already read 6 source files");
    expect(message).toContain("STOP reading files inline");
    expect(message).toContain("parallel `mesh_research` calls");
    expect(message).toContain("mesh_wait");
    expect(judgeCalls).toBe(0);

    const repeated = await evaluateHookPayloadAsync(
      "antigravity",
      { conversationId: chatId, invocationNum: 2, transcriptPath: transcriptFile },
      opts,
    );
    expect(repeated).toEqual({});
    expect(judgeCalls).toBe(0);
    const state = readTurnState(turnStateFile)[chatId];
    expect(state?.explorationNudged).toBe(true);
    expect(state?.inlineReads).toBe(6);
    expect(state?.lastPromptKey).toBe("prompt-key-reads");
  });

  it("nudges once after >=2 inline edit_file/write_file calls in Antigravity mid-turn PreInvocation while ignoring brain artifacts", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "guard-edits-state.json");
    const transcriptFile = join(tempDir, "guard-edits-transcript.jsonl");
    const chatId = "conv-guard-edits";

    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 0,
      lastPromptKey: "prompt-key-edits",
      updatedAt: 1,
    });

    const transcriptLines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "fix bugs" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "edit_file",
            args: { Path: JSON.stringify("/repo/src/a.ts") },
          },
          {
            name: "write_file",
            args: {
              Path: JSON.stringify(
                "/Users/dev/.gemini/antigravity/brain/conv-guard-edits/artifact.md",
              ),
            },
          },
          {
            name: "write_file",
            args: {
              Path: JSON.stringify("/repo/mockup.html"),
              ArtifactMetadata: JSON.stringify({ UserFacing: true }),
            },
          },
        ],
      }),
    ];
    const writeTranscript = () => {
      writeFileSync(transcriptFile, `${transcriptLines.join("\n")}\n`, "utf8");
    };
    writeTranscript();

    let judgeCalls = 0;
    const runJudgeFn = async (): Promise<RunResult> => {
      judgeCalls += 1;
      throw new Error("mid-turn PreInvocation must never invoke the judge");
    };
    const opts = {
      env: cleanEnv,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      cachePath: cacheFile,
      turnStatePath: turnStateFile,
      runJudgeFn,
    };

    const beforeThreshold = await evaluateHookPayloadAsync(
      "antigravity",
      { conversationId: chatId, invocationNum: 1, transcriptPath: transcriptFile },
      opts,
    );
    expect(beforeThreshold).toEqual({});

    transcriptLines.push(
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "write_file",
            args: { Path: JSON.stringify("/repo/src/b.ts") },
          },
        ],
      }),
    );
    writeTranscript();

    const nudged = (await evaluateHookPayloadAsync(
      "antigravity",
      { conversationId: chatId, invocationNum: 1, transcriptPath: transcriptFile },
      opts,
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    expect(Object.keys(nudged)).toEqual(["injectSteps"]);
    const message = nudged.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(message).toContain("[agent-mesh guardrail] You have already made 2 direct code edits");
    expect(message).toContain("STOP editing code inline");
    expect(message).toContain("mesh_delegate");
    expect(message).toContain("coder_routine");
    expect(message).toContain("checker");
    expect(message).toContain("invoke_subagent");
    expect(judgeCalls).toBe(0);

    const repeated = await evaluateHookPayloadAsync(
      "antigravity",
      { conversationId: chatId, invocationNum: 2, transcriptPath: transcriptFile },
      opts,
    );
    expect(repeated).toEqual({});
    const state = readTurnState(turnStateFile)[chatId];
    expect(state?.editNudged).toBe(true);
    expect(state?.inlineEdits).toBe(2);
    expect(state?.lastPromptKey).toBe("prompt-key-edits");
  });

  it("skips Antigravity mid-turn guardrails on opted-out turns, delegations, missing state, or subagent env", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "guard-skip-state.json");
    const transcriptFile = join(tempDir, "guard-skip-transcript.jsonl");
    const readCalls = Array.from({ length: 6 }, (_, i) => ({
      name: "read_file",
      args: { Path: `/repo/src/read${i}.ts` },
    }));
    const editCalls = [
      { name: "edit_file", args: { Path: "/repo/src/edit1.ts" } },
      { name: "write_file", args: { Path: "/repo/src/edit2.ts" } },
    ];
    let judgeCalls = 0;
    const runJudgeFn = async (): Promise<RunResult> => {
      judgeCalls += 1;
      throw new Error("mid-turn PreInvocation must never invoke the judge");
    };
    const opts = {
      env: cleanEnv,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      cachePath: cacheFile,
      turnStatePath: turnStateFile,
      runJudgeFn,
    };

    const writeTranscript = (extraCalls: Array<Record<string, unknown>> = []) => {
      writeFileSync(
        transcriptFile,
        `${[
          JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "do work" }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            tool_calls: [...readCalls, ...editCalls, ...extraCalls],
          }),
        ].join("\n")}\n`,
        "utf8",
      );
    };

    // No state entry -> silent.
    writeTranscript();
    rmSync(turnStateFile, { force: true });
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: "conv-missing-state", invocationNum: 1, transcriptPath: transcriptFile },
        opts,
      ),
    ).toEqual({});

    // optedOut === true -> silent.
    writeTurnState(turnStateFile, "conv-opted-out", {
      lastUserStepIndex: 0,
      lastPromptKey: "k",
      updatedAt: 1,
      optedOut: true,
    });
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: "conv-opted-out", invocationNum: 1, transcriptPath: transcriptFile },
        opts,
      ),
    ).toEqual({});

    // Existing delegations > 0 -> silent.
    writeTurnState(turnStateFile, "conv-delegated", {
      lastUserStepIndex: 0,
      lastPromptKey: "k",
      updatedAt: 1,
      optedOut: false,
      delegations: 1,
    });
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: "conv-delegated", invocationNum: 1, transcriptPath: transcriptFile },
        opts,
      ),
    ).toEqual({});

    // Delegation detected in the transcript also suppresses nudges and is persisted.
    writeTurnState(turnStateFile, "conv-delegated-transcript", {
      lastUserStepIndex: 0,
      lastPromptKey: "k",
      updatedAt: 1,
      optedOut: false,
      delegations: 0,
    });
    writeTranscript([
      {
        name: "call_mcp_tool",
        args: {
          ServerName: "agent-mesh_agent-mesh",
          ToolName: "mesh_delegate",
          Arguments: JSON.stringify({ task: "implement" }),
        },
      },
    ]);
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        {
          conversationId: "conv-delegated-transcript",
          invocationNum: 1,
          transcriptPath: transcriptFile,
        },
        opts,
      ),
    ).toEqual({});
    expect(readTurnState(turnStateFile)["conv-delegated-transcript"]?.delegations).toBe(1);

    // AGENT_MESH_SUBAGENT=1 -> silent before any state read.
    writeTranscript();
    writeTurnState(turnStateFile, "conv-subagent", {
      lastUserStepIndex: 0,
      lastPromptKey: "k",
      updatedAt: 1,
      optedOut: false,
      inlineReads: 0,
      inlineEdits: 0,
      delegations: 0,
    });
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: "conv-subagent", invocationNum: 1, transcriptPath: transcriptFile },
        { ...opts, env: { AGENT_MESH_SUBAGENT: "1" } },
      ),
    ).toEqual({});
    expect(judgeCalls).toBe(0);
  });

  it("resets Antigravity guardrail state on a newer user turn and marks skipped turns optedOut", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "guard-turn-reset-state.json");
    const transcriptFile = join(tempDir, "guard-turn-reset-transcript.jsonl");
    const chatId = "conv-turn-reset";

    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 0,
      lastPromptKey: "old-prompt",
      updatedAt: 1,
      optedOut: true,
      explorationNudged: true,
      editNudged: true,
      editGateTriggered: true,
      inlineReads: 7,
      inlineEdits: 5,
      delegations: 2,
    });
    const transcriptLines = [
      JSON.stringify({ step_index: 10, type: "USER_INPUT", content: "new turn" }),
    ];
    const writeTranscript = () => {
      writeFileSync(transcriptFile, `${transcriptLines.join("\n")}\n`, "utf8");
    };
    writeTranscript();

    const codingJudge = makeMockJudge({
      delegate: true,
      intent: "coding",
      score: 3,
      category: "general",
      confidence: 0.9,
      risky: 0.2,
      reason: "New implementation turn",
    });
    const baseOpts = {
      env: cleanEnv,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      cachePath: cacheFile,
      turnStatePath: turnStateFile,
    };

    const out = await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: chatId,
        invocationNum: 0,
        lastUserInput: "Implement the new billing workflow across handlers",
        transcriptPath: transcriptFile,
      },
      { ...baseOpts, runJudgeFn: codingJudge.fn },
    );
    expect(out.injectSteps).toHaveLength(1);
    const resetState = readTurnState(turnStateFile)[chatId];
    expect(resetState?.lastUserStepIndex).toBe(10);
    expect(resetState?.optedOut).toBe(false);
    expect(resetState?.explorationNudged).toBe(false);
    expect(resetState?.editNudged).toBe(false);
    expect(resetState?.editGateTriggered).toBe(false);
    expect(resetState?.inlineReads).toBe(0);
    expect(resetState?.inlineEdits).toBe(0);
    expect(resetState?.delegations).toBe(0);

    // Deterministic skip on a newer user input marks the turn optedOut.
    transcriptLines.push(JSON.stringify({ step_index: 20, type: "USER_INPUT", content: "ok" }));
    writeTranscript();
    const deterministicSkip = await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: chatId,
        invocationNum: 0,
        lastUserInput: "ok",
        transcriptPath: transcriptFile,
      },
      { ...baseOpts, runJudgeFn: codingJudge.fn },
    );
    expect(deterministicSkip).toEqual({});
    const optedOutState = readTurnState(turnStateFile)[chatId];
    expect(optedOutState?.lastUserStepIndex).toBe(20);
    expect(optedOutState?.optedOut).toBe(true);
    expect(optedOutState?.explorationNudged).toBe(false);

    // Judge skip verdict on a newer user input also marks the turn optedOut.
    const skipJudge = makeMockJudge({
      delegate: false,
      intent: "skip",
      score: 1,
      category: "general",
      confidence: 0.99,
      risky: 0,
      reason: "Conversational acknowledgement",
    });
    transcriptLines.push(
      JSON.stringify({
        step_index: 30,
        type: "USER_INPUT",
        content: "Спасибо, всё отлично сработало!",
      }),
    );
    writeTranscript();
    const judgeSkip = await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: chatId,
        invocationNum: 0,
        lastUserInput: "Спасибо, всё отлично сработало!",
        transcriptPath: transcriptFile,
      },
      { ...baseOpts, runJudgeFn: skipJudge.fn },
    );
    expect(judgeSkip).toEqual({});
    const judgeSkipState = readTurnState(turnStateFile)[chatId];
    expect(judgeSkipState?.lastUserStepIndex).toBe(30);
    expect(judgeSkipState?.optedOut).toBe(true);
  });

  it("soft-brakes 4th Antigravity inline edit in PreToolUse and permits a one-time retry", () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "pretool-edit-gate-state.json");
    const chatId = "conv-pretool-edits";
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 3,
      lastPromptKey: "pretool-key",
      updatedAt: 1,
      optedOut: false,
      explorationNudged: false,
      editNudged: false,
      editGateTriggered: false,
      inlineReads: 0,
      inlineEdits: 0,
      delegations: 0,
    });
    const opts = { env: cleanEnv, turnStatePath: turnStateFile };
    const callEdit = (name: "edit_file" | "write_file", n: number) =>
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: chatId,
          hookEventName: "PreToolUse",
          toolCall: {
            id: `tc-edit-${n}`,
            name,
            args: { Path: `/repo/src/file${n}.ts` },
          },
        },
        opts,
      );

    expect(callEdit("edit_file", 1)).toEqual({ decision: "allow" });
    expect(callEdit("write_file", 2)).toEqual({ decision: "allow" });
    expect(callEdit("edit_file", 3)).toEqual({ decision: "allow" });

    const denied = callEdit("write_file", 4);
    expect(denied.decision).toBe("deny");
    expect(Object.keys(denied).sort()).toEqual(["decision", "reason"]);
    expect(denied.reason).toContain(
      "[agent-mesh guardrail] You have attempted 4+ direct inline code edits",
    );
    expect(denied.reason).toContain("mesh_delegate");
    expect(denied.reason).toContain("invoke_subagent");
    expect(denied.reason).toContain("retrying once is permitted");

    expect(callEdit("edit_file", 5)).toEqual({ decision: "allow" });
    const state = readTurnState(turnStateFile)[chatId];
    expect(state?.inlineEdits).toBe(5);
    expect(state?.editGateTriggered).toBe(true);
  });

  it("never counts or blocks Antigravity artifact writes in PreToolUse", () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "pretool-artifact-state.json");
    const chatId = "conv-pretool-artifacts";
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 3,
      lastPromptKey: "artifact-key",
      updatedAt: 1,
      optedOut: false,
      editGateTriggered: false,
      inlineEdits: 0,
      delegations: 0,
    });
    const opts = { env: cleanEnv, turnStatePath: turnStateFile };
    const callTool = (name: string, args: Record<string, unknown>) =>
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: chatId,
          hookEventName: "PreToolUse",
          toolCall: { id: "tc-artifact", name, args },
        },
        opts,
      );

    for (let i = 0; i < 6; i += 1) {
      expect(
        callTool("write_file", {
          Path: `/Users/dev/.gemini/antigravity/brain/${chatId}/artifact-${i}.html`,
        }),
      ).toEqual({ decision: "allow" });
      expect(
        callTool("edit_file", {
          Path: `/Users/dev/.gemini/antigravity/brain/${chatId}/artifact-${i}.md`,
        }),
      ).toEqual({ decision: "allow" });
      expect(
        callTool("write_file", {
          Path: `/repo/mockup-${i}.html`,
          ArtifactMetadata: JSON.stringify({ UserFacing: true }),
        }),
      ).toEqual({ decision: "allow" });
    }
    const state = readTurnState(turnStateFile)[chatId];
    expect(state?.inlineEdits).toBe(0);
    expect(state?.editGateTriggered).toBe(false);
  });

  it("allows Antigravity inline edits after delegation, when opted out, without turn state, or in subagents", () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "pretool-allow-state.json");
    const chatId = "conv-pretool-allow";
    const opts = { env: cleanEnv, turnStatePath: turnStateFile };
    const entryBase = {
      lastUserStepIndex: 3,
      lastPromptKey: "allow-key",
      updatedAt: 1,
      optedOut: false,
      explorationNudged: false,
      editNudged: false,
      editGateTriggered: false,
      inlineReads: 0,
      inlineEdits: 3,
      delegations: 0,
    };
    const editPayload = {
      conversationId: chatId,
      hookEventName: "PreToolUse",
      toolCall: { id: "tc-edit", name: "edit_file", args: { Path: "/repo/src/file4.ts" } },
    };

    // invoke_subagent increments delegations and unblocks subsequent inline edits.
    writeTurnState(turnStateFile, chatId, entryBase);
    expect(
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: chatId,
          hookEventName: "PreToolUse",
          toolCall: { id: "tc-sub", name: "invoke_subagent", args: { Prompt: "do work" } },
        },
        opts,
      ),
    ).toEqual({ decision: "allow" });
    expect(readTurnState(turnStateFile)[chatId]?.delegations).toBe(1);
    expect(evaluatePreToolUseHook("antigravity", editPayload, opts)).toEqual({
      decision: "allow",
    });
    expect(readTurnState(turnStateFile)[chatId]?.inlineEdits).toBe(3);

    // call_mcp_tool -> mesh_delegate increments delegations and keeps the chatId overwrite contract.
    writeTurnState(turnStateFile, chatId, entryBase);
    expect(
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: chatId,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-mcp-delegate",
            name: "call_mcp_tool",
            args: {
              ServerName: "agent-mesh_agent-mesh",
              ToolName: "mesh_delegate",
              Arguments: { cwd: "/repo", task: "implement" },
            },
          },
        },
        opts,
      ),
    ).toEqual({
      decision: "allow",
      overwrite: {
        Arguments: { cwd: "/repo", task: "implement", chatId },
      },
    });
    expect(readTurnState(turnStateFile)[chatId]?.delegations).toBe(1);
    expect(evaluatePreToolUseHook("antigravity", editPayload, opts)).toEqual({
      decision: "allow",
    });

    // Eager mesh_delegate also increments delegations.
    writeTurnState(turnStateFile, chatId, entryBase);
    expect(
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: chatId,
          hookEventName: "PreToolUse",
          toolCall: { id: "tc-eager-delegate", name: "mesh_delegate", args: {} },
        },
        opts,
      ),
    ).toEqual({
      decision: "allow",
      overwrite: { chatId },
    });
    expect(readTurnState(turnStateFile)[chatId]?.delegations).toBe(1);
    expect(evaluatePreToolUseHook("antigravity", editPayload, opts)).toEqual({
      decision: "allow",
    });

    // optedOut turns allow edits without counting or blocking.
    writeTurnState(turnStateFile, chatId, { ...entryBase, optedOut: true });
    expect(evaluatePreToolUseHook("antigravity", editPayload, opts)).toEqual({
      decision: "allow",
    });
    expect(readTurnState(turnStateFile)[chatId]?.inlineEdits).toBe(3);

    // No turn state entry at all allows edits and does not create state.
    rmSync(turnStateFile, { force: true });
    expect(evaluatePreToolUseHook("antigravity", editPayload, opts)).toEqual({
      decision: "allow",
    });
    expect(existsSync(turnStateFile)).toBe(false);

    // Corrupt state file fails open.
    writeFileSync(turnStateFile, "{not-valid-json", "utf8");
    expect(evaluatePreToolUseHook("antigravity", editPayload, opts)).toEqual({
      decision: "allow",
    });

    // Subagent guard bails out cleanly (protojson allow default) without mutating state.
    writeTurnState(turnStateFile, chatId, entryBase);
    expect(
      evaluatePreToolUseHook("antigravity", editPayload, {
        env: { AGENT_MESH_SUBAGENT: "1" },
        turnStatePath: turnStateFile,
      }),
    ).toEqual({});
    expect(readTurnState(turnStateFile)[chatId]?.inlineEdits).toBe(3);
  });

  it("serializes concurrent Antigravity PreToolUse edit-gate mutations across processes", async () => {
    const turnStateFile = join(tempDir, "concurrent-edit-state.json");
    const barrierDir = join(tempDir, "barrier");
    mkdirSync(barrierDir, { recursive: true });
    const chatId = "conv-concurrent-edits";
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 7,
      lastPromptKey: "concurrent-key",
      updatedAt: 1,
      optedOut: false,
      explorationNudged: false,
      editNudged: false,
      editGateTriggered: false,
      inlineReads: 0,
      inlineEdits: 0,
      delegations: 0,
    });

    const hooksUrl = new URL("../src/hooks.ts", import.meta.url).href;
    const childScript = join(tempDir, "concurrent-child.ts");
    writeFileSync(
      childScript,
      [
        'import { existsSync, writeFileSync } from "node:fs";',
        `import { evaluatePreToolUseHook } from ${JSON.stringify(hooksUrl)};`,
        'const dir = process.env.TEST_BARRIER_DIR ?? "";',
        'const idx = process.env.TEST_IDX ?? "0";',
        'writeFileSync(`${dir}/ready-${idx}`, "1");',
        'while (!existsSync(`${dir}/go`)) await Bun.sleep(2);',
        "const result = evaluatePreToolUseHook(",
        '  "antigravity",',
        "  {",
        "    conversationId: process.env.TEST_CHAT,",
        "    toolCall: {",
        "      id: `tc-${idx}`,",
        '      name: "edit_file",',
        "      args: { Path: `/repo/src/file-${idx}.ts` },",
        "    },",
        "  },",
        "  {",
        "    env: { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined },",
        "    turnStatePath: process.env.TEST_STATE,",
        "  },",
        ");",
        "process.stdout.write(JSON.stringify(result));",
      ].join("\n"),
      "utf8",
    );

    const childCount = 5;
    const children = Array.from({ length: childCount }, (_, idx) =>
      Bun.spawn(["bun", childScript], {
        env: {
          ...process.env,
          TEST_BARRIER_DIR: barrierDir,
          TEST_IDX: String(idx),
          TEST_CHAT: chatId,
          TEST_STATE: turnStateFile,
          AGENT_MESH_SUBAGENT: "",
          AGENT_MESH_DISABLE_HOOKS: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );

    const allReady = () =>
      Array.from({ length: childCount }, (_, idx) =>
        existsSync(join(barrierDir, `ready-${idx}`)),
      ).every(Boolean);
    for (let attempt = 0; attempt < 300 && !allReady(); attempt += 1) {
      await Bun.sleep(10);
    }
    writeFileSync(join(barrierDir, "go"), "1", "utf8");

    const results = await Promise.all(
      children.map(async (child) => {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { stdout, stderr, exitCode };
      }),
    );
    for (const result of results) {
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
    }
    const decisions = results.map(
      (result) => JSON.parse(result.stdout) as { decision?: string },
    );
    expect(decisions.filter((d) => d.decision === "deny")).toHaveLength(1);
    expect(decisions.filter((d) => d.decision === "allow")).toHaveLength(childCount - 1);
    const state = readTurnState(turnStateFile)[chatId];
    expect(state?.inlineEdits).toBe(childCount);
    expect(state?.editGateTriggered).toBe(true);
    expect(state?.lastUserStepIndex).toBe(7);
  });

  it("atomically deduplicates concurrent Antigravity PreInvocation judge claims across processes", async () => {
    const turnStateFile = join(tempDir, "concurrent-preinvoke-state.json");
    const transcriptFile = join(tempDir, "concurrent-preinvoke-transcript.jsonl");
    const barrierDir = join(tempDir, "preinvoke-barrier");
    const judgeCallsFile = join(tempDir, "preinvoke-judge-calls.txt");
    mkdirSync(barrierDir, { recursive: true });
    const chatId = "conv-concurrent-preinvoke";
    const prompt = "Implement the concurrent PreInvocation judge claim fix";
    writeFileSync(
      transcriptFile,
      `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: prompt })}\n`,
      "utf8",
    );

    const hooksUrl = new URL("../src/hooks.ts", import.meta.url).href;
    const childScript = join(tempDir, "concurrent-preinvoke-child.ts");
    writeFileSync(
      childScript,
      [
        'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
        `import { evaluateHookPayloadAsync } from ${JSON.stringify(hooksUrl)};`,
        'const dir = process.env.TEST_BARRIER_DIR ?? "";',
        'const idx = process.env.TEST_IDX ?? "0";',
        'writeFileSync(`${dir}/ready-${idx}`, "1");',
        'while (!existsSync(`${dir}/go`)) await Bun.sleep(2);',
        "const out = await evaluateHookPayloadAsync(",
        '  "antigravity",',
        "  {",
        "    conversationId: process.env.TEST_CHAT,",
        "    invocationNum: 0,",
        "    lastUserInput: process.env.TEST_PROMPT,",
        "    transcriptPath: process.env.TEST_TRANSCRIPT,",
        "  },",
        "  {",
        "    env: { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined },",
        "    profilesPath: process.env.TEST_PROFILES,",
        "    quotaPath: process.env.TEST_QUOTA,",
        "    cachePath: process.env.TEST_CACHE,",
        "    turnStatePath: process.env.TEST_STATE,",
        "    runJudgeFn: async (req) => {",
        '      appendFileSync(process.env.TEST_JUDGE_CALLS ?? "", `${idx}\\n`);',
        "      return {",
        "        ok: true,",
        "        runner: req.target.runner,",
        "        model: req.target.model,",
        "        output: JSON.stringify({ delegate: true, intent: \"coding\", score: 3, category: \"general\", confidence: 0.9, risky: 0.1, reason: \"Concurrent claim test\" }),",
        "        durationMs: 1,",
        "        exitCode: 0,",
        "        rateLimited: false,",
        "        errorKind: \"none\",",
        "      };",
        "    },",
        "  },",
        ");",
        "const injectSteps = Array.isArray(out.injectSteps) ? out.injectSteps : [];",
        "process.stdout.write(JSON.stringify({ injected: injectSteps.length > 0 }));",
      ].join("\n"),
      "utf8",
    );

    const childCount = 2;
    const children = Array.from({ length: childCount }, (_, idx) =>
      Bun.spawn(["bun", childScript], {
        env: {
          ...process.env,
          TEST_BARRIER_DIR: barrierDir,
          TEST_IDX: String(idx),
          TEST_CHAT: chatId,
          TEST_PROMPT: prompt,
          TEST_PROFILES: profilesFile,
          TEST_TRANSCRIPT: transcriptFile,
          TEST_STATE: turnStateFile,
          TEST_JUDGE_CALLS: judgeCallsFile,
          TEST_QUOTA: join(tempDir, `preinvoke-quota-${idx}.json`),
          TEST_CACHE: join(tempDir, `preinvoke-cache-${idx}.json`),
          AGENT_MESH_SUBAGENT: "",
          AGENT_MESH_DISABLE_HOOKS: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );

    const allReady = () =>
      Array.from({ length: childCount }, (_, idx) =>
        existsSync(join(barrierDir, `ready-${idx}`)),
      ).every(Boolean);
    for (let attempt = 0; attempt < 300 && !allReady(); attempt += 1) {
      await Bun.sleep(10);
    }
    writeFileSync(join(barrierDir, "go"), "1", "utf8");

    const results = await Promise.all(
      children.map(async (child) => {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { stdout, stderr, exitCode };
      }),
    );
    for (const result of results) {
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
    }
    const outputs = results.map(
      (result) => JSON.parse(result.stdout) as { injected?: boolean },
    );
    expect(outputs.filter((output) => output.injected === true)).toHaveLength(1);
    const judgeCalls = readFileSync(judgeCallsFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(judgeCalls).toHaveLength(1);
    const state = readTurnState(turnStateFile)[chatId];
    expect(state?.lastUserStepIndex).toBe(0);
    expect(state?.lastPromptKey).toBe(judgeCacheKey(prompt));
  });

  it("keeps Antigravity guardrails monotonic on same-step prompt changes and background wakeups", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "monotonic-turn-state.json");
    const transcriptFile = join(tempDir, "monotonic-transcript.jsonl");
    const chatId = "conv-monotonic";
    const prompt = "Implement per-chat routing guardrails without resetting state";
    const promptKey = judgeCacheKey(prompt);
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 7,
      lastPromptKey: promptKey,
      updatedAt: 1,
      optedOut: false,
      explorationNudged: true,
      editNudged: true,
      editGateTriggered: true,
      inlineReads: 8,
      inlineEdits: 5,
      delegations: 0,
    });
    writeFileSync(
      transcriptFile,
      `${JSON.stringify({ step_index: 7, type: "USER_INPUT", content: prompt })}\n`,
      "utf8",
    );

    // 1. Missing transcriptPath on invocationNum === 0 with the same prompt hash must not
    // synthesize a new turn, reset guardrails, or invoke the judge.
    let judgeCalls = 0;
    const runJudge = async (): Promise<RunResult> => {
      judgeCalls += 1;
      throw new Error("judge should not run for a same-prompt background wakeup");
    };
    const missingTranscript = await evaluateHookPayloadAsync(
      "antigravity",
      { conversationId: chatId, invocationNum: 0, lastUserInput: prompt },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        turnStatePath: turnStateFile,
        runJudgeFn: runJudge,
      },
    );
    expect(missingTranscript).toEqual({});
    expect(judgeCalls).toBe(0);
    let state = readTurnState(turnStateFile)[chatId];
    expect(state?.lastUserStepIndex).toBe(7);
    expect(state?.explorationNudged).toBe(true);
    expect(state?.editNudged).toBe(true);
    expect(state?.editGateTriggered).toBe(true);
    expect(state?.inlineReads).toBe(8);
    expect(state?.inlineEdits).toBe(5);

    // 2. Same lastUserStepIndex but a different prompt hash must also keep flags/counters.
    const changedPrompt = "Implement per-chat routing guardrails with a changed prompt hash";
    expect(judgeCacheKey(changedPrompt)).not.toBe(promptKey);
    const judge = makeMockJudge({
      delegate: true,
      intent: "coding",
      score: 3,
      category: "general",
      confidence: 0.9,
      risky: 0.2,
      reason: "Same-step prompt hash change",
    });
    const sameStepChanged = await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: chatId,
        invocationNum: 0,
        lastUserInput: changedPrompt,
        transcriptPath: transcriptFile,
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        turnStatePath: turnStateFile,
        runJudgeFn: judge.fn,
      },
    );
    expect(sameStepChanged.injectSteps).toHaveLength(1);
    expect(judge.getCalls()).toBe(1);
    state = readTurnState(turnStateFile)[chatId];
    expect(state?.lastUserStepIndex).toBe(7);
    expect(state?.explorationNudged).toBe(true);
    expect(state?.editNudged).toBe(true);
    expect(state?.editGateTriggered).toBe(true);
    expect(state?.inlineReads).toBe(8);
    expect(state?.inlineEdits).toBe(5);
    expect(state?.optedOut).toBe(false);

    // 3. A stale same-step writer can never regress a newer lastUserStepIndex.
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 12,
      lastPromptKey: "step-12",
      updatedAt: 2,
      optedOut: false,
      explorationNudged: true,
      editNudged: true,
      editGateTriggered: true,
      inlineReads: 8,
      inlineEdits: 5,
      delegations: 0,
    });
    writeFileSync(
      transcriptFile,
      `${JSON.stringify({ step_index: 3, type: "USER_INPUT", content: changedPrompt })}\n`,
      "utf8",
    );
    const staleJudge = makeMockJudge({
      delegate: true,
      intent: "coding",
      score: 3,
      category: "general",
      confidence: 0.9,
      risky: 0.2,
      reason: "Stale transcript step",
    });
    await evaluateHookPayloadAsync(
      "antigravity",
      {
        conversationId: chatId,
        invocationNum: 0,
        lastUserInput: changedPrompt,
        transcriptPath: transcriptFile,
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        turnStatePath: turnStateFile,
        runJudgeFn: staleJudge.fn,
      },
    );
    state = readTurnState(turnStateFile)[chatId];
    expect(state?.lastUserStepIndex).toBe(12);
    expect(state?.editGateTriggered).toBe(true);
    expect(state?.inlineEdits).toBe(5);
  });

  it("never resets Antigravity guardrails for a missing transcript with an empty prompt", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "empty-prompt-turn-state.json");
    const chatId = "conv-empty-prompt";
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 7,
      lastPromptKey: "existing-prompt-key",
      updatedAt: 1,
      optedOut: false,
      explorationNudged: true,
      editNudged: true,
      editGateTriggered: true,
      inlineReads: 8,
      inlineEdits: 5,
      delegations: 0,
    });
    const opts = {
      env: cleanEnv,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      cachePath: cacheFile,
      turnStatePath: turnStateFile,
    };
    const missingTranscript = join(tempDir, "missing-empty-prompt-transcript.jsonl");
    const payloads: Array<Record<string, unknown>> = [
      { conversationId: chatId, invocationNum: 0 },
      { conversationId: chatId, invocationNum: 0, lastUserInput: "" },
      { conversationId: chatId, invocationNum: 0, lastUserInput: "   \n\t" },
      {
        conversationId: chatId,
        invocationNum: 0,
        lastUserInput: "",
        transcriptPath: missingTranscript,
      },
    ];
    for (const payload of payloads) {
      expect(await evaluateHookPayloadAsync("antigravity", payload, opts)).toEqual({});
      const state = readTurnState(turnStateFile)[chatId];
      expect(state?.lastUserStepIndex).toBe(7);
      expect(state?.lastPromptKey).toBe("existing-prompt-key");
      expect(state?.editGateTriggered).toBe(true);
      expect(state?.editNudged).toBe(true);
      expect(state?.explorationNudged).toBe(true);
      expect(state?.inlineReads).toBe(8);
      expect(state?.inlineEdits).toBe(5);
    }

    // A fresh chat with an empty prompt must not synthesize a turn entry either.
    const freshChatId = "conv-empty-prompt-fresh";
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: freshChatId, invocationNum: 0 },
        opts,
      ),
    ).toEqual({});
    expect(readTurnState(turnStateFile)[freshChatId]).toBeUndefined();
  });

  it("only unlinks hook turn-state lockfiles whose owner token still matches", () => {
    const stateFile = join(tempDir, "lock-owner-state.json");
    const lockPath = `${stateFile}.lock`;

    let ownerToken = "";
    const result = withHookTurnStateLock(stateFile, () => {
      ownerToken = readFileSync(lockPath, "utf8").trim();
      expect(ownerToken.length).toBeGreaterThan(0);
      // Simulate another process acquiring a fresh lock after stale-lock eviction.
      writeFileSync(lockPath, "other-process-owner-token\n", "utf8");
      return "completed";
    });
    expect(result).toBe("completed");
    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, "utf8").trim()).toBe("other-process-owner-token");

    rmSync(lockPath, { force: true });
    const next = withHookTurnStateLock(stateFile, () => {
      const token = readFileSync(lockPath, "utf8").trim();
      expect(token.length).toBeGreaterThan(0);
      expect(token).not.toBe(ownerToken);
      return "ok";
    });
    expect(next).toBe("ok");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("normalizes malformed hook turn-state fields and fails open without string concatenation", () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "malformed-turn-state.json");
    const chatId = "conv-malformed";
    const opts = { env: cleanEnv, turnStatePath: turnStateFile };
    const editPayload = {
      conversationId: chatId,
      hookEventName: "PreToolUse",
      toolCall: { id: "tc-mal", name: "edit_file", args: { Path: "/repo/src/bad.ts" } },
    };

    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 4,
      lastPromptKey: "malformed-key",
      updatedAt: 1,
      optedOut: "true",
      explorationNudged: "false",
      editNudged: 1,
      editGateTriggered: "false",
      inlineReads: "9",
      inlineEdits: "3",
      delegations: "2",
    });
    expect(evaluatePreToolUseHook("antigravity", editPayload, opts)).toEqual({
      decision: "allow",
    });
    let state = readTurnState(turnStateFile)[chatId];
    expect(state?.inlineEdits).toBe(1);
    expect(state?.inlineReads).toBe(0);
    expect(state?.delegations).toBe(0);
    expect(state?.optedOut).toBe(false);
    expect(state?.explorationNudged).toBe(false);
    expect(state?.editNudged).toBe(false);
    expect(state?.editGateTriggered).toBe(false);

    // Invalid lastUserStepIndex drops the corrupted entry and fails open without rewriting it.
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: "not-a-number",
      inlineEdits: 4,
      editGateTriggered: false,
    });
    expect(evaluatePreToolUseHook("antigravity", editPayload, opts)).toEqual({
      decision: "allow",
    });
    expect(readTurnState(turnStateFile)[chatId]?.lastUserStepIndex).toBe("not-a-number");

    // Corrupted JSON fails open cleanly.
    writeFileSync(turnStateFile, "{not-valid-json", "utf8");
    expect(evaluatePreToolUseHook("antigravity", editPayload, opts)).toEqual({
      decision: "allow",
    });
  });

  it("skips transcript records without a finite numeric step_index", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "strict-step-state.json");
    const transcriptFile = join(tempDir, "strict-step-transcript.jsonl");
    const chatId = "conv-strict-step";
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 0,
      lastPromptKey: "strict-step-key",
      updatedAt: 1,
      optedOut: false,
      explorationNudged: false,
      editNudged: false,
      editGateTriggered: false,
      inlineReads: 0,
      inlineEdits: 0,
      delegations: 0,
    });

    const sixReads = Array.from({ length: 6 }, (_, i) => ({
      name: "read_file",
      args: { Path: `/repo/src/skip-${i}.ts` },
    }));
    const twoEdits = [
      { name: "edit_file", args: { Path: `/repo/src/skip-edit-1.ts` } },
      { name: "write_file", args: { Path: `/repo/src/skip-edit-2.ts` } },
    ];
    const nonFiniteRecord =
      '{"step_index":1e309,"type":"PLANNER_RESPONSE","tool_calls":' +
      JSON.stringify([...sixReads, ...twoEdits]) +
      "}";
    const lines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "work" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        tool_calls: [...sixReads, ...twoEdits],
      }),
      JSON.stringify({
        step_index: "2",
        type: "PLANNER_RESPONSE",
        tool_calls: [...sixReads, ...twoEdits],
      }),
      nonFiniteRecord,
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        tool_calls: Array.from({ length: 5 }, (_, i) => ({
          name: "read_file",
          args: { Path: `/repo/src/valid-${i}.ts` },
        })),
      }),
    ];
    writeFileSync(transcriptFile, `${lines.join("\n")}\n`, "utf8");

    const out = await evaluateHookPayloadAsync(
      "antigravity",
      { conversationId: chatId, invocationNum: 1, transcriptPath: transcriptFile },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        turnStatePath: turnStateFile,
      },
    );
    expect(out).toEqual({});
    const state = readTurnState(turnStateFile)[chatId];
    expect(state?.inlineReads).toBe(5);
    expect(state?.inlineEdits).toBe(0);
    expect(state?.explorationNudged).toBe(false);
    expect(state?.editNudged).toBe(false);
  });

  it("requires an agent-mesh ServerName for call_mcp_tool delegations and parses JSON-stringified Antigravity transcript args", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "transcript-server-state.json");
    const transcriptFile = join(tempDir, "transcript-server.jsonl");
    const chatId = "conv-transcript-server";
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 0,
      lastPromptKey: "server-key",
      updatedAt: 1,
      optedOut: false,
      explorationNudged: false,
      editNudged: false,
      editGateTriggered: false,
      inlineReads: 0,
      inlineEdits: 0,
      delegations: 0,
    });

    const lines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "implement work" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "call_mcp_tool",
            args: {
              ServerName: "github",
              ToolName: "mesh_delegate",
              Arguments: JSON.stringify({ chatId, task: "spoof" }),
            },
          },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("other-mcp"),
              ToolName: JSON.stringify("mesh_delegate"),
              Arguments: JSON.stringify({ chatId, task: "spoof2" }),
            },
          },
          {
            // Missing ServerName must NOT count as an agent-mesh delegation.
            name: "call_mcp_tool",
            args: {
              ToolName: "mesh_delegate",
              Arguments: JSON.stringify({ chatId, task: "missing-server" }),
            },
          },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: null,
              ToolName: JSON.stringify("mesh_delegate"),
              Arguments: JSON.stringify({ chatId, task: "null-server" }),
            },
          },
          {
            name: "call_mcp_tool",
            args: {
              ServerName: "",
              ToolName: "mesh_delegate",
              Arguments: JSON.stringify({ chatId, task: "empty-server" }),
            },
          },
        ],
      }),
    ];
    writeFileSync(transcriptFile, `${lines.join("\n")}\n`, "utf8");

    const opts = {
      env: cleanEnv,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      cachePath: cacheFile,
      turnStatePath: turnStateFile,
    };
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: chatId, invocationNum: 1, transcriptPath: transcriptFile },
        opts,
      ),
    ).toEqual({});
    expect(readTurnState(turnStateFile)[chatId]?.delegations).toBe(0);

    lines.push(
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "call_mcp_tool",
            args: {
              ServerName: JSON.stringify("agent-mesh_agent-mesh"),
              ToolName: JSON.stringify("mesh_delegate"),
              Arguments: JSON.stringify({ chatId, task: "real delegation" }),
            },
          },
        ],
      }),
    );
    writeFileSync(transcriptFile, `${lines.join("\n")}\n`, "utf8");
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: chatId, invocationNum: 1, transcriptPath: transcriptFile },
        opts,
      ),
    ).toEqual({});
    expect(readTurnState(turnStateFile)[chatId]?.delegations).toBe(1);

    // Eager mesh_delegate tool name still counts without a ServerName field.
    lines.push(
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          {
            name: "mesh_delegate",
            args: { task: "eager delegation without ServerName" },
          },
        ],
      }),
    );
    writeFileSync(transcriptFile, `${lines.join("\n")}\n`, "utf8");
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: chatId, invocationNum: 1, transcriptPath: transcriptFile },
        opts,
      ),
    ).toEqual({});
    expect(readTurnState(turnStateFile)[chatId]?.delegations).toBe(2);
  });

  it("exempts cross-platform internal paths and handles JSON-stringified metadata properly", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const turnStateFile = join(tempDir, "exempt-paths-state.json");
    const transcriptFile = join(tempDir, "exempt-paths-transcript.jsonl");
    const chatId = "conv-exempt-paths";
    writeTurnState(turnStateFile, chatId, {
      lastUserStepIndex: 0,
      lastPromptKey: "exempt-key",
      updatedAt: 1,
      optedOut: false,
      explorationNudged: false,
      editNudged: false,
      editGateTriggered: false,
      inlineReads: 0,
      inlineEdits: 0,
      delegations: 0,
    });

    const internalReadPaths = [
      "/Users/dev/.gemini/antigravity/mcp/schema.json",
      "C:\\Users\\u\\.gemini\\antigravity\\skills\\demo\\SKILL.md",
      ".gemini/antigravity/logs/task.log",
      "C:\\Users\\u\\.gemini\\config\\plugins\\agent-mesh\\hooks.json",
      ".gemini/config/plugins/agent-mesh/SKILL.md",
      ".agents/skills/demo/SKILL.md",
    ];
    const artifactCalls = [
      {
        name: "write_file",
        args: {
          Path: JSON.stringify("/Users/dev/.gemini/antigravity/brain/chat/artifact.html"),
        },
      },
      {
        name: "edit_file",
        args: {
          Path: JSON.stringify(
            "C:\\Users\\u\\.gemini\\antigravity\\brain\\chat\\artifact.md",
          ),
        },
      },
      {
        name: "write_file",
        args: {
          Path: JSON.stringify(".gemini/antigravity/brain/chat/artifact.md"),
        },
      },
      {
        name: "write_file",
        args: {
          Path: JSON.stringify("/repo/mockup.html"),
          ArtifactMetadata: JSON.stringify({ Summary: "preview" }),
        },
      },
    ];
    const lines = [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "build preview" }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        tool_calls: [
          ...internalReadPaths.map((path) => ({
            name: "read_file",
            args: { Path: JSON.stringify(path) },
          })),
          ...artifactCalls,
        ],
      }),
    ];
    writeFileSync(transcriptFile, `${lines.join("\n")}\n`, "utf8");

    const opts = {
      env: cleanEnv,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      cachePath: cacheFile,
      turnStatePath: turnStateFile,
    };
    expect(
      await evaluateHookPayloadAsync(
        "antigravity",
        { conversationId: chatId, invocationNum: 1, transcriptPath: transcriptFile },
        opts,
      ),
    ).toEqual({});
    let state = readTurnState(turnStateFile)[chatId];
    expect(state?.inlineReads).toBe(0);
    expect(state?.inlineEdits).toBe(0);
    expect(state?.explorationNudged).toBe(false);
    expect(state?.editNudged).toBe(false);

    // Falsy ArtifactMetadata values ("null", "false", "") must NOT exempt edits.
    const falsyStateFile = join(tempDir, "falsy-meta-state.json");
    const falsyTranscriptFile = join(tempDir, "falsy-meta-transcript.jsonl");
    const falsyChatId = "conv-falsy-meta";
    writeTurnState(falsyStateFile, falsyChatId, {
      lastUserStepIndex: 0,
      lastPromptKey: "falsy-key",
      updatedAt: 1,
      optedOut: false,
      explorationNudged: false,
      editNudged: false,
      editGateTriggered: false,
      inlineReads: 0,
      inlineEdits: 0,
      delegations: 0,
    });
    writeFileSync(
      falsyTranscriptFile,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "edit files" }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          tool_calls: [
            { name: "write_file", args: { Path: "/repo/a.ts", ArtifactMetadata: "null" } },
            { name: "write_file", args: { Path: "/repo/b.ts", ArtifactMetadata: "false" } },
            { name: "write_file", args: { Path: "/repo/c.ts", ArtifactMetadata: "" } },
          ],
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const falsyOut = (await evaluateHookPayloadAsync(
      "antigravity",
      { conversationId: falsyChatId, invocationNum: 1, transcriptPath: falsyTranscriptFile },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        turnStatePath: falsyStateFile,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    const falsyMessage = falsyOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(falsyMessage).toContain("already made 3 direct code edits");
    state = readTurnState(falsyStateFile)[falsyChatId];
    expect(state?.inlineEdits).toBe(3);
    expect(state?.editNudged).toBe(true);

    // PreToolUse uses the same Windows/relative brain artifact exemptions and falsy metadata.
    const preToolStateFile = join(tempDir, "pretool-cross-platform-state.json");
    const preToolChatId = "conv-pretool-cross-platform";
    writeTurnState(preToolStateFile, preToolChatId, {
      lastUserStepIndex: 3,
      lastPromptKey: "pretool-cross-key",
      updatedAt: 1,
      optedOut: false,
      explorationNudged: false,
      editNudged: false,
      editGateTriggered: false,
      inlineReads: 0,
      inlineEdits: 1,
      delegations: 0,
    });
    const preOpts = { env: cleanEnv, turnStatePath: preToolStateFile };
    for (const artifactPath of [
      "C:\\Users\\u\\.gemini\\antigravity\\brain\\chat\\artifact.html",
      ".gemini/antigravity/brain/chat/artifact.md",
    ]) {
      expect(
        evaluatePreToolUseHook(
          "antigravity",
          {
            conversationId: preToolChatId,
            hookEventName: "PreToolUse",
            toolCall: {
              id: "tc-artifact-path",
              name: "write_file",
              args: { Path: JSON.stringify(artifactPath) },
            },
          },
          preOpts,
        ),
      ).toEqual({ decision: "allow" });
    }
    expect(readTurnState(preToolStateFile)[preToolChatId]?.inlineEdits).toBe(1);

    expect(
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: preToolChatId,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-falsy-meta-1",
            name: "write_file",
            args: { Path: "/repo/out.ts", ArtifactMetadata: "null" },
          },
        },
        preOpts,
      ),
    ).toEqual({ decision: "allow" });
    expect(
      evaluatePreToolUseHook(
        "antigravity",
        {
          conversationId: preToolChatId,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-falsy-meta-2",
            name: "write_file",
            args: { Path: "/repo/out2.ts", ArtifactMetadata: "false" },
          },
        },
        preOpts,
      ),
    ).toEqual({ decision: "allow" });
    expect(readTurnState(preToolStateFile)[preToolChatId]?.inlineEdits).toBe(3);
  });

  it("keeps remaining judge budget for the last candidate under tiny total timeouts", async () => {
    const cleanEnv = { AGENT_MESH_SUBAGENT: undefined, AGENT_MESH_DISABLE_HOOKS: undefined };
    const profiles = JSON.parse(readFileSync(profilesFile, "utf8")) as {
      router?: Record<string, unknown>;
    };
    profiles.router = profiles.router ?? {};
    profiles.router.judge = {
      runner: "opencode",
      model: "opencode-go/small-budget-primary",
      timeoutMs: 45_000,
    };
    profiles.router.judgeFallback = [
      { runner: "codex", model: "gpt-small-budget-middle", timeoutMs: 45_000 },
      { runner: "antigravity", model: "gemini-small-budget-last", timeoutMs: 45_000 },
    ];
    writeFileSync(profilesFile, `${JSON.stringify(profiles, null, 2)}\n`, "utf8");

    const attemptTimeouts: number[] = [];
    const runJudgeFn = async (req: RunRequest): Promise<RunResult> => {
      attemptTimeouts.push(req.timeoutMs ?? Number.POSITIVE_INFINITY);
      if (attemptTimeouts.length < 3) {
        return {
          ok: false,
          runner: req.target.runner,
          model: req.target.model,
          output: "",
          durationMs: 1,
          exitCode: 124,
          rateLimited: false,
          errorKind: "timeout",
          error: "timed out",
        };
      }
      return makeMockJudge({
        delegate: true,
        intent: "research",
        score: 2,
        category: "general",
        confidence: 0.9,
        risky: 0.05,
        reason: "Last candidate under tiny budget",
      }).fn(req);
    };

    const totalTimeoutMs = 200;
    const out = (await evaluateHookPayloadAsync(
      "antigravity",
      {
        invocationNum: 0,
        lastUserInput: "Find where the budget policy is applied and summarize the call chain",
      },
      {
        env: cleanEnv,
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        timeoutMs: totalTimeoutMs,
        runJudgeFn,
      },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

    expect(attemptTimeouts).toHaveLength(3);
    const expectedPrimary = Math.floor(totalTimeoutMs * 0.55);
    const expectedMiddle = Math.floor((totalTimeoutMs - expectedPrimary) / 2);
    expect(attemptTimeouts[0]).toBe(expectedPrimary);
    expect(attemptTimeouts[1]).toBe(expectedMiddle);
    expect(expectedPrimary + expectedMiddle).toBeLessThan(totalTimeoutMs);
    expect(attemptTimeouts[2]!).toBeGreaterThan(0);
    expect(attemptTimeouts[2]!).toBeGreaterThan(expectedMiddle);
    expect(attemptTimeouts[2]!).toBeLessThanOrEqual(totalTimeoutMs);
    const message = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    expect(message).toContain("Last candidate under tiny budget");
  });

  it("aligns OpenCode general directives with native task subagents without active-model gating", () => {
    const { config } = loadProfiles(profilesFile);
    const verdict = {
      delegate: true,
      intent: "general" as const,
      score: 3 as const,
      category: "general" as const,
      confidence: 0.8,
      risky: 0.1,
      reason: "Broad task needing routing",
      source: "fallback" as const,
    };
    const advice = buildHookAdviceFromVerdict(verdict, config, {}, Date.now(), "opencode");
    const directive = advice.directive ?? "";
    expect(directive).toContain("Active OpenCode routing");
    expect(directive).toContain("thin orchestrator");
    expect(directive).not.toContain("matches your active model");
    expect(directive).not.toContain("matching your active model");
    expect(directive).not.toContain("when the target matches");
    expect(directive).toContain("native `task`");
    expect(directive).toContain("mesh-research");
    expect(directive).toContain("mesh-coder-s2..s5");
    expect(directive).toContain("mesh-ui");
    expect(directive).toContain("mesh-checker");
    expect(directive).toContain("mesh-tester");
    expect(directive).toContain("OpenCode-hosted models");
    expect(directive).toContain("mesh_delegate");
    expect(directive).toContain(
      "when a role's primary model is hosted on an external harness (such as Codex/Antigravity)",
    );
    expect(directive).toContain("worktree: true");
    expect(directive).not.toContain("Route manual QA/test-environment work to `mesh_delegate`");
    expect(directive).not.toContain("or `mesh_delegate` (`role: \"checker\"`)");

    // Legacy profiles without manual_tester must not advertise mesh-tester.
    const legacy = { ...config, roles: { ...config.roles } };
    delete legacy.roles.manual_tester;
    const legacyAdvice = buildHookAdviceFromVerdict(
      verdict,
      legacy,
      {},
      Date.now(),
      "opencode",
    );
    expect(legacyAdvice.directive).toContain("Active OpenCode routing");
    expect(legacyAdvice.directive).not.toContain("mesh-tester");
  });

  it("parses architect and security intents and routes with 2-stage funnel, OpenCode native names, and legacy fallback", () => {
    const { config } = loadProfiles(profilesFile);

    const judgePrompt = buildHookJudgePrompt("Review our zero-trust auth architecture", config);
    expect(judgePrompt).toContain('"architect"');
    expect(judgePrompt).toContain('"security"');

    const archParsed = parseHookJudgeOutput(
      '{"delegate":true,"intent":"architect","score":5,"category":"general","confidence":0.93,"risky":0.4,"reason":"System design and migration ADR"}',
    );
    expect(archParsed?.intent).toBe("architect");
    expect(archParsed?.delegate).toBe(true);

    const secParsed = parseHookJudgeOutput(
      '{"delegate":true,"intent":"security","score":5,"category":"general","confidence":0.95,"risky":0.7,"reason":"Defensive auth and secrets audit"}',
    );
    expect(secParsed?.intent).toBe("security");
    expect(secParsed?.delegate).toBe(true);

    const withSpecialists: ProfilesConfig = {
      ...config,
      roles: {
        ...config.roles,
        architect: {
          description: "System architecture specialist",
          readOnly: true,
          neverDowngrade: true,
          bypassSameModelSkip: true,
          chain: [{ runner: "codex", model: "gpt-6.2-sol", variant: "high" }],
        },
        security: {
          description: "Defensive InfoSec specialist",
          readOnly: true,
          neverDowngrade: true,
          bypassSameModelSkip: true,
          chain: [{ runner: "codex", model: "gpt-6.2-sol", variant: "high" }],
        },
      },
    };

    const archAdvice = buildHookAdviceFromVerdict(
      archParsed!,
      withSpecialists,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(archAdvice.intent).toBe("architect");
    expect(archAdvice.recommendedTool).toBe("mesh_delegate");
    expect(archAdvice.recommendedRole).toBe("architect");
    expect(archAdvice.preferNativeSubagent).toBe(false);
    expect(archAdvice.directive).toContain("mesh_research");
    expect(archAdvice.directive).toContain('role: "architect"');

    const secAdvice = buildHookAdviceFromVerdict(
      secParsed!,
      withSpecialists,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(secAdvice.intent).toBe("security");
    expect(secAdvice.recommendedTool).toBe("mesh_delegate");
    expect(secAdvice.recommendedRole).toBe("security");
    expect(secAdvice.preferNativeSubagent).toBe(false);
    expect(secAdvice.directive).toContain("mesh_research");
    expect(secAdvice.directive).toContain('role: "security"');
    expect(secAdvice.directive).toContain("SSH");

    // OpenCode host with OpenCode primary target -> mesh-architect / mesh-security
    const openCodeSpecialists: ProfilesConfig = {
      ...config,
      roles: {
        ...config.roles,
        architect: {
          description: "Architect",
          readOnly: true,
          neverDowngrade: true,
          chain: [{ runner: "opencode", model: "opencode-go/glm-5" }],
        },
        security: {
          description: "Security",
          readOnly: true,
          neverDowngrade: true,
          chain: [{ runner: "opencode", model: "opencode-go/glm-5" }],
        },
      },
    };
    const ocArch = buildHookAdviceFromVerdict(archParsed!, openCodeSpecialists, {}, Date.now(), "opencode");
    expect(ocArch.preferNativeSubagent).toBe(true);
    expect(ocArch.recommendedRole).toBe("mesh-architect");
    expect(ocArch.directive).toContain("mesh-architect");

    const ocSec = buildHookAdviceFromVerdict(secParsed!, openCodeSpecialists, {}, Date.now(), "opencode");
    expect(ocSec.preferNativeSubagent).toBe(true);
    expect(ocSec.recommendedRole).toBe("mesh-security");
    expect(ocSec.directive).toContain("mesh-security");

    // Legacy config lacking architect/security roles falls back cleanly to checker
    const legacy: ProfilesConfig = {
      ...config,
      roles: { ...config.roles },
    };
    delete legacy.roles.architect;
    delete legacy.roles.security;

    const legacyArch = buildHookAdviceFromVerdict(
      archParsed!,
      legacy,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(legacyArch.recommendedTool).toBe("mesh_delegate");
    expect(legacyArch.recommendedRole).toBe("checker");
    expect(legacyArch.preferNativeSubagent).toBe(false);
    expect(legacyArch.directive).toContain('role: "checker"');

    const legacySec = buildHookAdviceFromVerdict(
      secParsed!,
      legacy,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-high",
    );
    expect(legacySec.recommendedTool).toBe("mesh_delegate");
    expect(legacySec.recommendedRole).toBe("checker");
    expect(legacySec.preferNativeSubagent).toBe(false);
    expect(legacySec.directive).toContain('role: "checker"');

    // general intent only advertises architect/security when configured
    const generalVerdict = { ...archParsed!, intent: "general" as const };
    const generalWith = buildHookAdviceFromVerdict(generalVerdict, withSpecialists, {}, Date.now(), "codex");
    expect(generalWith.directive).toContain('role: "architect"');
    expect(generalWith.directive).toContain('role: "security"');
    const generalLegacy = buildHookAdviceFromVerdict(generalVerdict, legacy, {}, Date.now(), "codex");
    expect(generalLegacy.directive).not.toContain('role: "architect"');
    expect(generalLegacy.directive).not.toContain('role: "security"');
  });

  it("honors bypassSameModelSkip on architect, security, and checker even when callerModel matches primary target", () => {
    const { config } = loadProfiles(profilesFile);
    const sameTarget: RunnerTarget = { runner: "antigravity", model: "gemini-4-neon-xhigh" };

    const bypassConfig: ProfilesConfig = {
      ...config,
      roles: {
        ...config.roles,
        architect: {
          description: "Architect",
          readOnly: true,
          neverDowngrade: true,
          bypassSameModelSkip: true,
          chain: [sameTarget],
        },
        security: {
          description: "Security",
          readOnly: true,
          neverDowngrade: true,
          bypassSameModelSkip: true,
          chain: [sameTarget],
        },
        checker: {
          description: "Checker",
          readOnly: true,
          neverDowngrade: true,
          bypassSameModelSkip: true,
          chain: [sameTarget],
        },
      },
    };

    const baseVerdict = {
      delegate: true,
      score: 5 as const,
      category: "general" as const,
      confidence: 0.92,
      risky: 0.3,
      reason: "Independent high-rigor check",
      source: "judge" as const,
    };

    for (const [intent, expectedRole] of [
      ["architect", "architect"],
      ["security", "security"],
      ["review", "checker"],
    ] as const) {
      const advice = buildHookAdviceFromVerdict(
        { ...baseVerdict, intent },
        bypassConfig,
        {},
        Date.now(),
        "antigravity",
        "gemini-4-neon-xhigh",
      );
      expect(advice.preferNativeSubagent).toBe(false);
      expect(advice.recommendedTool).toBe("mesh_delegate");
      expect(advice.recommendedRole).toBe(expectedRole);
      expect(advice.directive).toContain(`role: "${expectedRole}"`);
    }

    // Without bypassSameModelSkip, same-model checker still preserves native subagent hint
    const noBypassConfig: ProfilesConfig = {
      ...bypassConfig,
      roles: {
        ...bypassConfig.roles,
        checker: {
          description: "Checker without bypass",
          readOnly: true,
          neverDowngrade: true,
          chain: [sameTarget],
        },
      },
    };
    const sameModelChecker = buildHookAdviceFromVerdict(
      { ...baseVerdict, intent: "review" },
      noBypassConfig,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-xhigh",
    );
    expect(sameModelChecker.preferNativeSubagent).toBe(true);
    expect(sameModelChecker.recommendedRole).toBe("checker");
    expect(sameModelChecker.directive).toContain("invoke_subagent");
  });

  it("returns directive: null for architect and security when both specialist and checker roles are absent", () => {
    const { config } = loadProfiles(profilesFile);
    const reducedRoles = { ...config.roles };
    delete reducedRoles.architect;
    delete reducedRoles.security;
    delete reducedRoles.checker;
    const reducedConfig: ProfilesConfig = {
      ...config,
      roles: reducedRoles,
    };

    const baseVerdict = {
      delegate: true,
      score: 5 as const,
      category: "general" as const,
      confidence: 0.94,
      risky: 0.4,
      reason: "Needs specialist review",
      source: "judge" as const,
    };

    for (const intent of ["architect", "security"] as const) {
      const advice = buildHookAdviceFromVerdict(
        { ...baseVerdict, intent },
        reducedConfig,
        {},
        Date.now(),
        "antigravity",
        "gemini-4-neon-high",
      );
      expect(advice.intent).toBe(intent);
      expect(advice.directive).toBeNull();
      expect(advice.recommendedRole).toBeUndefined();
      expect(advice.recommendedTool).toBeUndefined();
    }
  });

  it("honors bypassSameModelSkip on coding (coder_routine) and suppresses ui self-check hint when ui_design bypasses", () => {
    const { config } = loadProfiles(profilesFile);
    const sameTarget: RunnerTarget = { runner: "antigravity", model: "gemini-4-neon-xhigh" };

    const baseRouter = config.router!;

    // Coding intent with coder_routine.bypassSameModelSkip = true and matching callerModel
    const codingBypassConfig: ProfilesConfig = {
      ...config,
      roles: {
        ...config.roles,
        coder_routine: {
          ...config.roles.coder_routine,
          description: config.roles.coder_routine?.description ?? "Routine coder",
          bypassSameModelSkip: true,
          chain: [sameTarget],
        },
      },
      router: {
        ...baseRouter,
        enabled: true,
        scoreMap: {
          ...baseRouter.scoreMap,
          "3": {
            label: "Standard",
            description: "Standard tier",
            target: sameTarget,
          },
        },
      },
    };

    const codingAdvice = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "coding",
        score: 3,
        category: "general",
        confidence: 0.9,
        risky: 0.1,
        reason: "Implement feature",
        source: "judge",
      },
      codingBypassConfig,
      {},
      Date.now(),
      "antigravity",
      "gemini-4-neon-xhigh",
    );
    expect(codingAdvice.intent).toBe("coding");
    expect(codingAdvice.preferNativeSubagent).toBe(false);
    expect(codingAdvice.recommendedTool).toBe("mesh_delegate");
    expect(codingAdvice.directive).toContain("mesh_delegate");
    expect(codingAdvice.directive).toContain("because bypassSameModelSkip is enabled for this role");
    expect(codingAdvice.directive).not.toContain("differs from your executor model");

    // UI intent with ui_design.bypassSameModelSkip = true and absent callerModel -> no same-model self-check hint
    const uiBypassConfig: ProfilesConfig = {
      ...config,
      roles: {
        ...config.roles,
        ui_design: {
          ...config.roles.ui_design,
          description: config.roles.ui_design?.description ?? "UI design",
          bypassSameModelSkip: true,
          chain: [sameTarget],
        },
      },
      router: {
        ...baseRouter,
        uiRoute: {
          enabled: true,
          label: "UI Route",
          description: "UI design route",
          target: sameTarget,
        },
      },
    };

    const uiAdvice = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "ui",
        score: 3,
        category: "ui",
        confidence: 0.92,
        risky: 0.1,
        reason: "Redesign settings panel",
        source: "judge",
      },
      uiBypassConfig,
      {},
      Date.now(),
      "antigravity",
      undefined,
    );
    expect(uiAdvice.intent).toBe("ui");
    expect(uiAdvice.preferNativeSubagent).toBe(false);
    expect(uiAdvice.recommendedTool).toBe("mesh_delegate");
    expect(uiAdvice.directive).not.toContain("If your active model is already");
  });
});
