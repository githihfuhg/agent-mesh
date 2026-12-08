import { resolveInheritanceConfig, resolveRoleChain, type RoleOverride } from "../config.ts";
import { buildInheritedContext } from "../context.ts";
import { appendLedger } from "../ledger.ts";
import {
  loadQuotaState,
  orderTargetsByHealth,
  recordAuthError,
  recordRateLimit,
  recordSuccess,
} from "../quota.ts";
import { classifyTask } from "../router.ts";
import type {
  JudgeSummary,
  ProfilesConfig,
  RunRequest,
  RunResult,
  RunnerTarget,
} from "../types.ts";
import { runAntigravity } from "./antigravity.ts";
import { runClaude } from "./claude.ts";
import { runCodex } from "./codex.ts";
import { runOllama } from "./ollama.ts";
import { runOpenCode } from "./opencode.ts";

export interface AttemptSummary {
  target: RunnerTarget;
  ok: boolean;
  rateLimited: boolean;
  errorKind?: RunResult["errorKind"];
  error?: string;
}

export interface ExecuteResult {
  result: RunResult;
  attempts: AttemptSummary[];
  fallbackUsed: boolean;
  judge?: JudgeSummary;
}

export type RunTargetFn = (req: RunRequest) => Promise<RunResult>;

export async function defaultRunTarget(req: RunRequest): Promise<RunResult> {
  switch (req.target.runner) {
    case "opencode":
      return runOpenCode(req);
    case "codex":
      return runCodex(req);
    case "antigravity":
      return runAntigravity(req);
    case "claude":
      return runClaude(req);
    case "ollama":
      return runOllama(req);
  }
}

export async function executeWithFallback(opts: {
  op: "research" | "delegate";
  role: string;
  prompt: string;
  cwd: string;
  readOnly?: boolean;
  autoRoute?: boolean;
  skills?: string[];
  inheritContext?: boolean;
  homeDir?: string;
  override?: RoleOverride;
  config: ProfilesConfig;
  quotaPath?: string;
  ledgerFilePath?: string;
  runTargetFn?: RunTargetFn;
  judgeRunnerFn?: RunTargetFn;
}): Promise<ExecuteResult> {
  const effectiveRole = opts.role === "auto" ? "coder_routine" : opts.role;
  const runTarget = opts.runTargetFn ?? defaultRunTarget;

  let { roleConfig, chain } = resolveRoleChain(opts.config, effectiveRole, opts.override);
  let judgeSummary: JudgeSummary | undefined;

  const shouldAutoRoute =
    (opts.autoRoute || opts.role === "auto") &&
    !opts.override?.model &&
    !opts.override?.runner;

  if (shouldAutoRoute) {
    const routed = await classifyTask({
      task: opts.prompt,
      role: effectiveRole,
      cwd: opts.cwd,
      config: opts.config,
      runTargetFn: opts.judgeRunnerFn ?? runTarget,
    });
    judgeSummary = routed.judge;
    chain = routed.chain;
  }

  const state = loadQuotaState(opts.quotaPath);
  const { ready, coolingDown, blockedAuth } = orderTargetsByHealth(chain, state);

  const ordered =
    ready.length > 0 ? ready : coolingDown.length > 0 ? [coolingDown[0]!.target] : [];

  if (ordered.length === 0) {
    const fixes = [...new Set(blockedAuth.map((b) => b.fixCommand).filter(Boolean))];
    const details = blockedAuth
      .map(
        (b) =>
          `${b.target.runner}:${b.target.model ?? "default"} (${b.fixCommand ? `fix: ${b.fixCommand}` : b.reason})`,
      )
      .join("; ");
    return {
      result: {
        ok: false,
        runner: chain[0]!.runner,
        output: "",
        durationMs: 0,
        exitCode: 1,
        rateLimited: false,
        errorKind: "auth_error",
        ...(fixes[0] ? { authFixCommand: fixes[0] } : {}),
        error: `All configured targets are blocked by authentication errors: ${details}`,
      },
      attempts: [],
      fallbackUsed: false,
      ...(judgeSummary ? { judge: judgeSummary } : {}),
    };
  }

  const attempts: AttemptSummary[] = [];
  let lastResult: RunResult | null = null;
  const inheritance = resolveInheritanceConfig(opts.config);
  const category =
    judgeSummary?.category ?? (effectiveRole === "ui_design" ? "ui" : "general");

  for (let i = 0; i < ordered.length; i++) {
    const target = ordered[i]!;
    const timeoutMs = target.timeoutMs ?? opts.config.defaultTimeoutMs;
    const inherited =
      opts.inheritContext === false
        ? { augmentedPrompt: opts.prompt, portableMcp: [], inlinedSkills: [] }
        : buildInheritedContext({
            prompt: opts.prompt,
            cwd: opts.cwd,
            runner: target.runner,
            category,
            requestedSkills: opts.skills,
            inheritance,
            homeDir: opts.homeDir,
          });

    const result = await runTarget({
      prompt: inherited.augmentedPrompt,
      cwd: opts.cwd,
      target,
      readOnly: opts.readOnly ?? roleConfig.readOnly,
      timeoutMs,
      ...(inherited.portableMcp.length > 0 ? { mcpServers: inherited.portableMcp } : {}),
    });

    lastResult = result;
    attempts.push({
      target,
      ok: result.ok,
      rateLimited: result.rateLimited,
      ...(result.errorKind ? { errorKind: result.errorKind } : {}),
      ...(result.error ? { error: result.error } : {}),
    });

    const fallbackUsed = i > 0 || ready.length === 0 || blockedAuth.length > 0;

    if (result.ok) {
      recordSuccess(target, opts.quotaPath);
      await appendLedger(
        {
          ts: new Date().toISOString(),
          op: opts.op,
          role: effectiveRole,
          runner: target.runner,
          ...(target.model ? { model: target.model } : {}),
          ...(target.variant ? { variant: target.variant } : {}),
          fallbackUsed,
          durationMs: result.durationMs,
          ok: true,
          rateLimited: false,
          errorKind: "none",
          ...(judgeSummary ? { judge: judgeSummary } : {}),
          cwd: opts.cwd,
          ...(result.usage ? { usage: result.usage } : {}),
        },
        opts.ledgerFilePath,
      );
      return {
        result,
        attempts,
        fallbackUsed,
        ...(judgeSummary ? { judge: judgeSummary } : {}),
      };
    }

    if (result.errorKind === "auth_error") {
      recordAuthError(target, result.error ?? result.output, opts.quotaPath);
    } else if (result.rateLimited || result.errorKind === "rate_limited") {
      recordRateLimit(target, result.error ?? result.output, opts.quotaPath);
    }

    await appendLedger(
      {
        ts: new Date().toISOString(),
        op: opts.op,
        role: effectiveRole,
        runner: target.runner,
        ...(target.model ? { model: target.model } : {}),
        ...(target.variant ? { variant: target.variant } : {}),
        fallbackUsed,
        durationMs: result.durationMs,
        ok: false,
        rateLimited: result.rateLimited,
        ...(result.errorKind ? { errorKind: result.errorKind } : {}),
        ...(judgeSummary ? { judge: judgeSummary } : {}),
        cwd: opts.cwd,
        ...(result.usage ? { usage: result.usage } : {}),
      },
      opts.ledgerFilePath,
    );
  }

  return {
    result:
      lastResult ?? {
        ok: false,
        runner: chain[0]!.runner,
        output: "",
        durationMs: 0,
        exitCode: 1,
        rateLimited: false,
        errorKind: "execution_error",
        error: "No targets available in role chain.",
      },
    attempts,
    fallbackUsed: attempts.length > 1 || ready.length === 0 || blockedAuth.length > 0,
    ...(judgeSummary ? { judge: judgeSummary } : {}),
  };
}
