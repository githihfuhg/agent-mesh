import { dirname, join } from "node:path";
import {
  resolveInheritanceConfig,
  resolveQuotaPolicyConfig,
  resolveRoleChain,
  type RoleOverride,
} from "../config.ts";
import { applyRolePreamble, buildInheritedContext } from "../context.ts";
import { appendLedger } from "../ledger.ts";
import { detectModelRefusal, getDefaultRolePreamble } from "../prompts.ts";
import {
  getPoolCooldownUntil,
  isCoolingDown,
  isPoolAuthBlocked,
  loadQuotaState,
  providerKey,
  recordAuthError,
  recordRateLimit,
  recordSuccess,
  targetKey,
} from "../quota.ts";
import {
  ensureFreshQuotaBudget,
  getPoolBudgetFromSnapshot,
  readQuotaBudget,
  refreshQuotaBudget,
} from "../quota-monitor.ts";
import { formatPoolShortLabel, poolIdForTarget } from "../quota-pools.ts";
import { classifyTask } from "../router.ts";
import {
  appendLiveRunChunk,
  clearLiveRunAttemptMetrics,
  createLiveRun,
  finishLiveRun,
  flushLiveRunStdoutBuffer,
  getLiveRunMetrics,
  resetLiveRunStdoutBuffer,
  updateLiveRun,
  type LiveRunsStoreOptions,
} from "../runs.ts";
import {
  countActiveSlotsByPool,
  heartbeatSlot,
  releaseSlotWithStatus,
  tryAcquireSlot,
} from "../slots.ts";
import type {
  FallbackAttemptRecord,
  JudgeSummary,
  ProfilesConfig,
  QuotaBudgetSnapshot,
  QuotaPoolId,
  ResolvedAttachment,
  RunRequest,
  RunResult,
  RunnerTarget,
  SlotLease,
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
  poolId?: QuotaPoolId;
  outcome?: FallbackAttemptRecord["outcome"];
  reason?: string;
}

export interface ExecuteResult {
  runId?: string;
  chatId?: string;
  result: RunResult;
  attempts: AttemptSummary[];
  fallbackTrace?: FallbackAttemptRecord[];
  fallbackUsed: boolean;
  judge?: JudgeSummary;
}

export type RunTargetRequest = RunRequest & { role?: string };

export type RunTargetFn = (req: RunTargetRequest) => Promise<RunResult>;

export async function defaultRunTarget(req: RunTargetRequest): Promise<RunResult> {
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

function summarizeTaskPrompt(prompt: string): string | undefined {
  const marker = /Research query:\s*([\s\S]+)/i.exec(prompt);
  const body = (marker?.[1] ?? prompt).replace(/\s+/g, " ").trim();
  if (!body) return undefined;
  return body.length > 100 ? `${body.slice(0, 99)}…` : body;
}

function formatDurationShort(ms: number): string {
  const totalSec = Math.max(1, Math.ceil(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h${m}m` : `${h}h`;
  if (m > 0) return `${m}m`;
  return `${totalSec}s`;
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
  quotaBudgetPath?: string;
  quotaBudgetSnapshot?: QuotaBudgetSnapshot | null;
  slotsPath?: string;
  slotsLockPath?: string;
  queueTimeoutMs?: number;
  queuePollMs?: number;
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

  // Keep unit tests with custom quotaPath isolated from real ~/.agent-mesh/state/slots.json
  const isolatedStateDir = opts.quotaPath ? dirname(opts.quotaPath) : undefined;
  const effectiveSlotsPath =
    opts.slotsPath ?? (isolatedStateDir ? join(isolatedStateDir, "slots.json") : undefined);
  const effectiveSlotsLockPath =
    opts.slotsLockPath ?? (isolatedStateDir ? join(isolatedStateDir, "slots.lock") : undefined);
  const effectiveBudgetPath =
    opts.quotaBudgetPath ??
    (isolatedStateDir ? join(isolatedStateDir, "quota-budget.json") : undefined);

  const policy = resolveQuotaPolicyConfig(opts.config);
  const queueTimeoutMs = opts.queueTimeoutMs ?? policy.queueTimeoutMs;
  const queuePollMs = opts.queuePollMs ?? 2_000;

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
      quotaState: loadQuotaState(opts.quotaPath),
      recordQuota: true,
      ...(opts.quotaPath ? { quotaPath: opts.quotaPath } : {}),
    });
    judgeSummary = routed.judge;
    chain = routed.chain;
  }

  // Ensure budget snapshot is fresh for real runs (skipped for mocked runTargetFn unless explicitly provided)
  let initialBudget: QuotaBudgetSnapshot | null = opts.quotaBudgetSnapshot ?? null;
  if (initialBudget === null) {
    if (!opts.runTargetFn) {
      initialBudget = await ensureFreshQuotaBudget({
        config: opts.config,
        ...(effectiveBudgetPath ? { budgetPath: effectiveBudgetPath } : {}),
        ...(opts.quotaPath ? { quotaPath: opts.quotaPath } : {}),
        ...(effectiveSlotsPath ? { slotsPath: effectiveSlotsPath } : {}),
      });
    } else {
      initialBudget = readQuotaBudget({
        ...(effectiveBudgetPath ? { budgetPath: effectiveBudgetPath } : {}),
        ...(opts.quotaPath ? { quotaPath: opts.quotaPath } : {}),
        ...(effectiveSlotsPath ? { slotsPath: effectiveSlotsPath } : {}),
      });
    }
  }

  const attempts: AttemptSummary[] = [];
  const fallbackTrace: FallbackAttemptRecord[] = [];
  const recordedSkips = new Set<string>();
  const triedTargetKeys = new Set<string>();
  let lastResult: RunResult | null = null;
  let executionCount = 0;
  let fallbackUsed = false;
  let accumulatedQueueWaitMs = 0;
  let currentQueueWaitStartedAt: number | null = null;
  let queueWaitLogged = false;
  const maxStaleMs = policy.pollIntervalMs * 3;

  const isSpecialistAuditRole = effectiveRole === "architect" || effectiveRole === "security";
  const effectiveReadOnly = isSpecialistAuditRole ? true : (opts.readOnly ?? roleConfig.readOnly);
  const effectiveNeverDowngrade = Boolean(roleConfig.neverDowngrade || isSpecialistAuditRole);

  const inheritance = resolveInheritanceConfig(opts.config);
  const rolePreamble = roleConfig.systemPreamble?.trim() || getDefaultRolePreamble(effectiveRole);
  const category =
    judgeSummary?.category ?? (effectiveRole === "ui_design" ? "ui" : "general");
  const taskPreview = summarizeTaskPrompt(opts.prompt);
  const shouldTrackLive =
    opts.trackLiveRun !== undefined
      ? opts.trackLiveRun
      : Boolean(opts.runsStore) || !opts.runTargetFn;

  let liveRunId: string | undefined;
  const ensureLiveRun = (target: RunnerTarget) => {
    if (!shouldTrackLive || liveRunId) return;
    const created = createLiveRun(
      {
        ...(opts.runId ? { id: opts.runId } : {}),
        op: opts.op,
        role: effectiveRole,
        runner: target.runner,
        ...(target.model ? { model: target.model } : {}),
        ...(target.variant ? { variant: target.variant } : {}),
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
  };

  const recordSkipOnce = (
    target: RunnerTarget,
    poolId: QuotaPoolId,
    errorKind: RunResult["errorKind"],
    reason: string,
  ) => {
    const key = `${targetKey(target)}:${target.variant ?? ""}`;
    if (recordedSkips.has(key)) return;
    recordedSkips.add(key);
    fallbackTrace.push({
      runner: target.runner,
      ...(target.model ? { model: target.model } : {}),
      ...(target.variant ? { variant: target.variant } : {}),
      poolId,
      outcome: "skipped",
      errorKind,
      durationMs: 0,
      reason,
    });
  };

  try {
    while (true) {
      const nowMs = Date.now();
      const quotaState = loadQuotaState(opts.quotaPath);
      const diskBudget =
        opts.quotaBudgetSnapshot !== undefined
          ? opts.quotaBudgetSnapshot
          : readQuotaBudget({
              ...(effectiveBudgetPath ? { budgetPath: effectiveBudgetPath } : {}),
              ...(opts.quotaPath ? { quotaPath: opts.quotaPath } : {}),
              ...(effectiveSlotsPath ? { slotsPath: effectiveSlotsPath } : {}),
              config: opts.config,
              nowMs,
            });
      // Do not overwrite a conservative fallback with an expired disk snapshot.
      const diskIsFresh =
        diskBudget !== null &&
        Number.isFinite(Date.parse(diskBudget.updatedAt)) &&
        nowMs - Date.parse(diskBudget.updatedAt) <= maxStaleMs;
      const budgetSnap =
        opts.quotaBudgetSnapshot !== undefined
          ? opts.quotaBudgetSnapshot
          : diskIsFresh
            ? diskBudget
            : initialBudget;
      const slotCounts = countActiveSlotsByPool({
        ...(effectiveSlotsPath ? { slotsPath: effectiveSlotsPath } : {}),
        nowMs,
      });

      let chosen: { target: RunnerTarget; poolId: QuotaPoolId; lease: SlotLease } | null = null;
      const saturatedTargets: Array<{
        target: RunnerTarget;
        poolId: QuotaPoolId;
        saturatedBy?: "pool" | "role" | "lock";
        reason: string;
      }> = [];
      const unavailableReasons: string[] = [];
      const blockedAuthDetails: Array<{ target: RunnerTarget; reason: string; fixCommand?: string }> =
        [];

      for (let idx = 0; idx < chain.length; idx++) {
        const target = chain[idx]!;
        const tId = `${targetKey(target)}:${target.variant ?? ""}`;
        if (triedTargetKeys.has(tId)) continue;

        const poolId = poolIdForTarget(target);
        const pEntry = quotaState[providerKey(target)];
        const tEntry = quotaState[targetKey(target)];
        const poolAuth = isPoolAuthBlocked(poolId, quotaState);
        const authBlocked = pEntry?.authError
          ? pEntry
          : tEntry?.authError
            ? tEntry
            : poolAuth;

        if (authBlocked) {
          const reason = authBlocked.lastError ?? "Authentication error";
          blockedAuthDetails.push({
            target,
            reason,
            ...(authBlocked.authFixCommand ? { fixCommand: authBlocked.authFixCommand } : {}),
          });
          recordSkipOnce(target, poolId, "auth_error", reason);
          unavailableReasons.push(`${formatPoolShortLabel(poolId)} (auth error)`);
          continue;
        }

        const targetCd = isCoolingDown(tEntry, nowMs) && tEntry ? tEntry.cooldownUntil : 0;
        const poolCd = getPoolCooldownUntil(poolId, quotaState, nowMs);
        const effectiveCd = Math.max(targetCd, poolCd);
        if (effectiveCd > nowMs) {
          const rem = formatDurationShort(effectiveCd - nowMs);
          const reason = `cooldown ${rem}`;
          recordSkipOnce(target, poolId, "rate_limited", reason);
          unavailableReasons.push(`${formatPoolShortLabel(poolId)} (resets in ${rem})`);
          continue;
        }

        const poolBudget = getPoolBudgetFromSnapshot(
          budgetSnap,
          poolId,
          policy,
          quotaState,
          slotCounts[poolId] ?? 0,
          nowMs,
        );

        if (poolBudget.allowedConcurrency <= 0) {
          const reason = poolBudget.reason ?? `quota ${poolBudget.state}`;
          recordSkipOnce(target, poolId, "rate_limited", reason);
          unavailableReasons.push(`${formatPoolShortLabel(poolId)} (${reason})`);
          continue;
        }

        const slotRes = tryAcquireSlot({
          poolId,
          runner: target.runner,
          ...(target.model ? { model: target.model } : {}),
          role: effectiveRole,
          runId: liveRunId ?? opts.runId ?? `run_${nowMs.toString(36)}`,
          ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
          allowedConcurrency: poolBudget.allowedConcurrency,
          ...(roleConfig.maxConcurrency ? { roleMaxConcurrency: roleConfig.maxConcurrency } : {}),
          ...(effectiveSlotsPath ? { slotsPath: effectiveSlotsPath } : {}),
          ...(effectiveSlotsLockPath ? { lockPath: effectiveSlotsLockPath } : {}),
          nowMs,
        });

        if (slotRes.acquired && slotRes.lease) {
          if (currentQueueWaitStartedAt !== null) {
            accumulatedQueueWaitMs += Date.now() - currentQueueWaitStartedAt;
            currentQueueWaitStartedAt = null;
          }
          chosen = { target, poolId, lease: slotRes.lease };
          if (idx > 0 || saturatedTargets.length > 0 || recordedSkips.size > 0) {
            fallbackUsed = true;
          }
          // Record spillover entries for any higher-priority saturated targets we bypassed
          for (const sat of saturatedTargets) {
            fallbackTrace.push({
              runner: sat.target.runner,
              ...(sat.target.model ? { model: sat.target.model } : {}),
              ...(sat.target.variant ? { variant: sat.target.variant } : {}),
              poolId: sat.poolId,
              outcome: "spillover",
              durationMs: 0,
              reason: sat.reason,
            });
          }
          break;
        }

        // Pool or role is temporarily saturated (healthy, allowedConcurrency > 0)
        saturatedTargets.push({
          target,
          poolId,
          ...(slotRes.saturatedBy ? { saturatedBy: slotRes.saturatedBy } : {}),
          reason: slotRes.reason ?? `pool ${poolId} saturated`,
        });

        // Role saturation applies across all pools for this chat; neverDowngrade forbids spilling over.
        if (slotRes.saturatedBy === "role" || effectiveNeverDowngrade) {
          break;
        }
      }

      if (!chosen) {
        // If any eligible candidate is saturated, enter bounded wait queue (holding NO slot lease)
        const elapsedQueueMs =
          accumulatedQueueWaitMs +
          (currentQueueWaitStartedAt !== null ? Date.now() - currentQueueWaitStartedAt : 0);
        if (saturatedTargets.length > 0 && elapsedQueueMs < queueTimeoutMs) {
          const firstWait = !queueWaitLogged;
          queueWaitLogged = true;
          if (currentQueueWaitStartedAt === null) {
            currentQueueWaitStartedAt = Date.now();
          }
          ensureLiveRun(saturatedTargets[0]!.target);
          const waitPools = [...new Set(saturatedTargets.map((s) => formatPoolShortLabel(s.poolId)))].join(
            ", ",
          );
          if (liveRunId && firstWait) {
            const roleSat = saturatedTargets.find((s) => s.saturatedBy === "role");
            const waitMsg = roleSat
              ? `[queued] waiting for free slot (${roleSat.reason})...\n`
              : `[queued] waiting for free slot on ${waitPools}...\n`;
            appendLiveRunChunk(
              liveRunId,
              saturatedTargets[0]!.target.runner,
              waitMsg,
              "stderr",
              effectiveRunsStore,
            );
          }
          const totalWaitedSoFar =
            accumulatedQueueWaitMs + (Date.now() - currentQueueWaitStartedAt);
          const remainingQueueMs = Math.max(1, queueTimeoutMs - totalWaitedSoFar);
          const stepMs = Math.min(queuePollMs, remainingQueueMs);
          await new Promise((resolve) => setTimeout(resolve, stepMs));
          continue;
        }

        // Queue timed out while waiting for saturated pools
        if (saturatedTargets.length > 0) {
          const totalWaitMs =
            accumulatedQueueWaitMs +
            (currentQueueWaitStartedAt !== null ? Date.now() - currentQueueWaitStartedAt : 0);
          const waitPools = [...new Set(saturatedTargets.map((s) => s.reason))].join("; ");
          const queueErr: RunResult = {
            ok: false,
            runner: saturatedTargets[0]!.target.runner,
            ...(saturatedTargets[0]!.target.model ? { model: saturatedTargets[0]!.target.model } : {}),
            output: "",
            durationMs: totalWaitMs,
            exitCode: 1,
            rateLimited: false,
            errorKind: "timeout",
            error: `Queue timed out after ${Math.round(totalWaitMs / 1000)}s waiting for a free slot: ${waitPools}`,
          };
          if (liveRunId) {
            finishLiveRun(
              liveRunId,
              {
                ok: false,
                runner: queueErr.runner,
                ...(queueErr.model ? { model: queueErr.model } : {}),
                durationMs: queueErr.durationMs,
                fallbackUsed,
                fallbackTrace,
                output: "",
                error: queueErr.error,
                errorKind: queueErr.errorKind,
                ...(opts.worktreeBranch ? { worktreeBranch: opts.worktreeBranch } : {}),
              },
              effectiveRunsStore,
            );
          }
          return {
            ...(liveRunId ? { runId: liveRunId } : {}),
            ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
            result: queueErr,
            attempts,
            fallbackTrace,
            fallbackUsed,
            ...(judgeSummary ? { judge: judgeSummary } : {}),
          };
        }

        // No runnable or saturated targets left -> fail fast (never blindly run coolingDown[0])
        if (attempts.length === 0 && blockedAuthDetails.length === chain.length && blockedAuthDetails.length > 0) {
          const fixes = [...new Set(blockedAuthDetails.map((b) => b.fixCommand).filter(Boolean))];
          const details = blockedAuthDetails
            .map(
              (b) =>
                `${b.target.runner}:${b.target.model ?? "default"} (${b.fixCommand ? `fix: ${b.fixCommand}` : b.reason})`,
            )
            .join("; ");
          const authErr: RunResult = {
            ok: false,
            runner: chain[0]!.runner,
            ...(chain[0]?.model ? { model: chain[0].model } : {}),
            output: "",
            durationMs: 0,
            exitCode: 1,
            rateLimited: false,
            errorKind: "auth_error",
            ...(fixes[0] ? { authFixCommand: fixes[0] } : {}),
            error: `All configured targets are blocked by authentication errors: ${details}`,
          };
          if (liveRunId) {
            finishLiveRun(
              liveRunId,
              {
                ok: false,
                runner: authErr.runner,
                ...(authErr.model ? { model: authErr.model } : {}),
                durationMs: authErr.durationMs,
                fallbackUsed,
                fallbackTrace,
                output: "",
                error: authErr.error,
                errorKind: authErr.errorKind,
                ...(opts.worktreeBranch ? { worktreeBranch: opts.worktreeBranch } : {}),
              },
              effectiveRunsStore,
            );
          }
          return {
            ...(liveRunId ? { runId: liveRunId } : {}),
            ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
            result: authErr,
            attempts,
            fallbackTrace,
            fallbackUsed,
            ...(judgeSummary ? { judge: judgeSummary } : {}),
          };
        }

        const summary =
          unavailableReasons.length > 0
            ? `All targets exhausted or cooling down: ${[...new Set(unavailableReasons)].join(", ")}`
            : "No targets available in role chain.";

        const finalFailure: RunResult = lastResult
          ? {
              ...lastResult,
              error: lastResult.error
                ? `${lastResult.error}${unavailableReasons.length > 0 ? ` (${summary})` : ""}`
                : summary,
            }
          : {
              ok: false,
              runner: chain[0]!.runner,
              ...(chain[0]?.model ? { model: chain[0].model } : {}),
              output: "",
              durationMs: 0,
              exitCode: 1,
              rateLimited: true,
              errorKind: "rate_limited",
              error: summary,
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
              fallbackUsed,
              fallbackTrace,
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
          fallbackTrace,
          fallbackUsed,
          ...(judgeSummary ? { judge: judgeSummary } : {}),
        };
      }

      // Execute chosen target while holding slot lease + periodic heartbeat.
      // Everything after acquiring `lease` runs inside try/finally so the slot can never leak,
      // and cooldown/auth state is persisted BEFORE releasing the slot.
      const { target, poolId, lease } = chosen;
      triedTargetKeys.add(`${targetKey(target)}:${target.variant ?? ""}`);
      executionCount += 1;

      const heartbeatTimer = setInterval(() => {
        heartbeatSlot(lease.slotId, {
          ...(effectiveSlotsPath ? { slotsPath: effectiveSlotsPath } : {}),
          ...(effectiveSlotsLockPath ? { lockPath: effectiveSlotsLockPath } : {}),
        });
      }, 30_000);
      if (typeof heartbeatTimer === "object" && heartbeatTimer !== null && "unref" in heartbeatTimer) {
        (heartbeatTimer as { unref: () => void }).unref();
      }

      let result: RunResult;
      let attemptSucceeded = false;
      try {
        if (liveRunId) {
          clearLiveRunAttemptMetrics(liveRunId, { store: effectiveRunsStore });
        }
        ensureLiveRun(target);
        if (liveRunId && (executionCount > 1 || fallbackUsed)) {
          updateLiveRun(
            liveRunId,
            {
              runner: target.runner,
              model: target.model,
              variant: target.variant,
              attempt: executionCount,
              fallbackUsed,
              fallbackTrace,
              usage: undefined,
            },
            effectiveRunsStore,
          );
        }

        const timeoutMs = target.timeoutMs ?? opts.config.defaultTimeoutMs;
        const inherited =
          opts.inheritContext === false
            ? {
                augmentedPrompt: applyRolePreamble(opts.prompt, effectiveRole, rolePreamble),
                portableMcp: [],
                inlinedSkills: [],
              }
            : buildInheritedContext({
                prompt: opts.prompt,
                cwd: opts.cwd,
                runner: target.runner,
                category,
                requestedSkills: opts.skills,
                inheritance,
                homeDir: opts.homeDir,
                role: effectiveRole,
                ...(rolePreamble ? { rolePreamble } : {}),
              });
        const effectivePrompt = inherited.augmentedPrompt;

        result = await runTarget({
          prompt: effectivePrompt,
          cwd: opts.cwd,
          target,
          role: effectiveRole,
          readOnly: effectiveReadOnly,
          timeoutMs,
          startupTimeoutMs: policy.startupTimeoutMs,
          inactivityTimeoutMs: policy.inactivityTimeoutMs,
          ...(policy.maxTimeoutMs !== undefined ? { maxTimeoutMs: policy.maxTimeoutMs } : {}),
          ...(opts.attachments && opts.attachments.length > 0
            ? { attachments: opts.attachments }
            : {}),
          ...(inherited.portableMcp.length > 0 ? { mcpServers: inherited.portableMcp } : {}),
          ...(liveRunId ? { runId: liveRunId } : {}),
          ...(liveRunId
            ? {
                onAttemptReset: () =>
                  clearLiveRunAttemptMetrics(liveRunId!, { store: effectiveRunsStore }),
              }
            : {}),
          ...(liveRunId
            ? {
                onOutputChunk: (chunk, stream) =>
                  appendLiveRunChunk(liveRunId!, target.runner, chunk, stream, effectiveRunsStore),
              }
            : {}),
        });

        if (roleConfig.fallbackOnRefusal && result.ok) {
          const refusal = detectModelRefusal(result.output);
          if (refusal.refused) {
            result = {
              ...result,
              ok: false,
              rateLimited: false,
              errorKind: "refusal",
              error: refusal.reason
                ? `Model refused authorized request: ${refusal.reason}`
                : "Model refused authorized request; falling back to next chain target",
            };
          }
        }
        attemptSucceeded = result.ok;

        if (liveRunId) {
          if (result.ok) {
            flushLiveRunStdoutBuffer(liveRunId, {
              runner: target.runner,
              store: effectiveRunsStore,
            });
          }
          const liveMetrics = getLiveRunMetrics(liveRunId);
          if (
            result.usage &&
            result.usage.outputTokens &&
            result.usage.outputTokens > 0 &&
            result.usage.generationMs == null &&
            liveMetrics?.generationMs &&
            liveMetrics.generationMs > 0
          ) {
            result = {
              ...result,
              usage: { ...result.usage, generationMs: liveMetrics.generationMs },
            };
          }
        }

        // Persist cooldown/auth/success BEFORE releasing the slot so waiting runs see updated health immediately.
        if (result.ok) {
          recordSuccess(target, opts.quotaPath);
        } else if (result.errorKind === "auth_error") {
          recordAuthError(target, result.error ?? result.output, opts.quotaPath);
        } else if (result.rateLimited || result.errorKind === "rate_limited") {
          recordRateLimit(target, result.error ?? result.output, opts.quotaPath);
          if (!opts.runTargetFn) {
            void refreshQuotaBudget({ force: true, config: opts.config }).catch(() => {});
          }
        }
      } finally {
        if (liveRunId) {
          // Flush a completed attempt's tail so it is visible; discard failed/timed-out
          // partial lines so they can never concatenate with the next attempt's JSON line.
          resetLiveRunStdoutBuffer(liveRunId, {
            flush: attemptSucceeded,
            runner: target.runner,
            store: effectiveRunsStore,
          });
        }
        clearInterval(heartbeatTimer);
        const slotOpts = {
          ...(effectiveSlotsPath ? { slotsPath: effectiveSlotsPath } : {}),
          ...(effectiveSlotsLockPath ? { lockPath: effectiveSlotsLockPath } : {}),
        };
        let releaseStatus = releaseSlotWithStatus(lease.slotId, slotOpts);
        for (let attempt = 1; releaseStatus === "contended" && attempt <= 5; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
          releaseStatus = releaseSlotWithStatus(lease.slotId, slotOpts);
        }
      }

      lastResult = result;
      attempts.push({
        target,
        ok: result.ok,
        rateLimited: result.rateLimited,
        poolId,
        outcome: result.ok ? "ok" : "failed",
        ...(result.errorKind ? { errorKind: result.errorKind } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      fallbackTrace.push({
        runner: target.runner,
        ...(target.model ? { model: target.model } : {}),
        ...(target.variant ? { variant: target.variant } : {}),
        poolId,
        outcome: result.ok ? "ok" : "failed",
        ...(result.errorKind ? { errorKind: result.errorKind } : {}),
        durationMs: result.durationMs,
        ...(result.error ? { reason: result.error.slice(0, 160) } : {}),
      });

      if (result.ok) {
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
              fallbackTrace,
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
          fallbackTrace,
          fallbackUsed,
          ...(judgeSummary ? { judge: judgeSummary } : {}),
        };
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
          runner: chain[0]!.runner,
          ...(chain[0]?.model ? { model: chain[0].model } : {}),
          durationMs: 0,
          fallbackUsed,
          fallbackTrace,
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
}
