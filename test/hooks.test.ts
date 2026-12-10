import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildHookJudgePrompt,
  evaluateHookPayloadAsync,
  isDeterministicSkip,
  parseHookJudgeOutput,
  selectHookJudgeTarget,
} from "../src/hooks.ts";
import { loadProfiles } from "../src/config.ts";
import { installHooks } from "../src/installer.ts";
import { applyPreset } from "../src/presets.ts";
import { classifyTask } from "../src/router.ts";
import type { RunRequest, RunResult } from "../src/types.ts";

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
    ) as Record<string, { PreInvocation: Array<{ command: string; timeout: number }> }>;
    expect(agyHooks["agent-mesh-router"]?.PreInvocation).toHaveLength(1);
    expect(agyHooks["agent-mesh-router"]?.PreInvocation[0]?.command).toBe(
      `${binPath} hook antigravity`,
    );
    expect(agyHooks["agent-mesh-router"]?.PreInvocation[0]?.timeout).toBe(15);

    const codexHooks = JSON.parse(
      readFileSync(join(fakeHome, ".codex", "hooks.json"), "utf8"),
    ) as {
      description: string;
      hooks: {
        PreToolUse: unknown[];
        UserPromptSubmit: Array<{ hooks: Array<{ command: string; timeout: number }> }>;
      };
    };
    expect(codexHooks.description).toBe("Existing guard");
    expect(codexHooks.hooks.PreToolUse).toHaveLength(1);
    expect(codexHooks.hooks.UserPromptSubmit).toHaveLength(1);
    expect(codexHooks.hooks.UserPromptSubmit[0]?.hooks[0]?.command).toBe(`${binPath} hook codex`);
    expect(codexHooks.hooks.UserPromptSubmit[0]?.hooks[0]?.timeout).toBe(15);

    const claudeSettings = JSON.parse(
      readFileSync(join(fakeHome, ".claude", "settings.json"), "utf8"),
    ) as {
      outputStyle: string;
      modelSettings: Record<string, unknown>;
      hooks: { UserPromptSubmit: Array<{ hooks: Array<{ command: string; timeout: number }> }> };
    };
    expect(claudeSettings.outputStyle).toBe("Concise");
    expect(claudeSettings.modelSettings["claude-opus-5-5"]).toBeDefined();
    expect(claudeSettings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(claudeSettings.hooks.UserPromptSubmit[0]?.hooks[0]?.command).toBe(
      `${binPath} hook claude`,
    );
    expect(claudeSettings.hooks.UserPromptSubmit[0]?.hooks[0]?.timeout).toBe(15);

    const ocPluginPath = join(fakeHome, ".config", "opencode", "plugins", "agent-mesh-hook.js");
    expect(existsSync(ocPluginPath)).toBe(true);
    const ocSrc = readFileSync(ocPluginPath, "utf8");
    expect(ocSrc).toContain(binPath);
    expect(ocSrc).toContain("AGENT_MESH_SUBAGENT");
    expect(ocSrc).toContain("experimental.chat.system.transform");
    expect(ocSrc).toContain("14000");
  });
});
