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
import {
  appendLiveRunChunk,
  createLiveRun,
  finishLiveRun,
  updateLiveRun,
  type LiveRunsStoreOptions,
} from "../runs.ts";
import type {
  JudgeSummary,
  ProfilesConfig,
  ResolvedAttachment,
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
  runId?: string;
  chatId?: string;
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
  attachments?: ResolvedAttachment[];
  inheritContext?: boolean;
  homeDir?: string;
  override?: RoleOverride;
  config: ProfilesConfig;
  quotaPath?: string;
  ledgerFilePath?: string;
  runsStore?: LiveRunsStoreOptions;
  trackLiveRun?: boolean;
  runId?: string;
  chatId?: string;
  harness?: "antigravity" | "claude" | "codex" | "opencode";
  worktreeBranch?: string;
  runTargetFn?: RunTargetFn;
  judgeRunnerFn?: RunTargetFn;
}): Promise<ExecuteResult> {
  const effectiveRole = opts.role === "auto" ? "coder_routine" : opts.role;
  const effectiveChatId = opts.chatId?.trim() || opts.runsStore?.chatId?.trim() || undefined;
  const effectiveRunsStore: LiveRunsStoreOptions | undefined = effectiveChatId
    ? { ...opts.runsStore, chatId: effectiveChatId }
    : opts.runsStore;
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
      useCache: !opts.judgeRunnerFn && !opts.runTargetFn,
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
      ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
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

function summarizeTaskPrompt(prompt: string): string | undefined {
  const marker = /Research query:\s*([\s\S]+)/i.exec(prompt);
  const body = (marker?.[1] ?? prompt).replace(/\s+/g, " ").trim();
  if (!body) return undefined;
  return body.length > 100 ? `${body.slice(0, 99)}…` : body;
}

  const taskPreview = summarizeTaskPrompt(opts.prompt);
  const shouldTrackLive =
    opts.trackLiveRun !== undefined
      ? opts.trackLiveRun
      : Boolean(opts.runsStore) || !opts.runTargetFn;

  let liveRunId: string | undefined;
  if (shouldTrackLive && ordered[0]) {
    const created = createLiveRun(
      {
        ...(opts.runId ? { id: opts.runId } : {}),
        op: opts.op,
        role: effectiveRole,
        runner: ordered[0].runner,
        ...(ordered[0].model ? { model: ordered[0].model } : {}),
        ...(ordered[0].variant ? { variant: ordered[0].variant } : {}),
        task: taskPreview ?? opts.prompt.slice(0, 100),
        cwd: opts.cwd,
        ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
        ...(opts.harness ? { harness: opts.harness } : {}),
        ...(judgeSummary ? { judge: judgeSummary } : {}),
        ...(opts.worktreeBranch ? { worktreeBranch: opts.worktreeBranch } : {}),
      },
      effectiveRunsStore,
    );
    liveRunId = created.id;
  }

  try {
    for (let i = 0; i < ordered.length; i++) {
      const target = ordered[i]!;
      if (liveRunId && i > 0) {
        updateLiveRun(
          liveRunId,
          {
            runner: target.runner,
            model: target.model,
            variant: target.variant,
            attempt: i + 1,
            fallbackUsed: true,
          },
          effectiveRunsStore,
        );
      }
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
        ...(opts.attachments && opts.attachments.length > 0 ? { attachments: opts.attachments } : {}),
        ...(inherited.portableMcp.length > 0 ? { mcpServers: inherited.portableMcp } : {}),
        ...(liveRunId
          ? {
              onOutputChunk: (chunk, stream) =>
                appendLiveRunChunk(liveRunId!, target.runner, chunk, stream, effectiveRunsStore),
            }
          : {}),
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
        if (liveRunId) {
          finishLiveRun(
            liveRunId,
            {
              ok: true,
              runner: target.runner,
              ...(target.model ? { model: target.model } : {}),
              ...(target.variant ? { variant: target.variant } : {}),
              durationMs: result.durationMs,
              fallbackUsed,
              output: result.output,
              ...(result.usage ? { usage: result.usage } : {}),
              ...(opts.worktreeBranch ? { worktreeBranch: opts.worktreeBranch } : {}),
            },
            effectiveRunsStore,
          );
        }
        await appendLedger(
          {
            ts: new Date().toISOString(),
            op: opts.op,
            role: effectiveRole,
            runner: target.runner,
            ...(target.model ? { model: target.model } : {}),
            ...(target.variant ? { variant: target.variant } : {}),
            ...(taskPreview ? { task: taskPreview } : {}),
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
          ...(liveRunId ? { runId: liveRunId } : {}),
          ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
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
          ...(taskPreview ? { task: taskPreview } : {}),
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
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (liveRunId) {
      finishLiveRun(
        liveRunId,
        {
          ok: false,
          runner: ordered[0]?.runner ?? chain[0]!.runner,
          ...(ordered[0]?.model ? { model: ordered[0].model } : {}),
          durationMs: 0,
          fallbackUsed: attempts.length > 1 || ready.length === 0 || blockedAuth.length > 0,
          output: "",
          error: message,
          errorKind: "execution_error",
          ...(opts.worktreeBranch ? { worktreeBranch: opts.worktreeBranch } : {}),
        },
        effectiveRunsStore,
      );
    }
    throw error;
  }

  const finalFailure = lastResult ?? {
    ok: false,
    runner: chain[0]!.runner,
    output: "",
    durationMs: 0,
    exitCode: 1,
    rateLimited: false,
    errorKind: "execution_error" as const,
    error: "No targets available in role chain.",
  };

  if (liveRunId) {
    finishLiveRun(
      liveRunId,
      {
        ok: false,
        runner: finalFailure.runner,
        ...(finalFailure.model ? { model: finalFailure.model } : {}),
        ...(finalFailure.variant ? { variant: finalFailure.variant } : {}),
        durationMs: finalFailure.durationMs,
        fallbackUsed: attempts.length > 1 || ready.length === 0 || blockedAuth.length > 0,
        output: finalFailure.output,
        ...(finalFailure.usage ? { usage: finalFailure.usage } : {}),
        ...(finalFailure.error ? { error: finalFailure.error } : {}),
        ...(finalFailure.errorKind ? { errorKind: finalFailure.errorKind } : {}),
        ...(opts.worktreeBranch ? { worktreeBranch: opts.worktreeBranch } : {}),
      },
      effectiveRunsStore,
    );
  }

  return {
    ...(liveRunId ? { runId: liveRunId } : {}),
    ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
    result: finalFailure,
    attempts,
    fallbackUsed: attempts.length > 1 || ready.length === 0 || blockedAuth.length > 0,
    ...(judgeSummary ? { judge: judgeSummary } : {}),
  };
}
