import { appendAttachmentsToPrompt } from "../attachments.ts";
import { resolveBinary, resolveOpenCodeGoogleModel } from "../providers.ts";
import { clearLiveRunAttemptMetrics } from "../runs.ts";
import type { RunRequest, RunResult, RunUsage } from "../types.ts";
import { classifyRunResult, detectCliEarlyAbort, runSubprocess } from "./shared.ts";

export interface ParsedOpenCodeEvents {
  text: string;
  events: unknown[];
  usage?: RunUsage;
  errorText?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      const rec = asRecord(item);
      if (!rec) return "";
      if (rec.type === "text" && typeof rec.text === "string") return rec.text;
      return "";
    })
    .filter(Boolean)
    .join("");
}

interface OpenCodeTokenAccumulator {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reportedTotalOnly: number;
  sawUsage: boolean;
}

function createTokenAccumulator(): OpenCodeTokenAccumulator {
  return {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reportedTotalOnly: 0,
    sawUsage: false,
  };
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function finitePos(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function normalizeTimestampMs(ts: number): number {
  return ts >= 1e9 && ts < 1e11 ? ts * 1000 : ts;
}

function mergeIntervalsDurationMs(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i]!;
    if (start <= curEnd) {
      if (end > curEnd) curEnd = end;
    } else {
      total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  total += curEnd - curStart;
  return total;
}

function clipIntervalsToRange(
  intervals: Array<[number, number]>,
  rangeStart: number,
  rangeEnd: number,
): Array<[number, number]> {
  const clipped: Array<[number, number]> = [];
  for (const [start, end] of intervals) {
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const clampedStart = Math.max(rangeStart, start);
    const clampedEnd = Math.min(rangeEnd, end);
    if (clampedEnd > clampedStart) {
      clipped.push([clampedStart, clampedEnd]);
    }
  }
  return clipped;
}

function accumulateOpenCodeTokens(
  acc: OpenCodeTokenAccumulator,
  tokens: Record<string, unknown>,
): void {
  const inp =
    finiteNonNeg(tokens.input) ??
    finiteNonNeg(tokens.input_tokens) ??
    finiteNonNeg(tokens.inputTokens);
  const out =
    finiteNonNeg(tokens.output) ??
    finiteNonNeg(tokens.output_tokens) ??
    finiteNonNeg(tokens.outputTokens);
  const reasoning =
    finiteNonNeg(tokens.reasoning) ??
    finiteNonNeg(tokens.reasoning_tokens) ??
    finiteNonNeg(tokens.reasoningTokens);
  const cacheObj = asRecord(tokens.cache);
  const cacheRead =
    finiteNonNeg(cacheObj?.read) ??
    finiteNonNeg(tokens.cache_read_tokens) ??
    finiteNonNeg(tokens.cacheReadTokens) ??
    finiteNonNeg(tokens.cache_read_input_tokens);
  const cacheWrite =
    finiteNonNeg(cacheObj?.write) ??
    finiteNonNeg(tokens.cache_write_tokens) ??
    finiteNonNeg(tokens.cacheWriteTokens) ??
    finiteNonNeg(tokens.cache_creation_input_tokens);
  const reportedTotal =
    finiteNonNeg(tokens.total) ??
    finiteNonNeg(tokens.total_tokens) ??
    finiteNonNeg(tokens.totalTokens);

  const hasBreakdown =
    inp !== undefined ||
    out !== undefined ||
    reasoning !== undefined ||
    cacheRead !== undefined ||
    cacheWrite !== undefined;

  if (!hasBreakdown) {
    if (reportedTotal !== undefined && reportedTotal > 0) {
      acc.reportedTotalOnly += reportedTotal;
      acc.sawUsage = true;
    }
    return;
  }

  const rawIn = inp ?? 0;
  const rawOut = out ?? 0;
  const r = reasoning ?? 0;
  const cRead = cacheRead ?? 0;
  const cWrite = cacheWrite ?? 0;

  // Canonical RunUsage uses inclusive inputTokens (uncached + cacheRead + cacheWrite)
  // and inclusive outputTokens (visible + reasoning). OpenCode normally emits exclusive
  // input/output/reasoning/cache fields; check `reportedTotal` when present so providers
  // that already include reasoning or cache in input/output are never double-counted.
  const sumAllInclusive = rawIn + rawOut;
  const sumReasoningInsideOut = rawIn + rawOut + cRead + cWrite;
  const sumCacheInsideIn = rawIn + rawOut + r;

  let stepIn: number;
  let stepOut: number;
  if (
    reportedTotal !== undefined &&
    reportedTotal > 0 &&
    reportedTotal === sumAllInclusive &&
    (cRead > 0 || cWrite > 0 || r > 0)
  ) {
    stepIn = rawIn;
    stepOut = rawOut;
  } else if (
    reportedTotal !== undefined &&
    reportedTotal > 0 &&
    reportedTotal === sumReasoningInsideOut &&
    r > 0
  ) {
    stepIn = rawIn + cRead + cWrite;
    stepOut = rawOut;
  } else if (
    reportedTotal !== undefined &&
    reportedTotal > 0 &&
    reportedTotal === sumCacheInsideIn &&
    (cRead > 0 || cWrite > 0)
  ) {
    stepIn = rawIn;
    stepOut = rawOut + r;
  } else {
    stepIn = rawIn + cRead + cWrite;
    stepOut = rawOut + r;
  }

  acc.inputTokens += stepIn;
  acc.outputTokens += stepOut;
  acc.reasoningTokens += r;
  acc.cacheReadTokens += cRead;
  acc.cacheWriteTokens += cWrite;
  acc.sawUsage = true;
}

export function parseOpenCodeJsonEvents(stdout: string): ParsedOpenCodeEvents {
  const events: unknown[] = [];
  const textChunks: string[] = [];
  const errorChunks: string[] = [];
  const stepAcc = createTokenAccumulator();
  const fallbackAcc = createTokenAccumulator();
  let stepCostUsd = 0;
  let fallbackCostUsd = 0;
  let sawStepCost = false;
  let sawFallbackCost = false;
  let currentStepStartMs: number | undefined;
  let currentStepToolIntervals: Array<[number, number]> = [];
  let totalGenerationMs = 0;
  let allOutputStepsTimed = true;

  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    events.push(parsed);
    const ev = asRecord(parsed);
    if (!ev) continue;

    const part = asRecord(ev.part);
    const message = asRecord(ev.message);

    if (ev.type === "error") {
      const errObj = asRecord(ev.error);
      const errData = asRecord(errObj?.data);
      const errMsg =
        (typeof errData?.message === "string" && errData.message) ||
        (typeof errObj?.message === "string" && errObj.message) ||
        (typeof ev.message === "string" && ev.message) ||
        (typeof ev.error === "string" && ev.error) ||
        JSON.stringify(ev.error ?? ev);
      errorChunks.push(errMsg);
    }

    if (ev.type === "text" && typeof part?.text === "string") {
      textChunks.push(part.text);
    } else if (typeof ev.text === "string" && ev.type !== "tool_use" && ev.type !== "tool_result") {
      textChunks.push(ev.text);
    } else if (typeof ev.delta === "string") {
      textChunks.push(ev.delta);
    } else if (message?.content !== undefined) {
      const extracted = extractTextFromContent(message.content);
      if (extracted) textChunks.push(extracted);
    } else if (ev.content !== undefined) {
      const extracted = extractTextFromContent(ev.content);
      if (extracted) textChunks.push(extracted);
    }

    if (ev.type === "step_start") {
      const ts = finitePos(ev.timestamp);
      currentStepStartMs = ts !== undefined ? normalizeTimestampMs(ts) : undefined;
      currentStepToolIntervals = [];
    } else if (ev.type === "tool_use") {
      const state = asRecord(part?.state);
      const time = asRecord(state?.time);
      const rawStart = finitePos(time?.start);
      const rawEnd = finitePos(time?.end);
      if (rawStart !== undefined && rawEnd !== undefined && rawEnd > rawStart) {
        currentStepToolIntervals.push([
          normalizeTimestampMs(rawStart),
          normalizeTimestampMs(rawEnd),
        ]);
      }
    }

    if (ev.type === "step_finish") {
      const rawFinishTs = finitePos(ev.timestamp);
      let stepTimed = false;
      if (currentStepStartMs !== undefined && rawFinishTs !== undefined) {
        const stepFinishMs = normalizeTimestampMs(rawFinishTs);
        if (
          stepFinishMs > currentStepStartMs &&
          (rawFinishTs >= 1e9 || stepFinishMs - currentStepStartMs >= 1)
        ) {
          stepTimed = true;
          const stepDurationMs = stepFinishMs - currentStepStartMs;
          const clippedToolIntervals = clipIntervalsToRange(
            currentStepToolIntervals,
            currentStepStartMs,
            stepFinishMs,
          );
          const toolDurationMs = mergeIntervalsDurationMs(clippedToolIntervals);
          totalGenerationMs += Math.max(0, stepDurationMs - toolDurationMs);
        }
      }
      currentStepStartMs = undefined;
      currentStepToolIntervals = [];

      const stepTokens = asRecord(part?.tokens) ?? asRecord(ev.tokens) ?? asRecord(ev.usage);
      let stepOutputTokensAdded = 0;
      if (stepTokens) {
        const outputTokensBefore = stepAcc.outputTokens;
        accumulateOpenCodeTokens(stepAcc, stepTokens);
        stepOutputTokensAdded = stepAcc.outputTokens - outputTokensBefore;
      }
      if (stepOutputTokensAdded > 0 && !stepTimed) {
        allOutputStepsTimed = false;
      }
      const rawStepCost = finiteNonNeg(part?.cost) ?? finiteNonNeg(ev.cost);
      if (rawStepCost !== undefined) {
        stepCostUsd += rawStepCost;
        sawStepCost = true;
      }
    } else {
      const fallbackTokens = asRecord(part?.tokens) ?? asRecord(ev.tokens) ?? asRecord(ev.usage);
      if (fallbackTokens) {
        accumulateOpenCodeTokens(fallbackAcc, fallbackTokens);
      }
      const rawFallbackCost = finiteNonNeg(part?.cost) ?? finiteNonNeg(ev.cost);
      if (rawFallbackCost !== undefined) {
        fallbackCostUsd += rawFallbackCost;
        sawFallbackCost = true;
      }
    }
  }

  const text =
    textChunks.length > 0
      ? textChunks.join("").trim()
      : events.length === 0
        ? stdout.trim()
        : "";

  // Prefer per-step `step_finish` accounting so any summary/aggregate event cannot double-count.
  // For cost, if steps only reported 0 while a summary event reported >0, prefer the summary cost.
  const active = stepAcc.sawUsage ? stepAcc : fallbackAcc;
  const sawCost = sawStepCost || sawFallbackCost;
  const costUsd =
    sawStepCost && (stepCostUsd > 0 || !sawFallbackCost) ? stepCostUsd : fallbackCostUsd;
  const totalTokens = active.inputTokens + active.outputTokens + active.reportedTotalOnly;
  const hasInOut = active.inputTokens > 0 || active.outputTokens > 0 || active.reportedTotalOnly === 0;
  const generationMs =
    active.sawUsage && active.outputTokens > 0 && totalGenerationMs > 0 && allOutputStepsTimed
      ? Math.round(totalGenerationMs)
      : undefined;

  const usage: RunUsage | undefined =
    active.sawUsage || sawCost
      ? {
          ...(active.sawUsage
            ? {
                ...(hasInOut ? { inputTokens: active.inputTokens, outputTokens: active.outputTokens } : {}),
                ...(active.reasoningTokens > 0 ? { reasoningTokens: active.reasoningTokens } : {}),
                ...(active.cacheReadTokens > 0 ? { cacheReadTokens: active.cacheReadTokens } : {}),
                ...(active.cacheWriteTokens > 0
                  ? { cacheWriteTokens: active.cacheWriteTokens }
                  : {}),
                ...(totalTokens > 0 ? { totalTokens } : {}),
                ...(generationMs !== undefined && generationMs > 0 ? { generationMs } : {}),
              }
            : {}),
          ...(sawCost ? { costUsd } : {}),
        }
      : undefined;

  return {
    text,
    events,
    ...(usage ? { usage } : {}),
    ...(errorChunks.length > 0 ? { errorText: errorChunks.join("\n") } : {}),
  };
}

export async function listOpenCodeModels(
  timeoutMs: number = 15_000,
): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const binary = resolveBinary("opencode");
  if (!binary) {
    return { ok: false, models: [], error: "opencode binary not found in PATH" };
  }
  try {
    const res = await runSubprocess([binary, "models"], {
      cwd: process.cwd(),
      timeoutMs,
    });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        models: [],
        error: res.stderr.trim() || res.stdout.trim() || `opencode models exited with ${res.exitCode}`,
      };
    }

    const models = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[a-z0-9._-]+\/[a-z0-9._:/-]+$/i.test(line));

    return { ok: true, models };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, models: [], error: message };
  }
}

const OPENCODE_READ_ONLY_AGENTS = new Set([
  "research",
  "checker",
  "architect",
  "security",
  "mesh-research",
  "mesh-checker",
  "mesh-architect",
  "mesh-security",
]);

const OPENCODE_SPECIALIST_READ_ONLY_AGENTS = new Set([
  "architect",
  "security",
  "mesh-architect",
  "mesh-security",
]);

function resolveOpenCodeAgent(
  agent: string | undefined,
  readOnly: boolean | undefined,
  role: string | undefined,
): string | undefined {
  if (!readOnly) {
    return agent;
  }
  const normalized = agent?.trim();
  if (role === "architect" || role === "security") {
    if (normalized && OPENCODE_SPECIALIST_READ_ONLY_AGENTS.has(normalized)) {
      return normalized;
    }
    return role;
  }
  if (normalized && OPENCODE_READ_ONLY_AGENTS.has(normalized)) {
    return normalized;
  }
  if (role === "checker") return "checker";
  return "research";
}

export function buildOpenCodeRunArgs(
  binary: string,
  req: Pick<RunRequest, "prompt" | "target" | "attachments" | "readOnly"> & { role?: string },
  includeVariant: boolean = true,
): string[] {
  const args = [binary, "run", "--format", "json", "--archived"];

  if (req.target.model) {
    const modelArg =
      includeVariant && req.target.variant && !req.target.model.includes("#")
        ? `${req.target.model}#${req.target.variant}`
        : req.target.model;
    args.push("--model", modelArg);
  }
  const resolvedAgent = resolveOpenCodeAgent(req.target.agent, req.readOnly, req.role);
  if (resolvedAgent) {
    args.push("--agent", resolvedAgent);
  }
  for (const att of req.attachments ?? []) {
    args.push("-f", att.path);
  }
  const finalPrompt = appendAttachmentsToPrompt(req.prompt, req.attachments);
  args.push("--", finalPrompt);
  return args;
}

export function buildOpenCodeEnvOverlay(
  req: Pick<RunRequest, "mcpServers" | "readOnly"> & { role?: string },
  existingConfigContent: string | undefined = process.env.OPENCODE_CONFIG_CONTENT,
): Record<string, string | undefined> | undefined {
  // Never inject host MCP servers into read-only specialist runs (architect/security)
  // so potentially writable MCP tools are not exposed.
  if (req.readOnly === true && (req.role === "architect" || req.role === "security")) {
    return undefined;
  }
  const bridgeServers = (req.mcpServers ?? []).filter(
    (s) => s.portable && !s.excluded && s.name !== "agent-mesh" && s.source !== "opencode",
  );
  if (bridgeServers.length === 0) {
    return undefined;
  }
  const mcpMap: Record<string, unknown> = {};
  for (const s of bridgeServers) {
    if (s.transport === "stdio" && s.command) {
      mcpMap[s.name] = {
        type: "local",
        command: [s.command, ...(s.args ?? [])],
        enabled: true,
        ...(s.env ? { environment: s.env } : {}),
      };
    } else if (s.transport === "remote" && s.url) {
      mcpMap[s.name] = {
        type: "remote",
        url: s.url,
        enabled: true,
        ...(s.headers ? { headers: s.headers } : {}),
      };
    }
  }
  if (Object.keys(mcpMap).length === 0) {
    return undefined;
  }
  let existingOverlay: Record<string, unknown> = {};
  if (existingConfigContent) {
    try {
      existingOverlay = JSON.parse(existingConfigContent) as Record<string, unknown>;
    } catch {
      existingOverlay = {};
    }
  }
  const prevMcp =
    existingOverlay.mcp && typeof existingOverlay.mcp === "object"
      ? (existingOverlay.mcp as Record<string, unknown>)
      : {};
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...existingOverlay,
      mcp: { ...mcpMap, ...prevMcp },
    }),
  };
}

export async function runOpenCode(req: RunRequest & { role?: string }): Promise<RunResult> {
  const binary = resolveBinary("opencode");
  if (!binary) {
    return {
      ok: false,
      runner: "opencode",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: "",
      durationMs: 0,
      exitCode: 127,
      rateLimited: false,
      errorKind: "not_installed",
      error: "opencode CLI is not installed or not found in PATH.",
    };
  }

  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 900_000;
  const args = buildOpenCodeRunArgs(binary, req, true);
  const resetAttemptOutputBuffer = () => {
    if (req.onAttemptReset) {
      req.onAttemptReset();
    } else if (req.runId) {
      clearLiveRunAttemptMetrics(req.runId);
    }
  };

  const envOverlay = buildOpenCodeEnvOverlay(req);

  try {
    let res = await runSubprocess(args, {
      cwd: req.cwd,
      timeoutMs,
      ...(req.startupTimeoutMs ? { startupTimeoutMs: req.startupTimeoutMs } : {}),
      ...(req.inactivityTimeoutMs ? { inactivityTimeoutMs: req.inactivityTimeoutMs } : {}),
      ...(req.maxTimeoutMs ? { maxTimeoutMs: req.maxTimeoutMs } : {}),
      detectEarlyAbort: (stream, chunk, recent) =>
        detectCliEarlyAbort("opencode", stream, chunk, recent),
      ...(envOverlay ? { env: envOverlay } : {}),
      ...(req.onOutputChunk
        ? {
            onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
            onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
          }
        : {}),
    });
    let parsed = parseOpenCodeJsonEvents(res.stdout);
    let combinedErrors = [res.stderr.trim(), parsed.errorText ?? ""].filter(Boolean).join("\n");

    // Some OpenCode models reject specific #variant suffixes (e.g. "Variant unavailable for ...").
    // Retry once without the variant suffix so the request falls back to the model's default effort.
    if (
      res.exitCode !== 0 &&
      !res.timedOut &&
      req.target.variant &&
      req.target.model &&
      /variant unavailable/i.test(combinedErrors)
    ) {
      resetAttemptOutputBuffer();
      const retryArgs = buildOpenCodeRunArgs(binary, req, false);
      const remainingTimeout = Math.max(5_000, timeoutMs - res.durationMs);
      const retryRes = await runSubprocess(retryArgs, {
        cwd: req.cwd,
        timeoutMs: remainingTimeout,
        ...(req.startupTimeoutMs !== undefined
          ? { startupTimeoutMs: req.startupTimeoutMs }
          : {}),
        ...(req.inactivityTimeoutMs !== undefined
          ? { inactivityTimeoutMs: req.inactivityTimeoutMs }
          : {}),
        ...(req.maxTimeoutMs !== undefined
          ? { maxTimeoutMs: Math.max(5_000, req.maxTimeoutMs - res.durationMs) }
          : {}),
        ...(envOverlay ? { env: envOverlay } : {}),
        ...(req.onOutputChunk
          ? {
              onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
              onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
            }
          : {}),
      });
      res = {
        ...retryRes,
        durationMs: res.durationMs + retryRes.durationMs,
      };
      parsed = parseOpenCodeJsonEvents(res.stdout);
      combinedErrors = [res.stderr.trim(), parsed.errorText ?? ""].filter(Boolean).join("\n");
    }

    // If a Google AI Ultra model uses `google/...` while OpenCode exposes another prefix
    // (e.g. `google-ultra/...`), auto-discover the live prefix and retry once.
    if (
      res.exitCode !== 0 &&
      !res.timedOut &&
      req.target.model &&
      /^google(?:-[a-z0-9_-]+)?\//i.test(req.target.model) &&
      /(?:provider|model)\s+not\s+found|unknown\s+provider/i.test(combinedErrors)
    ) {
      const discovered = await listOpenCodeModels(8_000);
      const resolvedModel = discovered.ok
        ? resolveOpenCodeGoogleModel(req.target.model, discovered.models)
        : undefined;
      if (resolvedModel && resolvedModel !== req.target.model) {
        resetAttemptOutputBuffer();
        const retryArgs = buildOpenCodeRunArgs(
          binary,
          {
            prompt: req.prompt,
            target: { ...req.target, model: resolvedModel },
            ...(req.attachments ? { attachments: req.attachments } : {}),
            ...(req.readOnly !== undefined ? { readOnly: req.readOnly } : {}),
            ...(req.role ? { role: req.role } : {}),
          },
          true,
        );
        const remainingTimeout = Math.max(5_000, timeoutMs - res.durationMs);
        const retryRes = await runSubprocess(retryArgs, {
          cwd: req.cwd,
          timeoutMs: remainingTimeout,
          ...(req.startupTimeoutMs !== undefined
            ? { startupTimeoutMs: req.startupTimeoutMs }
            : {}),
          ...(req.inactivityTimeoutMs !== undefined
            ? { inactivityTimeoutMs: req.inactivityTimeoutMs }
            : {}),
          ...(req.maxTimeoutMs !== undefined
            ? { maxTimeoutMs: Math.max(5_000, req.maxTimeoutMs - res.durationMs) }
            : {}),
          ...(envOverlay ? { env: envOverlay } : {}),
          ...(req.onOutputChunk
            ? {
                onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
                onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
              }
            : {}),
        });
        res = {
          ...retryRes,
          durationMs: res.durationMs + retryRes.durationMs,
        };
        parsed = parseOpenCodeJsonEvents(res.stdout);
        combinedErrors = [res.stderr.trim(), parsed.errorText ?? ""].filter(Boolean).join("\n");
      }
    }

    const allErrors = [combinedErrors, res.earlyAbort?.reason ?? ""].filter(Boolean).join("\n");
    const classified = res.earlyAbort
      ? {
          ok: false,
          errorKind: res.earlyAbort.errorKind,
          rateLimited: res.earlyAbort.rateLimited,
          ...(res.earlyAbort.authFixCommand ? { authFixCommand: res.earlyAbort.authFixCommand } : {}),
        }
      : classifyRunResult({
          runner: "opencode",
          timedOut: res.timedOut,
          exitCode: res.exitCode,
          hasExplicitError: Boolean(parsed.errorText),
          errorText: allErrors,
          outputText: parsed.text,
          structuredOutput: parsed.events.length > 0,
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
      ? allErrors || res.earlyAbort.reason
      : res.timedOut
        ? res.stallKind === "startup"
          ? `opencode produced no output within ${Math.round((req.startupTimeoutMs ?? timeoutMs) / 1000)}s (startup stall)`
          : res.stallKind === "inactivity"
            ? `opencode stalled with no output for ${Math.round((req.inactivityTimeoutMs ?? timeoutMs) / 1000)}s`
            : `opencode run timed out after ${timedOutAfterMs}ms`
        : !classified.ok
          ? allErrors || `opencode run failed with exit code ${res.exitCode}`
          : undefined;

    return {
      ok: classified.ok,
      runner: "opencode",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: parsed.text || combinedErrors,
      rawEvents: parsed.events,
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
      runner: "opencode",
      timedOut: false,
      exitCode: 1,
      hasExplicitError: true,
      errorText: message,
      outputText: "",
    });
    return {
      ok: false,
      runner: "opencode",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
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
