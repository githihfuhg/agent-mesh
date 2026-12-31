import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfiles, resolveRouterConfig } from "../src/config.ts";
import { exampleProfilesPath } from "../src/paths.ts";
import { parseCodexModelsCache, probeAntigravity } from "../src/providers.ts";
import {
  authFixCommandFor,
  isAuthError,
  isNotInstalledError,
  loadQuotaState,
  orderTargetsByHealth,
  providerKey,
  recordAuthError,
  targetKey,
} from "../src/quota.ts";
import {
  applyRouterPolicy,
  classifyTask,
  parseJudgeOutput,
  resolveJudgeChain,
  runJudgeWithFallback,
} from "../src/router.ts";
import { buildAntigravityRunArgs, parseAgyJsonOutput, parseAgyModelsOutput } from "../src/runners/antigravity.ts";
import { parseCodexJsonOutput } from "../src/runners/codex.ts";
import { executeWithFallback } from "../src/runners/index.ts";
import { classifyRunResult } from "../src/runners/shared.ts";
import type { QuotaEntry, RoleConfig, RunRequest, RunResult, RunnerTarget } from "../src/types.ts";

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
    const { config } = loadProfiles(exampleProfilesPath());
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
    expect(failOpen.judge.matchedRoute).toBe("role");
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
    expect(checkerUi.judge.matchedRoute).toBe("role");
    expect(checkerUi.chain).toEqual(checkerRole.chain);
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
    const { config } = loadProfiles(exampleProfilesPath());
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

    const parsedWithSpinner = parseAgyModelsOutput(
      "\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
    );
    expect(parsedWithSpinner).toEqual(["gemini-4-neon-high", "claude-opus-5-5-high"]);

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
      totalTokens: 180,
      costUsd: 0,
    });
  });

  it("handles slow agy models without 8s cap and never surfaces spinner text on timeout", async () => {
    let seenTimeoutMs = 0;

    const timedOut = await probeAntigravity(tempHome, {}, 25_000, {
      resolveBinaryFn: () => "/opt/homebrew/bin/agy",
      runSubprocessFn: async (_cmd, opts) => {
        seenTimeoutMs = opts.timeoutMs;
        return {
          exitCode: 124,
          stdout: "",
          stderr: "Fetching available models...\n",
          durationMs: 25_000,
          timedOut: true,
        };
      },
    });

    expect(seenTimeoutMs).toBe(25_000);
    expect(timedOut.authStatus).toBe("unknown");
    expect(timedOut.authenticated).toBe(false);
    expect(timedOut.models).toEqual(["pro", "flash", "flash_lite"]);
    expect(timedOut.authDetail).not.toContain("Fetching available models");
    expect(timedOut.authDetail).toMatch(/timed out/i);

    const ok = await probeAntigravity(tempHome, {}, 25_000, {
      resolveBinaryFn: () => "/opt/homebrew/bin/agy",
      runSubprocessFn: async () => ({
        exitCode: 0,
        stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
        stderr: "Fetching available models...\n",
        durationMs: 9_800,
        timedOut: false,
      }),
    });

    expect(ok.authStatus).toBe("ok");
    expect(ok.authenticated).toBe(true);
    expect(ok.models).toEqual([
      "gemini-4-neon-high",
      "claude-opus-5-5-high",
      "pro",
      "flash",
      "flash_lite",
    ]);

    const authErr = await probeAntigravity(tempHome, {}, 25_000, {
      resolveBinaryFn: () => "/opt/homebrew/bin/agy",
      runSubprocessFn: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "Fetching available models...\nPlease sign in with agy\n",
        durationMs: 1_200,
        timedOut: false,
      }),
    });

    expect(authErr.authStatus).toBe("auth_error");
    expect(authErr.authDetail).toBe("Please sign in with agy");
  });

  it("never misclassifies successful assistant output mentioning auth/rate-limit terms and catches real/silent failures accurately", () => {
    // 1. Successful structured opencode research report mentioning 401/403/429/rate_limit/ENOENT + harmless stderr warning
    const okResearch = classifyRunResult({
      runner: "opencode",
      timedOut: false,
      exitCode: 0,
      hasExplicitError: false,
      errorText: "! permission requested: external_directory (/Users/x/.agent-mesh/*); auto-rejecting",
      outputText:
        "## Findings\n- src/quota.ts:12 checks 401 / 403 / authError / token expired / 429 rate_limit / ENOENT.",
      structuredOutput: true,
    });
    expect(okResearch).toEqual({ ok: true, errorKind: "none", rateLimited: false });

    // 2. Plain-text CLI error printed to stdout with exit 0 -> still caught as auth_error
    const plainAuth = classifyRunResult({
      runner: "opencode",
      timedOut: false,
      exitCode: 0,
      hasExplicitError: false,
      errorText: "",
      outputText: "HTTP 401 Unauthorized",
      structuredOutput: false,
    });
    expect(plainAuth).toEqual({
      ok: false,
      errorKind: "auth_error",
      rateLimited: false,
      authFixCommand: "opencode auth login",
    });

    // 3. Fatal stderr error with exit 0 is NOT masked by partial output
    const maskedStderr = classifyRunResult({
      runner: "opencode",
      timedOut: false,
      exitCode: 0,
      hasExplicitError: false,
      errorText: "HTTP 429 Too Many Requests",
      outputText: "Finished reading two files.",
      structuredOutput: true,
    });
    expect(maskedStderr).toEqual({ ok: false, errorKind: "rate_limited", rateLimited: true });

    // 4. Failed run with terminal 429 in errorText + partial prose mentioning ENOENT/401 -> stays rate_limited
    const partialProse = classifyRunResult({
      runner: "codex",
      timedOut: false,
      exitCode: 1,
      hasExplicitError: true,
      errorText: "HTTP 429 Too Many Requests",
      outputText: "The docs mention ENOENT and HTTP 401 errors.",
      structuredOutput: true,
    });
    expect(partialProse).toEqual({ ok: false, errorKind: "rate_limited", rateLimited: true });

    // 5. Headless agy exit 0 with EMPTY stdout and jetski permission denial on stderr -> execution_error (NOT ok!)
    const agyDenied = classifyRunResult({
      runner: "antigravity",
      timedOut: false,
      exitCode: 0,
      hasExplicitError: false,
      errorText:
        'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.',
      outputText: "",
      structuredOutput: false,
    });
    expect(agyDenied).toEqual({ ok: false, errorKind: "execution_error", rateLimited: false });

    // 6. Empty successful response with benign stderr warning stays ok
    const benignEmpty = classifyRunResult({
      runner: "claude",
      timedOut: false,
      exitCode: 0,
      hasExplicitError: false,
      errorText: "warning: optional plugin unavailable",
      outputText: "",
      structuredOutput: true,
    });
    expect(benignEmpty).toEqual({ ok: true, errorKind: "none", rateLimited: false });

    // 7. buildAntigravityRunArgs enforces read-only sandbox + deny write_file(*) in plan mode, never bypasses approvals
    const agyPlanArgs = buildAntigravityRunArgs("/opt/homebrew/bin/agy", {
      prompt: "Inspect repo",
      cwd: tempHome,
      target: { runner: "antigravity", model: "gemini-4-hydrogen-low" },
      readOnly: true,
    });
    expect(agyPlanArgs).not.toContain("--dangerously-skip-permissions");
    expect(agyPlanArgs).toContain("--mode");
    expect(agyPlanArgs).toContain("plan");
    expect(agyPlanArgs).toContain("--sandbox");
    const settingsIdx = agyPlanArgs.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThan(-1);
    const parsedSettings = JSON.parse(agyPlanArgs[settingsIdx + 1]!) as {
      permissions: { allow: string[]; deny: string[] };
    };
    expect(parsedSettings.permissions.deny).toContain("write_file(*)");
    expect(parsedSettings.permissions.allow).toContain("command(rg)");

    const agyWriteArgs = buildAntigravityRunArgs("/opt/homebrew/bin/agy", {
      prompt: "Edit code",
      cwd: tempHome,
      target: { runner: "antigravity", model: "gemini-4-neon-medium" },
      readOnly: false,
    });
    expect(agyWriteArgs).not.toContain("--dangerously-skip-permissions");
    expect(agyWriteArgs).toContain("--mode");
    expect(agyWriteArgs).toContain("auto");
    expect(agyWriteArgs).toContain("--sandbox");

    // 8. parseAgyJsonOutput handles non-SUCCESS statuses, error detail, and nested NDJSON results
    const agyErr = parseAgyJsonOutput(
      JSON.stringify({ status: "ERROR", response: "", error: "HTTP 429 Too Many Requests" }),
    );
    expect(agyErr.isError).toBe(true);
    expect(agyErr.errorText).toBe("HTTP 429 Too Many Requests");
    expect(
      classifyRunResult({
        runner: "antigravity",
        timedOut: false,
        exitCode: 0,
        hasExplicitError: agyErr.isError,
        errorText: agyErr.errorText ?? "",
        outputText: agyErr.text,
        structuredOutput: Boolean(agyErr.sawJson),
      }),
    ).toEqual({ ok: false, errorKind: "rate_limited", rateLimited: true });

    const agyCanceled = parseAgyJsonOutput(JSON.stringify({ status: "CANCELED", response: "" }));
    expect(agyCanceled.isError).toBe(true);

    const agyNdjsonNested = parseAgyJsonOutput(
      [
        JSON.stringify({ event: "init" }),
        JSON.stringify({
          event: "result",
          result: { status: "INTERRUPTED", response: "", error: "401 unauthorized" },
        }),
      ].join("\n"),
    );
    expect(agyNdjsonNested.isError).toBe(true);
    expect(agyNdjsonNested.errorText).toBe("401 unauthorized");

    // 9. parseCodexJsonOutput ignores recovered reconnect notices, catches message-less turn.failed,
    // and keeps sawJson empty text separate from raw progress JSON.
    const recovered = parseCodexJsonOutput(
      [
        JSON.stringify({ type: "error", message: "Reconnecting... 1/5 (HTTP 429 Too Many Requests)" }),
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done" } }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n"),
    );
    expect(recovered.hasError).toBeUndefined();
    expect(recovered.errorText).toBeUndefined();
    expect(recovered.text).toBe("Done");

    const messageLessFail = parseCodexJsonOutput(
      [
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Partial" } }),
        JSON.stringify({ type: "turn.failed" }),
      ].join("\n"),
    );
    expect(messageLessFail.hasError).toBe(true);
    expect(messageLessFail.errorText).toBe("Codex turn failed");

    const progressOnly = parseCodexJsonOutput(JSON.stringify({ type: "turn.started" }));
    expect(progressOnly.sawJson).toBe(true);
    expect(progressOnly.text).toBe("");
  });

  it("classifyTask falls back to judgeFallback[0] on rate-limited primary and records winning judgeModel", async () => {
    const { config } = loadProfiles(exampleProfilesPath());
    const primary: RunnerTarget = { runner: "opencode", model: "opencode-go/primary-judge" };
    const fallback1: RunnerTarget = { runner: "antigravity", model: "gemini-4-hydrogen-low" };
    const customConfig = {
      ...config,
      router: {
        ...resolveRouterConfig(config),
        judge: primary,
        judgeFallback: [fallback1],
      },
    };

    const calledModels: string[] = [];
    const routed = await classifyTask({
      task: "Add a simple helper function",
      role: "coder_routine",
      cwd: tempHome,
      config: customConfig,
      runTargetFn: async (req) => {
        calledModels.push(req.target.model ?? req.target.runner);
        if (req.target.model === primary.model) {
          return {
            ok: false,
            runner: req.target.runner,
            model: req.target.model,
            output: "",
            durationMs: 25,
            exitCode: 1,
            rateLimited: true,
            errorKind: "rate_limited",
            error: "429 Too Many Requests",
          };
        }
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 2, "category": "general", "confidence": 0.9, "risky": 0.1, "reason": "small helper"}',
          durationMs: 30,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    expect(calledModels).toEqual([primary.model!, fallback1.model!]);
    expect(routed.judge.effectiveScore).toBe(2);
    expect(routed.judge.judgeModel).toBe(fallback1.model);
  });

  it("classifyTask caps a 45s primary so 2- and 3-target judge chains leave fallback budget", async () => {
    const { config } = loadProfiles(exampleProfilesPath());
    const makeOk = (req: RunRequest): RunResult => ({
      ok: true,
      runner: req.target.runner,
      model: req.target.model,
      output: '{"score": 3, "category": "general", "confidence": 0.9, "risky": 0.2, "reason": "budget test"}',
      durationMs: 5,
      exitCode: 0,
      rateLimited: false,
      errorKind: "none",
    });

    // 2-target chain: the primary may only spend 60% of the shared 45s budget.
    const primary2: RunnerTarget = {
      runner: "opencode",
      model: "opencode-go/primary-judge",
      timeoutMs: 45_000,
    };
    const fallback2: RunnerTarget = {
      runner: "codex",
      model: "gpt-6.1-sol-mini",
      timeoutMs: 45_000,
    };
    const twoConfig = {
      ...config,
      router: {
        ...resolveRouterConfig(config),
        judge: primary2,
        judgeFallback: [fallback2],
      },
    };
    const twoTimeouts: number[] = [];
    await classifyTask({
      task: "Add a helper function",
      role: "coder_routine",
      cwd: tempHome,
      config: twoConfig,
      totalTimeoutMs: 45_000,
      runTargetFn: async (req) => {
        twoTimeouts.push(req.timeoutMs ?? Number.POSITIVE_INFINITY);
        return makeOk(req);
      },
    });
    expect(twoTimeouts[0]).toBe(Math.floor(45_000 * 0.6));
    expect(twoTimeouts).toHaveLength(1);

    // 3-target chain: every non-last candidate is capped to an even slice of the budget.
    const primary3: RunnerTarget = {
      runner: "opencode",
      model: "opencode-go/primary-judge",
      timeoutMs: 45_000,
    };
    const fallback3a: RunnerTarget = {
      runner: "codex",
      model: "gpt-6.1-sol-mini",
      timeoutMs: 45_000,
    };
    const fallback3b: RunnerTarget = {
      runner: "antigravity",
      model: "gemini-4-hydrogen-low",
      timeoutMs: 45_000,
    };
    const threeConfig = {
      ...config,
      router: {
        ...resolveRouterConfig(config),
        judge: primary3,
        judgeFallback: [fallback3a, fallback3b],
      },
    };
    const threeTimeouts: number[] = [];
    await classifyTask({
      task: "Add a helper function",
      role: "coder_routine",
      cwd: tempHome,
      config: threeConfig,
      totalTimeoutMs: 45_000,
      runTargetFn: async (req) => {
        threeTimeouts.push(req.timeoutMs ?? Number.POSITIVE_INFINITY);
        // Force the first two candidates to fail so the last one always runs.
        if (threeTimeouts.length < 3) {
          return {
            ok: false,
            runner: req.target.runner,
            model: req.target.model,
            output: "",
            durationMs: 1,
            exitCode: 1,
            rateLimited: false,
            errorKind: "timeout" as const,
            error: "timed out",
          };
        }
        return makeOk(req);
      },
    });
    expect(threeTimeouts[0]).toBe(Math.floor(45_000 / 3));
    expect(threeTimeouts[1]).toBe(Math.floor(45_000 / 3));
    expect(threeTimeouts).toHaveLength(3);
  });

  it("returns a valid judge verdict even when quota persistence is unwritable", async () => {
    // Seed a real quota file with an expired cooldown for the winning target so `recordSuccess`
    // loads the entry and actually takes the write path, then make the parent dir read-only so
    // that write fails - proving the router's try/catch preserves the parsed verdict.
    const quotaDir = join(tempHome, "quota-dir");
    mkdirSync(quotaDir, { recursive: true });
    const unwritableQuotaPath = join(quotaDir, "quota.json");

    const target: RunnerTarget = { runner: "codex", model: "gpt-6.1-sol-mini" };
    const tKey = targetKey(target);
    const expiredCooldownUntil = Date.now() - 60_000;
    const seededState: Record<string, QuotaEntry> = {
      [tKey]: {
        key: tKey,
        failures: 1,
        cooldownUntil: expiredCooldownUntil,
        lastError: "429 rate limited",
        updatedAt: new Date(Date.now() - 120_000).toISOString(),
      },
    };
    writeFileSync(unwritableQuotaPath, `${JSON.stringify(seededState, null, 2)}\n`, "utf8");

    try {
      chmodSync(quotaDir, 0o555);
      const res = await runJudgeWithFallback({
        targets: [target],
        prompt: "Classify task",
        cwd: tempHome,
        recordQuota: true,
        quotaPath: unwritableQuotaPath,
        parse: parseJudgeOutput,
        runTargetFn: async (req) => ({
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 5, "category": "general", "confidence": 0.95, "risky": 0.9, "reason": "risky refactor"}',
          durationMs: 10,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none" as const,
        }),
      });

      expect(res.parsed).not.toBeNull();
      expect(res.parsed?.score).toBe(5);
      expect(res.parsed?.risky).toBe(0.9);
      expect(res.attempts.map((a) => a.outcome)).toEqual(["ok"]);
      // The write must have failed, so the seeded entry is still on disk untouched.
      expect(loadQuotaState(unwritableQuotaPath)[tKey]?.cooldownUntil).toBe(expiredCooldownUntil);
    } finally {
      // Restore write perms so afterEach's recursive cleanup can remove the temp dir.
      chmodSync(quotaDir, 0o755);
    }
  });

  it("classifyTask falls back to judgeFallback[0] when primary judge returns unparseable output", async () => {
    const { config } = loadProfiles(exampleProfilesPath());
    const primary: RunnerTarget = { runner: "opencode", model: "opencode-go/primary-judge" };
    const fallback1: RunnerTarget = { runner: "codex", model: "gpt-6.1-sol-mini" };
    const customConfig = {
      ...config,
      router: {
        ...resolveRouterConfig(config),
        judge: primary,
        judgeFallback: [fallback1],
      },
    };

    const calledModels: string[] = [];
    const routed = await classifyTask({
      task: "Refactor config parser",
      role: "coder_routine",
      cwd: tempHome,
      config: customConfig,
      runTargetFn: async (req) => {
        calledModels.push(req.target.model ?? req.target.runner);
        if (req.target.model === primary.model) {
          return {
            ok: true,
            runner: req.target.runner,
            model: req.target.model,
            output: "not valid json",
            durationMs: 20,
            exitCode: 0,
            rateLimited: false,
            errorKind: "none",
          };
        }
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 3, "category": "general", "confidence": 0.85, "risky": 0.2, "reason": "moderate refactor"}',
          durationMs: 25,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    expect(calledModels).toEqual([primary.model!, fallback1.model!]);
    expect(routed.judge.effectiveScore).toBe(3);
    expect(routed.judge.judgeModel).toBe(fallback1.model);
  });

  it("runJudgeWithFallback skips cooling/auth-blocked targets without calling runTargetFn and fails open when all are blocked", async () => {
    const now = 1_700_000_000_000;
    const primary: RunnerTarget = { runner: "opencode", model: "opencode-go/mimo-v2-pro" };
    const authBlockedTarget: RunnerTarget = { runner: "codex", model: "gpt-6.1-sol" };
    const healthyTarget: RunnerTarget = { runner: "antigravity", model: "gemini-4-hydrogen-low" };

    const quotaState: Record<string, QuotaEntry> = {
      [targetKey(primary)]: {
        key: targetKey(primary),
        failures: 1,
        cooldownUntil: now + 60_000,
        lastError: "429 Too Many Requests",
        updatedAt: new Date(now).toISOString(),
      },
      [providerKey(authBlockedTarget)]: {
        key: providerKey(authBlockedTarget),
        failures: 1,
        cooldownUntil: 0,
        authError: true,
        authFixCommand: "codex login",
        lastError: "401 Unauthorized",
        updatedAt: new Date(now).toISOString(),
      },
    };

    const called: string[] = [];
    const res = await runJudgeWithFallback({
      targets: [primary, authBlockedTarget, healthyTarget],
      prompt: "Classify task",
      cwd: tempHome,
      quotaState,
      now,
      parse: parseJudgeOutput,
      runTargetFn: async (req) => {
        called.push(`${req.target.runner}:${req.target.model}`);
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 2, "category": "general", "confidence": 0.9, "risky": 0.1, "reason": "simple"}',
          durationMs: 15,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    expect(called).toEqual(["antigravity:gemini-4-hydrogen-low"]);
    expect(res.parsed?.score).toBe(2);
    expect(res.target).toEqual(healthyTarget);
    expect(res.fallbackUsed).toBe(true);
    expect(res.attempts.map((a) => a.outcome)).toEqual(["skipped", "skipped", "ok"]);

    // All candidates blocked/cooling -> fails open with parsed: null
    const calledWhenAllBlocked: string[] = [];
    const allBlocked = await runJudgeWithFallback({
      targets: [primary, authBlockedTarget],
      prompt: "Classify task",
      cwd: tempHome,
      quotaState,
      now,
      parse: parseJudgeOutput,
      runTargetFn: async (req) => {
        calledWhenAllBlocked.push(`${req.target.runner}:${req.target.model}`);
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 1}',
          durationMs: 10,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    expect(calledWhenAllBlocked).toEqual([]);
    expect(allBlocked.parsed).toBeNull();
    expect(allBlocked.fallbackUsed).toBe(false);
    expect(allBlocked.attempts.map((a) => a.outcome)).toEqual(["skipped", "skipped"]);

    // resolveJudgeChain deduplicates primary + judgeFallback
    const { config } = loadProfiles(exampleProfilesPath());
    const baseRouter = resolveRouterConfig(config);
    const deduped = resolveJudgeChain({
      ...baseRouter,
      judge: primary,
      judgeFallback: [primary, healthyTarget, healthyTarget],
    });
    expect(deduped).toEqual([primary, healthyTarget]);
  });

  it("applyRouterPolicy preserves manual_tester chain for normal/UI/low-confidence tasks and escalates high-risk tasks to Tier 5", () => {
    const { config } = loadProfiles(exampleProfilesPath());
    const router = resolveRouterConfig(config);
    const manualTesterRole: RoleConfig = {
      description: "Cheap Playwright/browser manual tester",
      chain: [
        { runner: "opencode", model: "opencode-go/glm-5", variant: "medium" },
        { runner: "antigravity", model: "gemini-4-hydrogen-low" },
      ],
    };

    const customUiRouter = {
      ...router,
      uiRoute: {
        ...router.uiRoute!,
        enabled: true,
        target: { runner: "antigravity" as const, model: "gemini-pro-ui", variant: "high" as const },
      },
    };

    // Normal/low-confidence/UI-like Playwright task -> stays on manual_tester chain
    const uiPlaywright = parseJudgeOutput(
      '{"score": 3, "category": "ui", "confidence": 0.4, "risky": 0.1, "reason": "click through checkout UI in Playwright"}',
    );
    const preserved = applyRouterPolicy(uiPlaywright, manualTesterRole, "manual_tester", customUiRouter);
    expect(preserved.judge.matchedRoute).toBe("role");
    expect(preserved.judge.effectiveScore).toBe(3);
    expect(preserved.judge.policyNote).toBe("manual_tester role preserved");
    expect(preserved.chain).toEqual(manualTesterRole.chain);

    // High-risk task -> escalates to Tier 5
    const highRisk = parseJudgeOutput(
      '{"score": 3, "category": "ui", "confidence": 0.8, "risky": 0.9, "reason": "production billing live transaction test"}',
    );
    const escalated = applyRouterPolicy(highRisk, manualTesterRole, "manual_tester", customUiRouter);
    expect(escalated.judge.effectiveScore).toBe(5);
    expect(escalated.judge.matchedRoute).toBe("score");
    expect(escalated.chain[0]?.model).toBe(customUiRouter.scoreMap["5"].target.model);
  });

  it("runJudgeWithFallback enforces totalTimeoutMs hard deadline on slow in-flight attempts", async () => {
    const slowPrimary: RunnerTarget = { runner: "opencode", model: "opencode-go/slow-judge" };
    const fallbackTarget: RunnerTarget = { runner: "antigravity", model: "gemini-4-hydrogen-low" };
    const called: string[] = [];
    const started = Date.now();

    const res = await runJudgeWithFallback({
      targets: [slowPrimary, fallbackTarget],
      prompt: "Classify task",
      cwd: tempHome,
      totalTimeoutMs: 60,
      parse: parseJudgeOutput,
      runTargetFn: async (req) => {
        called.push(req.target.model ?? req.target.runner);
        await new Promise((resolve) => setTimeout(resolve, 250));
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 2, "category": "general", "confidence": 0.9, "risky": 0.1, "reason": "late"}',
          durationMs: 250,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(200);
    expect(called).toEqual([slowPrimary.model!]);
    expect(res.parsed).toBeNull();
    expect(res.fallbackUsed).toBe(false);
    expect(res.attempts).toHaveLength(1);
    expect(res.attempts[0]?.outcome).toBe("failed");
    expect(res.attempts[0]?.reason).toBe("deadline exceeded");
  });

  it("runJudgeWithFallback rejects a late verdict when synchronous runTargetFn setup burns the deadline", async () => {
    const slowPrimary: RunnerTarget = { runner: "opencode", model: "opencode-go/sync-slow-judge" };
    const fallbackTarget: RunnerTarget = { runner: "antigravity", model: "gemini-4-hydrogen-low" };
    const called: string[] = [];

    const res = await runJudgeWithFallback({
      targets: [slowPrimary, fallbackTarget],
      prompt: "Classify task",
      cwd: tempHome,
      totalTimeoutMs: 60,
      parse: parseJudgeOutput,
      runTargetFn: (req) => {
        called.push(req.target.model ?? req.target.runner);
        // Simulate synchronous setup (process spawn, auth probing) that blows the budget
        // before the deadline timer can be armed.
        const until = Date.now() + 120;
        while (Date.now() < until) {
          // busy wait
        }
        return Promise.resolve({
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 2, "category": "general", "confidence": 0.9, "risky": 0.1, "reason": "late"}',
          durationMs: 120,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none" as const,
        });
      },
    });

    expect(called).toEqual([slowPrimary.model!]);
    expect(res.parsed).toBeNull();
    expect(res.fallbackUsed).toBe(false);
    expect(res.attempts).toHaveLength(1);
    expect(res.attempts[0]?.outcome).toBe("failed");
    expect(res.attempts[0]?.reason).toBe("deadline exceeded");
  });

  it("runJudgeWithFallback does not emit an unhandled rejection when synchronous setup burns the deadline and the runner rejects", async () => {
    const slowPrimary: RunnerTarget = { runner: "opencode", model: "opencode-go/sync-slow-rejecting-judge" };
    const fallbackTarget: RunnerTarget = { runner: "antigravity", model: "gemini-4-hydrogen-low" };
    const called: string[] = [];

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const res = await runJudgeWithFallback({
        targets: [slowPrimary, fallbackTarget],
        prompt: "Classify task",
        cwd: tempHome,
        totalTimeoutMs: 60,
        parse: parseJudgeOutput,
        runTargetFn: (req) => {
          called.push(req.target.model ?? req.target.runner);
          // Burn the entire budget synchronously, then reject: without a handler attached
          // before the deadline early-exit this rejection goes unhandled.
          const until = Date.now() + 120;
          while (Date.now() < until) {
            // busy wait
          }
          return Promise.reject(new Error("late boom"));
        },
      });

      // Yield to the microtask/event-loop turn that would surface a stray unhandled rejection.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(called).toEqual([slowPrimary.model!]);
      expect(res.parsed).toBeNull();
      expect(res.fallbackUsed).toBe(false);
      expect(res.attempts).toHaveLength(1);
      expect(res.attempts[0]?.outcome).toBe("failed");
      expect(res.attempts[0]?.reason).toBe("deadline exceeded");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("runJudgeWithFallback blocks same-provider/pool candidates in memory when quota persistence is unwritable", async () => {
    // quotaPath lives under a regular file, so saveQuotaState's mkdir fails with ENOTDIR.
    const blockerPath = join(tempHome, "not-a-dir");
    writeFileSync(blockerPath, "blocked");
    const unwritableQuotaPath = join(blockerPath, "quota.json");

    const runAuthScenario = async () => {
      const cand1: RunnerTarget = { runner: "codex", model: "gpt-6.1-sol-mini" };
      const cand2SameProvider: RunnerTarget = { runner: "codex", model: "gpt-6.2-sol" };
      const cand3OtherProvider: RunnerTarget = { runner: "antigravity", model: "gemini-4-hydrogen-low" };
      const called: string[] = [];

      const res = await runJudgeWithFallback({
        targets: [cand1, cand2SameProvider, cand3OtherProvider],
        prompt: "Classify task",
        cwd: tempHome,
        recordQuota: true,
        quotaPath: unwritableQuotaPath,
        parse: parseJudgeOutput,
        runTargetFn: async (req) => {
          called.push(`${req.target.runner}:${req.target.model}`);
          if (req.target === cand1) {
            return {
              ok: false,
              runner: req.target.runner,
              model: req.target.model,
              output: "401 Unauthorized",
              durationMs: 15,
              exitCode: 1,
              rateLimited: false,
              errorKind: "auth_error" as const,
              error: "401 Unauthorized",
            };
          }
          return {
            ok: true,
            runner: req.target.runner,
            model: req.target.model,
            output: '{"score": 2, "category": "general", "confidence": 0.9, "risky": 0.1, "reason": "ok"}',
            durationMs: 20,
            exitCode: 0,
            rateLimited: false,
            errorKind: "none" as const,
          };
        },
      });

      expect(called).toEqual(["codex:gpt-6.1-sol-mini", "antigravity:gemini-4-hydrogen-low"]);
      expect(res.parsed?.score).toBe(2);
      expect(res.target).toEqual(cand3OtherProvider);
      expect(res.fallbackUsed).toBe(true);
      expect(res.attempts.map((a) => a.outcome)).toEqual(["failed", "skipped", "ok"]);
    };

    const runRateLimitScenario = async () => {
      const cand1: RunnerTarget = { runner: "codex", model: "gpt-6.1-sol-mini" };
      const cand2SamePool: RunnerTarget = { runner: "codex", model: "gpt-6.2-sol" };
      const cand3OtherProvider: RunnerTarget = { runner: "opencode", model: "opencode-go/glm-5" };
      const called: string[] = [];

      const res = await runJudgeWithFallback({
        targets: [cand1, cand2SamePool, cand3OtherProvider],
        prompt: "Classify task",
        cwd: tempHome,
        recordQuota: true,
        quotaPath: unwritableQuotaPath,
        parse: parseJudgeOutput,
        runTargetFn: async (req) => {
          called.push(`${req.target.runner}:${req.target.model}`);
          if (req.target === cand1) {
            return {
              ok: false,
              runner: req.target.runner,
              model: req.target.model,
              output: "429 Too Many Requests",
              durationMs: 15,
              exitCode: 1,
              rateLimited: true,
              errorKind: "rate_limited" as const,
              error: "429 Too Many Requests",
            };
          }
          return {
            ok: true,
            runner: req.target.runner,
            model: req.target.model,
            output: '{"score": 3, "category": "general", "confidence": 0.9, "risky": 0.1, "reason": "ok"}',
            durationMs: 20,
            exitCode: 0,
            rateLimited: false,
            errorKind: "none" as const,
          };
        },
      });

      expect(called).toEqual(["codex:gpt-6.1-sol-mini", "opencode:opencode-go/glm-5"]);
      expect(res.parsed?.score).toBe(3);
      expect(res.target).toEqual(cand3OtherProvider);
      expect(res.attempts.map((a) => a.outcome)).toEqual(["failed", "skipped", "ok"]);
    };

    await runAuthScenario();
    await runRateLimitScenario();
  });

  it("runJudgeWithFallback skips target with provider-level cooldown stored under providerKey", async () => {
    const now = 1_700_000_000_000;
    const coolingProviderTarget: RunnerTarget = { runner: "codex", model: "gpt-6.1-sol-mini" };
    const healthyTarget: RunnerTarget = { runner: "antigravity", model: "gemini-4-hydrogen-low" };

    const quotaState: Record<string, QuotaEntry> = {
      [providerKey(coolingProviderTarget)]: {
        key: providerKey(coolingProviderTarget),
        failures: 1,
        cooldownUntil: now + 120_000,
        lastError: "429 Too Many Requests",
        updatedAt: new Date(now).toISOString(),
      },
    };

    const called: string[] = [];
    const res = await runJudgeWithFallback({
      targets: [coolingProviderTarget, healthyTarget],
      prompt: "Classify task",
      cwd: tempHome,
      quotaState,
      now,
      parse: parseJudgeOutput,
      runTargetFn: async (req) => {
        called.push(`${req.target.runner}:${req.target.model}`);
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 3, "category": "general", "confidence": 0.9, "risky": 0.1, "reason": "ok"}',
          durationMs: 10,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    expect(called).toEqual(["antigravity:gemini-4-hydrogen-low"]);
    expect(res.parsed?.score).toBe(3);
    expect(res.fallbackUsed).toBe(true);
    expect(res.attempts[0]?.outcome).toBe("skipped");
    expect(res.attempts[0]?.reason).toBe("provider cooling down");
    expect(res.attempts[1]?.outcome).toBe("ok");
  });

  it("runJudgeWithFallback propagates auth_error to skip later candidates on the same provider", async () => {
    const cand1: RunnerTarget = { runner: "codex", model: "gpt-6.1-sol-mini" };
    const cand2SameProvider: RunnerTarget = { runner: "codex", model: "gpt-6.2-sol" };
    const cand3OtherProvider: RunnerTarget = { runner: "antigravity", model: "gemini-4-hydrogen-low" };

    const called: string[] = [];
    const res = await runJudgeWithFallback({
      targets: [cand1, cand2SameProvider, cand3OtherProvider],
      prompt: "Classify task",
      cwd: tempHome,
      parse: parseJudgeOutput,
      runTargetFn: async (req) => {
        called.push(`${req.target.runner}:${req.target.model}`);
        if (req.target.model === cand1.model) {
          return {
            ok: false,
            runner: req.target.runner,
            model: req.target.model,
            output: "401 Unauthorized",
            durationMs: 15,
            exitCode: 1,
            rateLimited: false,
            errorKind: "auth_error",
            error: "401 Unauthorized",
          };
        }
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 2, "category": "general", "confidence": 0.9, "risky": 0.1, "reason": "ok"}',
          durationMs: 20,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    expect(called).toEqual(["codex:gpt-6.1-sol-mini", "antigravity:gemini-4-hydrogen-low"]);
    expect(res.parsed?.score).toBe(2);
    expect(res.target).toEqual(cand3OtherProvider);
    expect(res.fallbackUsed).toBe(true);
    expect(res.attempts.map((a) => a.outcome)).toEqual(["failed", "skipped", "ok"]);
  });

  it("classifyTask preserves fallback judgeModel when serving a cached verdict", async () => {
    const { config } = loadProfiles(exampleProfilesPath());
    const primary: RunnerTarget = { runner: "opencode", model: "opencode-go/primary-judge" };
    const fallback1: RunnerTarget = { runner: "antigravity", model: "gemini-4-hydrogen-low" };
    const customConfig = {
      ...config,
      router: {
        ...resolveRouterConfig(config),
        judge: primary,
        judgeFallback: [fallback1],
      },
    };
    const cachePath = join(tempHome, "judge-cache.json");

    let runCalls = 0;
    const first = await classifyTask({
      task: "Add pagination to list endpoint",
      role: "coder_routine",
      cwd: tempHome,
      config: customConfig,
      useCache: true,
      cachePath,
      runTargetFn: async (req) => {
        runCalls += 1;
        if (req.target.model === primary.model) {
          return {
            ok: false,
            runner: req.target.runner,
            model: req.target.model,
            output: "",
            durationMs: 15,
            exitCode: 1,
            rateLimited: true,
            errorKind: "rate_limited",
            error: "429 Too Many Requests",
          };
        }
        return {
          ok: true,
          runner: req.target.runner,
          model: req.target.model,
          output: '{"score": 3, "category": "general", "confidence": 0.9, "risky": 0.1, "reason": "pagination"}',
          durationMs: 20,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        };
      },
    });

    expect(runCalls).toBe(2);
    expect(first.judge.judgeModel).toBe(fallback1.model);

    let secondCalls = 0;
    const second = await classifyTask({
      task: "Add pagination to list endpoint",
      role: "coder_routine",
      cwd: tempHome,
      config: customConfig,
      useCache: true,
      cachePath,
      runTargetFn: async () => {
        secondCalls += 1;
        throw new Error("should not call runTargetFn on cache hit");
      },
    });

    expect(secondCalls).toBe(0);
    expect(second.judge.judgeModel).toBe(fallback1.model);
    expect(second.judge.policyNote).toContain("reused hook judge verdict");
    customConfig.router.judge.model = "opencode-go/updated-judge";
    const third = await classifyTask({
      task: "Add pagination to list endpoint", role: "coder_routine", cwd: tempHome,
      config: customConfig, useCache: true, cachePath,
      runTargetFn: async ({ target }) => ({
        ok: true, runner: target.runner, model: target.model, durationMs: 1,
        output: '{"score":4,"confidence":0.9,"risky":0.1,"reason":"updated"}',
        exitCode: 0, rateLimited: false, errorKind: "none",
      }),
    });
    expect(third.judge.judgeModel).toBe("opencode-go/updated-judge");
  });

  it("applyRouterPolicy protects architect and security roles with score>=5 floor and ignores uiRoute", () => {
    const { config } = loadProfiles(exampleProfilesPath());
    const router = resolveRouterConfig(config);
    const customUiRouter = {
      ...router,
      uiRoute: {
        ...router.uiRoute!,
        enabled: true,
        target: { runner: "antigravity" as const, model: "gemini-pro-ui", variant: "high" as const },
      },
    };

    const architectRole: RoleConfig = {
      description: "Pre-implementation architecture specialist",
      readOnly: true,
      chain: [
        { runner: "antigravity", model: "gemini-4-neon-xhigh", variant: "high" },
        { runner: "codex", model: "gpt-6.2-sol", variant: "high" },
      ],
    };
    const securityRole: RoleConfig = {
      description: "Defensive InfoSec audit specialist",
      readOnly: true,
      chain: [
        { runner: "codex", model: "gpt-6.2-sol", variant: "high" },
        { runner: "antigravity", model: "gemini-4-neon-xhigh", variant: "high" },
      ],
    };

    const lowUiVerdict = parseJudgeOutput(
      '{"score": 2, "category": "ui", "confidence": 0.95, "risky": 0.1, "reason": "auth modal layout"}',
    );
    expect(lowUiVerdict).not.toBeNull();

    const archLow = applyRouterPolicy(lowUiVerdict, architectRole, "architect", customUiRouter);
    expect(archLow.judge.effectiveScore).toBe(5);
    expect(archLow.judge.matchedRoute).toBe("role");
    expect(archLow.judge.policyNote).toContain("architect floor -> 5");
    expect(archLow.judge.policyNote).toContain("protected role chain preserved");
    expect(archLow.chain).toEqual(architectRole.chain);

    const secLow = applyRouterPolicy(lowUiVerdict, securityRole, "security", customUiRouter);
    expect(secLow.judge.effectiveScore).toBe(5);
    expect(secLow.judge.matchedRoute).toBe("role");
    expect(secLow.judge.policyNote).toContain("security floor -> 5");
    expect(secLow.judge.policyNote).toContain("protected role chain preserved");
    expect(secLow.chain).toEqual(securityRole.chain);

    const score5Verdict = parseJudgeOutput(
      '{"score": 5, "category": "general", "confidence": 0.9, "risky": 0.3, "reason": "distributed consensus"}',
    );
    const arch5 = applyRouterPolicy(score5Verdict, architectRole, "architect", customUiRouter);
    expect(arch5.judge.effectiveScore).toBe(5);
    expect(arch5.judge.matchedRoute).toBe("role");
    expect(arch5.judge.policyNote).toBe("protected role chain preserved");
    expect(arch5.chain).toEqual(architectRole.chain);
  });
});
