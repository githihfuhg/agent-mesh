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
} from "../src/hooks.ts";
import { loadChatTitles } from "../src/chat-titles.ts";
import { loadProfiles, resolveRouterConfig } from "../src/config.ts";
import { installHooks } from "../src/installer.ts";
import { applyPreset } from "../src/presets.ts";
import { classifyTask } from "../src/router.ts";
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

  it("bails out cleanly with {} when AGENT_MESH_SUBAGENT=1 or AGENT_MESH_DISABLE_HOOKS=1", () => {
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

    for (const env of [
      { AGENT_MESH_SUBAGENT: "1" },
      { AGENT_MESH_DISABLE_HOOKS: "1" },
    ]) {
      expect(evaluatePreToolUseHook("antigravity", agyPayload, { env })).toEqual({});
      expect(evaluatePreToolUseHook("claude", claudePayload, { env })).toEqual({});
      expect(evaluatePreToolUseHook("codex", claudePayload, { env })).toEqual({});
      expect(evaluatePreToolUseHook("opencode", claudePayload, { env })).toEqual({});
    }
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

    // On antigravity-100, Score 2 on gemini-4-hydrogen-high has no lower tier that differs,
    // so it recommends explicit role: "coder_routine" (neon-medium) instead of autoRoute: true.
    applyPreset("antigravity-100", {
      profilesPath: profilesFile,
      userDir: join(tempDir, "presets"),
    });
    const { config: agy100 } = loadProfiles(profilesFile);
    const score2Hydrogen = buildHookAdviceFromVerdict(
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
      "gemini-4-hydrogen-high",
    );
    expect(score2Hydrogen.directive).toContain('role: "coder_routine"');
    expect(score2Hydrogen.directive).not.toContain("autoRoute: true");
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
    expect(cached[0]?.judgeModel).toBe("gemini-4-hydrogen-medium");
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

  it("reserves an even budget slice per candidate for 3-target hook judge chains", async () => {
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
      { runner: "antigravity", model: "gemini-4-hydrogen-low", timeoutMs: 45_000 },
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
    // Each non-last candidate is capped to an even 1/3 slice: no single one can starve the last.
    expect(attemptTimeouts[0]).toBe(3_000);
    expect(attemptTimeouts[1]).toBe(3_000);
    expect(attemptTimeouts[2]!).toBeGreaterThan(0);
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
});
