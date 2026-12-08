import { resolveRoleChain, type RoleOverride } from "../config.ts";
import { appendLedger } from "../ledger.ts";
import { loadQuotaState, orderTargetsByHealth, recordRateLimit, recordSuccess } from "../quota.ts";
import type { ProfilesConfig, RunRequest, RunResult, RunnerTarget } from "../types.ts";
import { runClaude } from "./claude.ts";
import { runCodex } from "./codex.ts";
import { runOpenCode } from "./opencode.ts";

export interface AttemptSummary {
  target: RunnerTarget;
  ok: boolean;
  rateLimited: boolean;
  error?: string;
}

export interface ExecuteResult {
  result: RunResult;
  attempts: AttemptSummary[];
  fallbackUsed: boolean;
}

export type RunTargetFn = (req: RunRequest) => Promise<RunResult>;

export async function defaultRunTarget(req: RunRequest): Promise<RunResult> {
  switch (req.target.runner) {
    case "opencode":
      return runOpenCode(req);
    case "claude":
      return runClaude(req);
    case "codex":
      return runCodex(req);
  }
}

export async function executeWithFallback(opts: {
  op: "research" | "delegate";
  role: string;
  prompt: string;
  cwd: string;
  readOnly?: boolean;
  override?: RoleOverride;
  config: ProfilesConfig;
  quotaPath?: string;
  ledgerFilePath?: string;
  runTargetFn?: RunTargetFn;
}): Promise<ExecuteResult> {
  const { roleConfig, chain } = resolveRoleChain(opts.config, opts.role, opts.override);
  const state = loadQuotaState(opts.quotaPath);
  const { ready, coolingDown } = orderTargetsByHealth(chain, state);
  const runTarget = opts.runTargetFn ?? defaultRunTarget;

  // If every target is cooling down, try the one that expires soonest as a last resort.
  const ordered =
    ready.length > 0 ? ready : coolingDown.length > 0 ? [coolingDown[0]!.target] : chain;

  const attempts: AttemptSummary[] = [];
  let lastResult: RunResult | null = null;

  for (let i = 0; i < ordered.length; i++) {
    const target = ordered[i]!;
    const timeoutMs = target.timeoutMs ?? opts.config.defaultTimeoutMs;
    const result = await runTarget({
      prompt: opts.prompt,
      cwd: opts.cwd,
      target,
      readOnly: opts.readOnly ?? roleConfig.readOnly,
      timeoutMs,
    });

    lastResult = result;
    attempts.push({
      target,
      ok: result.ok,
      rateLimited: result.rateLimited,
      ...(result.error ? { error: result.error } : {}),
    });

    const fallbackUsed = i > 0 || ready.length === 0;

    if (result.ok) {
      recordSuccess(target, opts.quotaPath);
      await appendLedger(
        {
          ts: new Date().toISOString(),
          op: opts.op,
          role: opts.role,
          runner: target.runner,
          ...(target.model ? { model: target.model } : {}),
          ...(target.variant ? { variant: target.variant } : {}),
          fallbackUsed,
          durationMs: result.durationMs,
          ok: true,
          rateLimited: false,
          cwd: opts.cwd,
          ...(result.usage ? { usage: result.usage } : {}),
        },
        opts.ledgerFilePath,
      );
      return { result, attempts, fallbackUsed };
    }

    if (result.rateLimited) {
      recordRateLimit(target, result.error ?? result.output, opts.quotaPath);
    }

    await appendLedger(
      {
        ts: new Date().toISOString(),
        op: opts.op,
        role: opts.role,
        runner: target.runner,
        ...(target.model ? { model: target.model } : {}),
        ...(target.variant ? { variant: target.variant } : {}),
        fallbackUsed,
        durationMs: result.durationMs,
        ok: false,
        rateLimited: result.rateLimited,
        cwd: opts.cwd,
        ...(result.usage ? { usage: result.usage } : {}),
      },
      opts.ledgerFilePath,
    );

    // Rate limits always fail over; other execution failures also fail over to the next target in the chain.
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
        error: "No targets available in role chain.",
      },
    attempts,
    fallbackUsed: attempts.length > 1 || ready.length === 0,
  };
}
