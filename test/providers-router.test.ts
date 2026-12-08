import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfiles, resolveRouterConfig } from "../src/config.ts";
import { parseCodexModelsCache } from "../src/providers.ts";
import {
  authFixCommandFor,
  isAuthError,
  isNotInstalledError,
  loadQuotaState,
  orderTargetsByHealth,
  providerKey,
  recordAuthError,
} from "../src/quota.ts";
import { applyRouterPolicy, parseJudgeOutput } from "../src/router.ts";
import { parseAgyJsonOutput, parseAgyModelsOutput } from "../src/runners/antigravity.ts";
import { executeWithFallback } from "../src/runners/index.ts";
import type { RunnerTarget } from "../src/types.ts";

describe("providers, auth errors & complexity router", () => {
  let tempHome = "";

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agent-mesh-pr-"));
  });

  afterEach(() => {
    if (tempHome) rmSync(tempHome, { recursive: true, force: true });
  });

  it("classifies auth and not-installed errors separately", () => {
    expect(isAuthError("HTTP 401 Unauthorized: invalid_api_key")).toBe(true);
    expect(isAuthError("Not logged in. Please run codex login")).toBe(true);
    expect(isAuthError("429 Too Many Requests")).toBe(false);

    expect(isNotInstalledError("ENOENT: executable not found")).toBe(true);
    expect(isNotInstalledError("codex: command not found")).toBe(true);
  });

  it("keys OpenCode auth errors by sub-provider without blocking other OpenCode models", () => {
    const quotaFile = join(tempHome, "quota.json");
    const openaiViaOc: RunnerTarget = { runner: "opencode", model: "openai/gpt-6.1-sol" };
    const freeViaOc: RunnerTarget = { runner: "opencode", model: "opencode/deepseek-v4.1-flash-free" };
    const codexDirect: RunnerTarget = { runner: "codex", model: "gpt-6.1-sol" };

    expect(providerKey(openaiViaOc)).toBe("opencode-provider:openai");
    expect(providerKey(freeViaOc)).toBe("opencode-provider:opencode");
    expect(providerKey(codexDirect)).toBe("provider:codex");

    recordAuthError(openaiViaOc, "401 Unauthorized", quotaFile);
    const state = loadQuotaState(quotaFile);
    const ordered = orderTargetsByHealth([openaiViaOc, freeViaOc, codexDirect], state);

    expect(ordered.blockedAuth.map((b) => b.target.model)).toEqual(["openai/gpt-6.1-sol"]);
    expect(ordered.ready.map((t) => `${t.runner}:${t.model}`)).toEqual([
      "opencode:opencode/deepseek-v4.1-flash-free",
      "codex:gpt-6.1-sol",
    ]);
  });

  it("parses codex models_cache.json filtering hidden models", () => {
    const models = parseCodexModelsCache({
      models: [
        { slug: "gpt-6.2-sol", visibility: "list" },
        { slug: "gpt-reserve", visibility: "hide" },
        { slug: "gpt-6.1-sol", visibility: "list" },
      ],
    });
    expect(models).toEqual(["gpt-6.2-sol", "gpt-6.1-sol"]);
  });

  it("parses judge JSON and enforces router guardrails (risk escalation, coding floor, checker floor, confidence)", () => {
    const { config } = loadProfiles();
    const router = resolveRouterConfig(config);
    const coderRole = config.roles.coder_routine!;
    const checkerRole = config.roles.checker!;

    // Valid JSON parse
    const parsed = parseJudgeOutput('```json\n{"score": 2, "confidence": 0.9, "risky": 0.1, "reason": "small edit"}\n```');
    expect(parsed).not.toBeNull();
    expect(parsed!.score).toBe(2);

    // High confidence score 2 on coder_routine -> stays at 2
    const coder2 = applyRouterPolicy(parsed, coderRole, "coder_routine", router);
    expect(coder2.judge.effectiveScore).toBe(2);
    expect(coder2.chain[0]?.model).toBe(router.scoreMap["2"].target.model);

    // Low confidence on score 1 for coder_routine -> held at 3
    const lowConf = parseJudgeOutput('{"score": 1, "confidence": 0.4, "risky": 0.1, "reason": "uncertain"}');
    const held = applyRouterPolicy(lowConf, coderRole, "coder_routine", router);
    expect(held.judge.effectiveScore).toBe(3);

    // Checker neverDowngrade floor -> minCheckerScore (4)
    const checkerLow = applyRouterPolicy(parsed, checkerRole, "checker", router);
    expect(checkerLow.judge.effectiveScore).toBe(4);
    expect(checkerLow.chain[0]?.variant).toBe("high");

    // High risk -> escalates to 5 (using variant high, not max)
    const risky = parseJudgeOutput('{"score": 2, "confidence": 0.9, "risky": 0.85, "reason": "prod db migration"}');
    const escalated = applyRouterPolicy(risky, coderRole, "coder_routine", router);
    expect(escalated.judge.effectiveScore).toBe(5);
    expect(escalated.chain[0]?.variant).toBe("high");

    // Bad judge JSON -> fail-open to role default chain
    const bad = parseJudgeOutput("not json at all");
    const failOpen = applyRouterPolicy(bad, coderRole, "coder_routine", router);
    expect(failOpen.judge.effectiveScore).toBe(0);
    expect(failOpen.chain[0]?.model).toBe(coderRole.chain[0]?.model);

    // UI category -> routes to uiRoute.target unless high-risk or checker
    const uiParsed = parseJudgeOutput(
      '{"score": 3, "category": "ui", "confidence": 0.92, "risky": 0.1, "reason": "dashboard styling"}',
    );
    expect(uiParsed?.category).toBe("ui");
    const customUiRouter = {
      ...router,
      uiRoute: {
        ...router.uiRoute!,
        target: { runner: "antigravity" as const, model: "gemini-pro-ui", variant: "high" as const },
      },
    };
    const uiRouted = applyRouterPolicy(uiParsed, coderRole, "coder_routine", customUiRouter);
    expect(uiRouted.judge.category).toBe("ui");
    expect(uiRouted.judge.matchedRoute).toBe("ui");
    expect(uiRouted.chain[0]?.model).toBe("gemini-pro-ui");

    // Checker neverDowngrade keeps checker chain over uiRoute
    const checkerUi = applyRouterPolicy(uiParsed, checkerRole, "checker", customUiRouter);
    expect(checkerUi.judge.matchedRoute).toBe("score");
    expect(checkerUi.judge.effectiveScore).toBeGreaterThanOrEqual(router.minCheckerScore);

    // High-risk UI edit escalates to score 5 instead of downgrading
    const riskyUi = parseJudgeOutput(
      '{"score": 2, "category": "ui", "confidence": 0.9, "risky": 0.9, "reason": "payment form auth"}',
    );
    const escalatedUi = applyRouterPolicy(riskyUi, coderRole, "coder_routine", customUiRouter);
    expect(escalatedUi.judge.effectiveScore).toBe(5);
    expect(escalatedUi.judge.matchedRoute).toBe("score");
  });

  it("auto-routes via judge, skips auth_error target, and records judge + errorKind in ledger", async () => {
    const { config } = loadProfiles();
    const quotaFile = join(tempHome, "quota.json");
    const ledgerFile = join(tempHome, "ledger.jsonl");

    let runCalls = 0;
    const res = await executeWithFallback({
      op: "delegate",
      role: "auto",
      autoRoute: true,
      prompt: "Implement complex multi-file auth migration",
      cwd: tempHome,
      config,
      quotaPath: quotaFile,
      ledgerFilePath: ledgerFile,
      judgeRunnerFn: async (req) => ({
        ok: true,
        runner: req.target.runner,
        model: req.target.model,
        output: '{"score": 4, "confidence": 0.88, "risky": 0.2, "reason": "cross-module change"}',
        durationMs: 50,
        exitCode: 0,
        rateLimited: false,
        errorKind: "none",
      }),
      runTargetFn: async (req) => {
        runCalls += 1;
        if (runCalls === 1) {
          return {
            ok: false,
            runner: req.target.runner,
            model: req.target.model,
            output: "Not logged in",
            durationMs: 40,
            exitCode: 1,
            rateLimited: false,
            errorKind: "auth_error",
            authFixCommand: "codex login",
            error: "Not logged in",
          };
        }
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          variant: req.target.variant,
          output: "Implemented cleanly",
          durationMs: 200,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    expect(res.result.ok).toBe(true);
    expect(res.fallbackUsed).toBe(true);
    expect(res.judge?.effectiveScore).toBe(4);
    expect(res.result.runner).toBe("opencode");

    const quota = loadQuotaState(quotaFile);
    expect(quota["provider:codex"]?.authError).toBe(true);
    expect(quota["provider:codex"]?.authFixCommand).toBe("codex login");

    const ledgerLines = readFileSync(ledgerFile, "utf8").trim().split("\n");
    expect(ledgerLines).toHaveLength(2);
    expect(JSON.parse(ledgerLines[0]!).errorKind).toBe("auth_error");
    expect(JSON.parse(ledgerLines[1]!).judge.effectiveScore).toBe(4);
  });

  it("parses agy CLI models/json outputs and keys antigravity provider", () => {
    expect(providerKey({ runner: "antigravity", model: "flash" })).toBe("provider:antigravity");
    expect(authFixCommandFor("antigravity")).toBe("agy");

    const parsedModels = parseAgyModelsOutput(`
Available models:
- gemini-3.8-flash
- gemini-4-pro (default)
| flash_lite | fast tier |
`);
    expect(parsedModels).toEqual(["gemini-3.8-flash", "gemini-4-pro", "flash_lite"]);

    const parsedJson = parseAgyJsonOutput(
      JSON.stringify({
        result: "Checked src/app.ts:12",
        is_error: false,
        usage: { input_tokens: 150, output_tokens: 30 },
        total_cost_usd: 0,
      }),
    );
    expect(parsedJson.text).toBe("Checked src/app.ts:12");
    expect(parsedJson.isError).toBe(false);
    expect(parsedJson.usage).toEqual({
      inputTokens: 150,
      outputTokens: 30,
      costUsd: 0,
    });
  });
});
