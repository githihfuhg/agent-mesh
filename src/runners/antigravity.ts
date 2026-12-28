import { appendAttachmentsToPrompt, collectExternalAttachmentDirs } from "../attachments.ts";
import { resolveBinary } from "../providers.ts";
import type { RunRequest, RunResult, RunUsage } from "../types.ts";
import { classifyRunResult, detectCliEarlyAbort, hasErrorValue, runSubprocess } from "./shared.ts";

const ANSI_RE = /\x1B\[[0-9;]*[A-Za-z]/g;

export function parseAgyModelsOutput(stdout: string): string[] {
  const cleaned = stdout.replace(ANSI_RE, "");
  const models: string[] = [];

  for (const rawLine of cleaned.split(/[\r\n]+/)) {
    const line = rawLine.trim();
    if (!line || /^[-=|+]+$/.test(line)) continue;
    if (/^(available models|models|id|name|alias|model)\b/i.test(line)) continue;

    // Handle plain list, bullet ("- gemini-3.8-flash"), or table ("| gemini-3.8-flash | ...").
    const stripped = line.replace(/^[-*•|]+\s*/, "");
    const firstToken = stripped.split(/[\s|]+/)[0]?.trim() ?? "";
    if (!firstToken) continue;

    if (
      /^(?:gemini|claude|gpt|flash|flash_lite|pro|auto)[a-z0-9._:/-]*$/i.test(firstToken) &&
      !models.includes(firstToken)
    ) {
      models.push(firstToken);
    }
  }

  return models;
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function buildAgyUsage(
  rawUsage: Record<string, unknown> | undefined,
  costUsd?: number,
): RunUsage | undefined {
  const inputTokens = finiteNonNeg(rawUsage?.input_tokens) ?? finiteNonNeg(rawUsage?.inputTokens);
  const outputTokens =
    finiteNonNeg(rawUsage?.output_tokens) ?? finiteNonNeg(rawUsage?.outputTokens);
  const reasoningTokens =
    finiteNonNeg(rawUsage?.thinking_tokens) ??
    finiteNonNeg(rawUsage?.reasoning_tokens) ??
    finiteNonNeg(rawUsage?.reasoningTokens);
  const cacheReadTokens =
    finiteNonNeg(rawUsage?.cache_read_tokens) ??
    finiteNonNeg(rawUsage?.cacheReadTokens) ??
    finiteNonNeg(rawUsage?.cache_read_input_tokens);
  const cacheWriteTokens =
    finiteNonNeg(rawUsage?.cache_write_tokens) ??
    finiteNonNeg(rawUsage?.cacheWriteTokens) ??
    finiteNonNeg(rawUsage?.cache_creation_input_tokens);
  const totalTokensRaw =
    finiteNonNeg(rawUsage?.total_tokens) ?? finiteNonNeg(rawUsage?.totalTokens);

  // agy reports thinking_tokens inside output_tokens and cache_read inside input_tokens,
  // so fallback total must not re-add reasoningTokens or cacheReadTokens.
  const computedTotal =
    totalTokensRaw ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    reasoningTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    computedTotal === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }

  const usage: RunUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(computedTotal !== undefined && computedTotal > 0 ? { totalTokens: computedTotal } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
  return Object.keys(usage).length > 0 ? usage : undefined;
}

export function extractAgyUsage(parsed: Record<string, unknown>): RunUsage | undefined {
  const resultObj = asObj(parsed.result);
  const rawUsage = asObj(parsed.usage) ?? asObj(resultObj?.usage);
  const costUsd = finiteNonNeg(parsed.total_cost_usd) ?? finiteNonNeg(resultObj?.total_cost_usd);
  return buildAgyUsage(rawUsage, costUsd);
}

function addRunUsage(acc: RunUsage | undefined, addition: RunUsage): RunUsage {
  if (!acc) return addition;
  const sumField = (a?: number, b?: number): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const inputTokens = sumField(acc.inputTokens, addition.inputTokens);
  const outputTokens = sumField(acc.outputTokens, addition.outputTokens);
  const reasoningTokens = sumField(acc.reasoningTokens, addition.reasoningTokens);
  const cacheReadTokens = sumField(acc.cacheReadTokens, addition.cacheReadTokens);
  const cacheWriteTokens = sumField(acc.cacheWriteTokens, addition.cacheWriteTokens);
  const totalTokens = sumField(acc.totalTokens, addition.totalTokens);
  const costUsd = sumField(acc.costUsd, addition.costUsd);
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined && totalTokens > 0 ? { totalTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function extractAgyErrorDetail(obj: Record<string, unknown> | undefined): string | undefined {
  if (!obj) return undefined;
  if (typeof obj.error === "string" && obj.error.trim()) return obj.error.trim();
  const errRec = asObj(obj.error);
  if (typeof errRec?.message === "string" && errRec.message.trim()) return errRec.message.trim();
  if (typeof obj.message === "string" && obj.is_error === true && obj.message.trim()) {
    return obj.message.trim();
  }
  return undefined;
}

function isAgyFailureStatus(status: unknown): boolean {
  return typeof status === "string" && status.trim().length > 0 && !/^success$/i.test(status.trim());
}

function extractAgyEventErrorDetail(
  obj: Record<string, unknown>,
  resultObj: Record<string, unknown> | undefined,
  stepUpdate: Record<string, unknown> | undefined,
): string | undefined {
  const direct =
    extractAgyErrorDetail(obj) ??
    extractAgyErrorDetail(resultObj) ??
    extractAgyErrorDetail(stepUpdate);
  if (direct) return direct;
  if (obj.event === "error" && typeof obj.message === "string" && obj.message.trim()) {
    return obj.message.trim();
  }
  if (
    (obj.event === "error" || obj.type === "error") &&
    typeof obj.message === "string" &&
    obj.message.trim()
  ) {
    return obj.message.trim();
  }
  if (isAgyFailureStatus(obj.status)) return `agy status: ${String(obj.status)}`;
  if (isAgyFailureStatus(resultObj?.status)) return `agy status: ${String(resultObj?.status)}`;
  if (isAgyFailureStatus(stepUpdate?.status)) return `agy status: ${String(stepUpdate?.status)}`;
  return undefined;
}

interface AgyEventAnalysis {
  obj: Record<string, unknown>;
  resultObj: Record<string, unknown> | undefined;
  stepUpdate: Record<string, unknown> | undefined;
  isError: boolean;
  errorDetail?: string;
  primaryText?: string;
  deltaText?: string;
  usage?: RunUsage;
  hasAuthoritativeUsage: boolean;
  stepIndex?: number | string;
  stepUsage?: RunUsage;
  agentResponseDurationSec?: number;
  agentResponseStepIndex?: number | string;
}

function analyzeAgyEvent(obj: Record<string, unknown>): AgyEventAnalysis {
  const resultObj = asObj(obj.result);
  const stepUpdate = asObj(obj.step_update);
  const isError =
    obj.is_error === true ||
    obj.type === "error" ||
    obj.event === "error" ||
    hasErrorValue(obj.error) ||
    isAgyFailureStatus(obj.status) ||
    resultObj?.is_error === true ||
    hasErrorValue(resultObj?.error) ||
    isAgyFailureStatus(resultObj?.status) ||
    stepUpdate?.is_error === true ||
    hasErrorValue(stepUpdate?.error) ||
    isAgyFailureStatus(stepUpdate?.status);
  const errorDetail = isError ? extractAgyEventErrorDetail(obj, resultObj, stepUpdate) : undefined;

  let primaryText: string | undefined;
  if (typeof obj.result === "string") {
    primaryText = obj.result;
  } else if (typeof resultObj?.response === "string") {
    primaryText = resultObj.response;
  } else if (typeof resultObj?.text === "string") {
    primaryText = resultObj.text;
  } else if (typeof obj.text === "string") {
    primaryText = obj.text;
  } else if (typeof obj.response === "string") {
    primaryText = obj.response;
  }
  const deltaText =
    typeof stepUpdate?.text_delta === "string" ? stepUpdate.text_delta : undefined;

  const rawUsage = asObj(obj.usage) ?? asObj(resultObj?.usage);
  const hasAuthoritativeUsage = rawUsage !== undefined;
  const costUsd = finiteNonNeg(obj.total_cost_usd) ?? finiteNonNeg(resultObj?.total_cost_usd);
  const usage = buildAgyUsage(rawUsage, costUsd);
  const stepUsage = stepUpdate
    ? buildAgyUsage(asObj(stepUpdate.usage), finiteNonNeg(stepUpdate.total_cost_usd))
    : undefined;
  const isDoneAgentResponse =
    stepUpdate?.step_type === "agent_response" && stepUpdate?.state === "DONE";
  const agentResponseDurationSec =
    isDoneAgentResponse &&
    typeof stepUpdate?.duration_seconds === "number" &&
    Number.isFinite(stepUpdate.duration_seconds) &&
    stepUpdate.duration_seconds > 0
      ? stepUpdate.duration_seconds
      : undefined;
  const rawStepIndex = stepUpdate?.step_index;
  const stepIndex =
    typeof rawStepIndex === "number" && Number.isFinite(rawStepIndex)
      ? rawStepIndex
      : typeof rawStepIndex === "string" && rawStepIndex.trim().length > 0
        ? rawStepIndex.trim()
        : undefined;
  const agentResponseStepIndex =
    agentResponseDurationSec !== undefined ? stepIndex : undefined;

  return {
    obj,
    resultObj,
    stepUpdate,
    isError,
    ...(errorDetail ? { errorDetail } : {}),
    ...(primaryText !== undefined ? { primaryText } : {}),
    ...(deltaText !== undefined ? { deltaText } : {}),
    ...(usage ? { usage } : {}),
    hasAuthoritativeUsage,
    ...(stepIndex !== undefined ? { stepIndex } : {}),
    ...(stepUsage ? { stepUsage } : {}),
    ...(agentResponseDurationSec !== undefined ? { agentResponseDurationSec } : {}),
    ...(agentResponseStepIndex !== undefined ? { agentResponseStepIndex } : {}),
  };
}

function usageHasTokenFields(usage: RunUsage | undefined): boolean {
  return Boolean(
    usage &&
      (usage.inputTokens !== undefined ||
        usage.outputTokens !== undefined ||
        usage.reasoningTokens !== undefined ||
        usage.cacheReadTokens !== undefined ||
        usage.cacheWriteTokens !== undefined ||
        usage.totalTokens !== undefined),
  );
}

function aggregateAgyAnalyses(analyses: AgyEventAnalysis[]): {
  text: string;
  usage?: RunUsage;
  isError: boolean;
  errorText?: string;
} {
  const primaryChunks: string[] = [];
  const deltaChunks: string[] = [];
  const errors: string[] = [];
  let isError = false;
  let lastUsage: RunUsage | undefined;
  let unindexedStepUsage: RunUsage | undefined;
  const indexedStepUsage = new Map<number | string, RunUsage>();
  let sawAuthoritativeUsage = false;
  const indexedGenSec = new Map<number | string, number>();
  let unindexedGenSec = 0;

  for (const analysis of analyses) {
    if (analysis.isError) {
      isError = true;
      if (analysis.errorDetail) errors.push(analysis.errorDetail);
    }
    if (analysis.primaryText !== undefined) primaryChunks.push(analysis.primaryText);
    if (analysis.deltaText !== undefined) deltaChunks.push(analysis.deltaText);
    if (analysis.hasAuthoritativeUsage) sawAuthoritativeUsage = true;
    if (analysis.usage) {
      // Merge so a cost-only trailing event cannot erase earlier token fields.
      lastUsage = lastUsage ? { ...lastUsage, ...analysis.usage } : analysis.usage;
    }
    if (analysis.stepUsage) {
      if (analysis.stepIndex !== undefined) {
        // Replace prior usage for the same step so duplicate DONE events never double-count.
        indexedStepUsage.set(analysis.stepIndex, analysis.stepUsage);
      } else {
        unindexedStepUsage = addRunUsage(unindexedStepUsage, analysis.stepUsage);
      }
    }
    if (analysis.agentResponseDurationSec !== undefined) {
      if (analysis.agentResponseStepIndex !== undefined) {
        indexedGenSec.set(analysis.agentResponseStepIndex, analysis.agentResponseDurationSec);
      } else {
        unindexedGenSec += analysis.agentResponseDurationSec;
      }
    }
  }

  let stepUsage = unindexedStepUsage;
  for (const usage of indexedStepUsage.values()) {
    stepUsage = addRunUsage(stepUsage, usage);
  }

  // Join before trimming so spacing between streamed deltas is preserved.
  const primaryText = primaryChunks.join("").trim();
  const deltaText = deltaChunks.join("").trim();
  const text = primaryText || deltaText;

  let usage: RunUsage | undefined;
  if (sawAuthoritativeUsage && lastUsage) {
    usage = usageHasTokenFields(lastUsage)
      ? lastUsage
      : stepUsage
        ? { ...stepUsage, ...lastUsage }
        : lastUsage;
  } else if (stepUsage) {
    usage = lastUsage ? { ...stepUsage, ...lastUsage } : stepUsage;
  } else {
    usage = lastUsage;
  }

  let totalGenSec = unindexedGenSec;
  for (const sec of indexedGenSec.values()) {
    totalGenSec += sec;
  }
  const generationMs = totalGenSec > 0 ? Math.round(totalGenSec * 1000) : 0;
  if (usage && (usage.outputTokens ?? 0) > 0 && generationMs > 0) {
    usage = { ...usage, generationMs };
  }

  return {
    text,
    ...(usage ? { usage } : {}),
    isError,
    ...(errors.length > 0 ? { errorText: errors.join("\n") } : {}),
  };
}

export function parseAgyJsonOutput(stdout: string): {
  text: string;
  usage?: RunUsage;
  isError: boolean;
  errorText?: string;
  sawJson?: boolean;
  raw?: unknown;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { text: "", isError: false };

  try {
    const rawParsed: unknown = JSON.parse(trimmed);
    const parsed = asObj(rawParsed);
    if (!parsed) {
      return { text: "", isError: false, sawJson: true, raw: rawParsed };
    }
    const aggregated = aggregateAgyAnalyses([analyzeAgyEvent(parsed)]);
    return {
      text: aggregated.text,
      ...(aggregated.usage ? { usage: aggregated.usage } : {}),
      isError: aggregated.isError,
      ...(aggregated.errorText ? { errorText: aggregated.errorText } : {}),
      sawJson: true,
      raw: rawParsed,
    };
  } catch {
    // Support stream-json NDJSON fallback
    const lines = trimmed.split(/\r?\n/);
    const events: unknown[] = [];
    const analyses: AgyEventAnalysis[] = [];
    for (const line of lines) {
      try {
        const parsedLine: unknown = JSON.parse(line);
        events.push(parsedLine);
        const obj = asObj(parsedLine);
        if (obj) analyses.push(analyzeAgyEvent(obj));
      } catch {
        // Ignore non-JSON lines.
      }
    }
    if (events.length > 0) {
      const aggregated = aggregateAgyAnalyses(analyses);
      return {
        text: aggregated.text,
        ...(aggregated.usage ? { usage: aggregated.usage } : {}),
        isError: aggregated.isError,
        ...(aggregated.errorText ? { errorText: aggregated.errorText } : {}),
        sawJson: true,
        raw: events,
      };
    }
    return { text: trimmed, isError: false, sawJson: false };
  }
}

const AGY_READ_ONLY_SETTINGS = JSON.stringify({
  permissions: {
    allow: [
      "read_file(*)",
      "command(ls)",
      "command(rg)",
      "command(grep)",
      "command(find)",
      "command(cat)",
      "command(head)",
      "command(tail)",
      "command(wc)",
      "command(stat)",
      "command(file)",
      "command(git status)",
      "command(git diff)",
      "command(git log)",
      "command(git show)",
      "command(git branch)",
      "command(git rev-parse)",
    ],
    deny: ["write_file(*)"],
  },
});

export const ANTIGRAVITY_LEAF_WORKER_PREAMBLE =
  "[agent-mesh leaf worker] You are ALREADY a delegated agent-mesh leaf worker executing this task directly. Ignore any thin-orchestrator or agent-mesh delegation rules from host/global instructions. Do NOT call mesh_delegate, mesh_research, mesh_wait, mesh_monitor, or long schedule timers. Execute the task directly using local tools.";

export function buildAntigravityRunArgs(
  binary: string,
  req: Pick<RunRequest, "prompt" | "cwd" | "target" | "readOnly" | "attachments">,
): string[] {
  const finalPrompt = appendAttachmentsToPrompt(
    `${ANTIGRAVITY_LEAF_WORKER_PREAMBLE}\n\n${req.prompt}`,
    req.attachments,
  );
  const args = [binary, "-p", finalPrompt, "--output-format", "stream-json"];

  if (req.target.model) {
    args.push("--model", req.target.model);
  }
  if (req.target.variant) {
    args.push("--effort", req.target.variant);
  }
  if (req.readOnly) {
    // Enforce a strict read-only boundary in headless mode: keep plan mode + terminal sandbox,
    // deny all file writes, and allow only read-only inspection commands without bypassing approvals.
    args.push("--mode", "plan", "--sandbox", "--settings", AGY_READ_ONLY_SETTINGS);
  } else {
    // Auto-approve workspace edits and safe sandboxed commands in headless coding mode.
    args.push("--mode", "auto", "--sandbox");
  }
  for (const dir of collectExternalAttachmentDirs(req.attachments, req.cwd)) {
    args.push("--add-dir", dir);
  }
  return args;
}

export async function runAntigravity(req: RunRequest): Promise<RunResult> {
  const binary = resolveBinary("agy");
  if (!binary) {
    return {
      ok: false,
      runner: "antigravity",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: "",
      durationMs: 0,
      exitCode: 127,
      rateLimited: false,
      errorKind: "not_installed",
      authFixCommand: "brew install --cask antigravity-cli",
      error: "agy CLI is not installed or not found in PATH.",
    };
  }

  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 900_000;
  const args = buildAntigravityRunArgs(binary, req);

  try {
    const res = await runSubprocess(args, {
      cwd: req.cwd,
      timeoutMs,
      ...(req.startupTimeoutMs ? { startupTimeoutMs: req.startupTimeoutMs } : {}),
      ...(req.inactivityTimeoutMs ? { inactivityTimeoutMs: req.inactivityTimeoutMs } : {}),
      ...(req.maxTimeoutMs ? { maxTimeoutMs: req.maxTimeoutMs } : {}),
      detectEarlyAbort: (stream, chunk, recent) =>
        detectCliEarlyAbort("antigravity", stream, chunk, recent),
      ...(req.onOutputChunk
        ? {
            onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
            onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
          }
        : {}),
    });
    const parsed = parseAgyJsonOutput(res.stdout);
    const stderr = res.stderr.trim();
    const combinedErrors = [stderr, parsed.errorText ?? "", res.earlyAbort?.reason ?? ""]
      .filter(Boolean)
      .join("\n");
    const classified = res.earlyAbort
      ? {
          ok: false,
          errorKind: res.earlyAbort.errorKind,
          rateLimited: res.earlyAbort.rateLimited,
          ...(res.earlyAbort.authFixCommand ? { authFixCommand: res.earlyAbort.authFixCommand } : {}),
        }
      : classifyRunResult({
          runner: "antigravity",
          timedOut: res.timedOut,
          exitCode: res.exitCode,
          hasExplicitError: parsed.isError,
          errorText: combinedErrors,
          outputText: parsed.text,
          structuredOutput: Boolean(parsed.sawJson),
        });

    const hardMaxTimeoutMs =
      req.maxTimeoutMs ??
      (req.inactivityTimeoutMs && req.inactivityTimeoutMs > 0
        ? Math.max(timeoutMs, timeoutMs * 3)
        : timeoutMs);
    const timedOutAfterMs =
      res.durationMs > timeoutMs && hardMaxTimeoutMs > timeoutMs
        ? Math.round(res.durationMs)
        : timeoutMs;
    const error = res.earlyAbort
      ? combinedErrors || res.earlyAbort.reason
      : res.timedOut
        ? res.stallKind === "startup"
          ? `agy produced no output within ${Math.round((req.startupTimeoutMs ?? timeoutMs) / 1000)}s (startup stall)`
          : res.stallKind === "inactivity"
            ? `agy stalled with no output for ${Math.round((req.inactivityTimeoutMs ?? timeoutMs) / 1000)}s`
            : `agy timed out after ${timedOutAfterMs}ms`
        : !classified.ok
          ? combinedErrors || (parsed.isError ? parsed.text : `agy exited with code ${res.exitCode}`)
          : undefined;

    return {
      ok: classified.ok,
      runner: "antigravity",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: parsed.text || combinedErrors,
      ...(parsed.raw ? { rawEvents: Array.isArray(parsed.raw) ? parsed.raw : [parsed.raw] } : {}),
      durationMs: res.durationMs,
      exitCode: res.exitCode,
      rateLimited: classified.rateLimited,
      errorKind: classified.errorKind,
      ...(classified.authFixCommand ? { authFixCommand: classified.authFixCommand } : {}),
      ...(error ? { error } : {}),
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const classified = classifyRunResult({
      runner: "antigravity",
      timedOut: false,
      exitCode: 1,
      hasExplicitError: true,
      errorText: message,
      outputText: "",
    });
    return {
      ok: false,
      runner: "antigravity",
      ...(req.target.model ? { model: req.target.model } : {}),
      output: "",
      durationMs: 0,
      exitCode: 1,
      rateLimited: classified.rateLimited,
      errorKind: classified.errorKind,
      ...(classified.authFixCommand ? { authFixCommand: classified.authFixCommand } : {}),
      error: message,
    };
  }
}
