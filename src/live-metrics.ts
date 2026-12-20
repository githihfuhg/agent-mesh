import type { RunnerKind, RunUsage } from "./types.ts";

export type RunnerName = RunnerKind;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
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
  const valid = intervals.filter(
    ([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start,
  );
  if (valid.length === 0) return 0;
  const sorted = [...valid].sort((a, b) => a[0] - b[0]);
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
  return Math.max(0, total);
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

const CODEX_TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "mcp_tool_call",
  "file_change",
  "web_search",
]);

interface OpenCodeTokenAccumulator {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reportedTotalOnly: number;
  sawUsage: boolean;
}

function createOpenCodeTokenAccumulator(): OpenCodeTokenAccumulator {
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

function accumulateOpenCodeTokens(
  acc: OpenCodeTokenAccumulator,
  tokens: Record<string, unknown>,
): boolean {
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
      return true;
    }
    return false;
  }

  const rawIn = inp ?? 0;
  const rawOut = out ?? 0;
  const r = reasoning ?? 0;
  const cRead = cacheRead ?? 0;
  const cWrite = cacheWrite ?? 0;

  // Match src/runners/opencode.ts normalization so live usage keeps inclusive input/output.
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
  return true;
}

function buildAgyUsage(
  rawUsage: Record<string, unknown> | null | undefined,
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

/**
 * Stateful NDJSON metrics tracker for JSON-streaming runners (`codex`, `opencode`, `antigravity`).
 * Accumulates token usage and pure model generation time mid-run from complete stdout lines.
 */
export class LiveRunMetricsTracker {
  private readonly runner: RunnerName;
  private readonly now: () => number;

  // Codex state
  private codexTurnStartMs: number | undefined;
  private codexTurnToolIntervals: Array<[number, number]> = [];
  private codexOpenTools = new Map<string, number>();
  private codexToolCounter = 0;
  private codexInputTokens = 0;
  private codexOutputTokens = 0;
  private codexCacheReadTokens = 0;
  private codexCacheWriteTokens = 0;
  private codexReasoningTokens = 0;
  private codexSawUsage = false;

  // OpenCode state
  private ocStepStartRawTs: number | undefined;
  private ocStepStartEventMs: number | undefined;
  private ocStepStartArrivalMs: number | undefined;
  private ocEventToolIntervals: Array<[number, number]> = [];
  private ocArrivalToolIntervals: Array<[number, number]> = [];
  private ocOpenTools = new Map<string, number>();
  private ocAcc = createOpenCodeTokenAccumulator();
  private ocCostUsd = 0;
  private ocSawCost = false;
  private opencodeHasUntimedOutputStep = false;

  // Antigravity state
  private agyIndexedGenSec = new Map<number | string, number>();
  private agyUnindexedGenSec = 0;
  private agyIndexedUsage = new Map<number | string, RunUsage>();
  private agyUnindexedUsage: RunUsage | undefined;
  private agyAuthoritativeUsage: RunUsage | undefined;

  // Shared accumulated pure generation time (ms)
  private generationMs = 0;

  constructor(runner: RunnerName, now: () => number = () => performance.now()) {
    this.runner = runner;
    this.now = now;
  }

  private resolveNow(nowMs?: number): number {
    if (typeof nowMs === "number" && Number.isFinite(nowMs)) return nowMs;
    const value = this.now();
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  }

  private roundedGenerationMs(): number | undefined {
    const rounded = Math.round(this.generationMs);
    return Number.isFinite(rounded) && rounded > 0 ? rounded : undefined;
  }

  private effectiveGenerationMs(): number | undefined {
    if (this.opencodeHasUntimedOutputStep) return undefined;
    return this.roundedGenerationMs();
  }

  ingestLine(line: string, nowMs?: number): RunUsage | null {
    const trimmed = line.trim();
    if (!trimmed) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    const ev = asRecord(parsed);
    if (!ev) return null;
    const now = this.resolveNow(nowMs);
    switch (this.runner) {
      case "codex":
        return this.ingestCodex(ev, now);
      case "opencode":
        return this.ingestOpenCode(ev, now);
      case "antigravity":
        return this.ingestAntigravity(ev, now);
      default:
        return null;
    }
  }

  getUsage(): RunUsage | undefined {
    let usage: RunUsage | undefined;
    switch (this.runner) {
      case "codex":
        usage = this.buildCodexUsage();
        break;
      case "opencode":
        usage = this.buildOpenCodeUsage();
        break;
      case "antigravity":
        usage = this.buildAntigravityUsage();
        break;
      default:
        usage = undefined;
        break;
    }
    if (usage) return { ...usage };
    const gen = this.effectiveGenerationMs();
    return gen !== undefined ? { generationMs: gen } : undefined;
  }

  getGenerationMs(): number | undefined {
    return this.effectiveGenerationMs();
  }

  reset(): void {
    this.codexTurnStartMs = undefined;
    this.codexTurnToolIntervals = [];
    this.codexOpenTools.clear();
    this.codexToolCounter = 0;
    this.codexInputTokens = 0;
    this.codexOutputTokens = 0;
    this.codexCacheReadTokens = 0;
    this.codexCacheWriteTokens = 0;
    this.codexReasoningTokens = 0;
    this.codexSawUsage = false;

    this.ocStepStartRawTs = undefined;
    this.ocStepStartEventMs = undefined;
    this.ocStepStartArrivalMs = undefined;
    this.ocEventToolIntervals = [];
    this.ocArrivalToolIntervals = [];
    this.ocOpenTools.clear();
    this.ocAcc = createOpenCodeTokenAccumulator();
    this.ocCostUsd = 0;
    this.ocSawCost = false;
    this.opencodeHasUntimedOutputStep = false;

    this.agyIndexedGenSec.clear();
    this.agyUnindexedGenSec = 0;
    this.agyIndexedUsage.clear();
    this.agyUnindexedUsage = undefined;
    this.agyAuthoritativeUsage = undefined;

    this.generationMs = 0;
  }

  private ingestCodex(ev: Record<string, unknown>, now: number): RunUsage | null {
    const type = typeof ev.type === "string" ? ev.type : "";

    if (type === "turn.started") {
      this.codexTurnStartMs = now;
      this.codexTurnToolIntervals = [];
      this.codexOpenTools.clear();
      return null;
    }

    if (type === "item.started" || type === "item.completed") {
      const item = asRecord(ev.item);
      if (!item) return null;
      const itemType = typeof item.type === "string" ? item.type : "";
      if (!CODEX_TOOL_ITEM_TYPES.has(itemType)) return null;
      if (this.codexTurnStartMs === undefined) {
        this.codexTurnStartMs = now;
      }
      if (type === "item.started") {
        const key = this.codexStartedToolKey(item, itemType);
        this.codexOpenTools.set(key, now);
      } else {
        const key = this.codexCompletionToolKey(item, itemType);
        if (key !== undefined) {
          const start = this.codexOpenTools.get(key);
          if (start !== undefined) {
            this.codexOpenTools.delete(key);
            if (now > start) {
              this.codexTurnToolIntervals.push([start, now]);
            }
          }
        }
      }
      return null;
    }

    if (type === "turn.completed") {
      if (this.codexTurnStartMs === undefined) {
        this.codexTurnStartMs = now;
      }
      for (const start of this.codexOpenTools.values()) {
        if (now > start) {
          this.codexTurnToolIntervals.push([start, now]);
        }
      }
      this.codexOpenTools.clear();
      const toolMs = mergeIntervalsDurationMs(this.codexTurnToolIntervals);
      const turnDurationMs = Math.max(0, now - this.codexTurnStartMs);
      const turnGenMs = Math.max(0, turnDurationMs - toolMs);
      this.generationMs += turnGenMs;

      let turnSawUsage = false;
      const u = asRecord(ev.usage);
      if (u) {
        const input = finiteNonNeg(u.input_tokens);
        if (input !== undefined) {
          this.codexInputTokens += input;
          turnSawUsage = true;
        }
        const output = finiteNonNeg(u.output_tokens);
        if (output !== undefined) {
          this.codexOutputTokens += output;
          turnSawUsage = true;
        }
        const cacheRead = finiteNonNeg(u.cached_input_tokens);
        if (cacheRead !== undefined) {
          this.codexCacheReadTokens += cacheRead;
          turnSawUsage = true;
        }
        const cacheWrite = finiteNonNeg(u.cache_write_input_tokens);
        if (cacheWrite !== undefined) {
          this.codexCacheWriteTokens += cacheWrite;
          turnSawUsage = true;
        }
        const reasoning = finiteNonNeg(u.reasoning_output_tokens);
        if (reasoning !== undefined) {
          this.codexReasoningTokens += reasoning;
          turnSawUsage = true;
        }
      }
      if (turnSawUsage) {
        this.codexSawUsage = true;
      }

      this.codexTurnStartMs = undefined;
      this.codexTurnToolIntervals = [];
      this.codexOpenTools.clear();

      if (!turnSawUsage) return null;
      const snapshot = this.buildCodexUsage();
      return snapshot ? { ...snapshot } : null;
    }

    return null;
  }

  private codexItemIdKey(item: Record<string, unknown>): string | undefined {
    const id = item.id;
    if (typeof id === "string" && id.length > 0) return `id:${id}`;
    if (typeof id === "number" && Number.isFinite(id)) return `id:${id}`;
    return undefined;
  }

  private codexStartedToolKey(item: Record<string, unknown>, itemType: string): string {
    const idKey = this.codexItemIdKey(item);
    if (idKey !== undefined) return idKey;
    this.codexToolCounter += 1;
    return `${itemType}#${this.codexToolCounter}`;
  }

  private codexCompletionToolKey(
    item: Record<string, unknown>,
    itemType: string,
  ): string | undefined {
    const idKey = this.codexItemIdKey(item);
    if (idKey !== undefined) return idKey;
    const prefix = `${itemType}#`;
    for (const key of this.codexOpenTools.keys()) {
      if (key.startsWith(prefix)) return key;
    }
    return undefined;
  }

  private buildCodexUsage(): RunUsage | undefined {
    if (!this.codexSawUsage) return undefined;
    const totalTokens = this.codexInputTokens + this.codexOutputTokens;
    const gen = this.roundedGenerationMs();
    const usage: RunUsage = {
      inputTokens: this.codexInputTokens,
      outputTokens: this.codexOutputTokens,
      ...(this.codexCacheReadTokens > 0 ? { cacheReadTokens: this.codexCacheReadTokens } : {}),
      ...(this.codexCacheWriteTokens > 0 ? { cacheWriteTokens: this.codexCacheWriteTokens } : {}),
      ...(this.codexReasoningTokens > 0 ? { reasoningTokens: this.codexReasoningTokens } : {}),
      ...(totalTokens > 0 ? { totalTokens } : {}),
      ...(gen !== undefined && this.codexOutputTokens > 0 ? { generationMs: gen } : {}),
    };
    return usage;
  }

  private ingestOpenCode(ev: Record<string, unknown>, now: number): RunUsage | null {
    const type = typeof ev.type === "string" ? ev.type : "";
    const part = asRecord(ev.part);

    if (type === "step_start") {
      const rawTs = finitePos(ev.timestamp);
      this.ocStepStartRawTs = rawTs;
      this.ocStepStartEventMs = rawTs !== undefined ? normalizeTimestampMs(rawTs) : undefined;
      this.ocStepStartArrivalMs = now;
      this.ocEventToolIntervals = [];
      this.ocArrivalToolIntervals = [];
      this.ocOpenTools.clear();
      return null;
    }

    if (type === "tool_use") {
      if (!part) return null;
      const state = asRecord(part.state);
      const time = asRecord(state?.time);
      const rawStart = finitePos(time?.start);
      const rawEnd = finitePos(time?.end);
      if (rawStart !== undefined && rawEnd !== undefined) {
        const startMs = normalizeTimestampMs(rawStart);
        const endMs = normalizeTimestampMs(rawEnd);
        if (endMs > startMs) {
          this.ocEventToolIntervals.push([startMs, endMs]);
          return null;
        }
      }
      const status = typeof state?.status === "string" ? state.status : "";
      const key = this.openCodeToolKey(part);
      if (status === "running" || status === "pending") {
        this.ocOpenTools.set(key, now);
      } else if (status === "completed" || status === "error") {
        const start = this.ocOpenTools.get(key);
        if (start !== undefined) {
          this.ocOpenTools.delete(key);
          if (now > start) {
            this.ocArrivalToolIntervals.push([start, now]);
          }
        }
      }
      return null;
    }

    if (type === "step_finish") {
      let stepDurationMs: number | undefined;
      let hasValidStepTiming = false;
      let toolMs = 0;
      const rawFinishTs = finitePos(ev.timestamp);
      if (
        this.ocStepStartRawTs !== undefined &&
        this.ocStepStartEventMs !== undefined &&
        rawFinishTs !== undefined
      ) {
        const finishMs = normalizeTimestampMs(rawFinishTs);
        if (
          finishMs > this.ocStepStartEventMs &&
          (rawFinishTs >= 1e9 || finishMs - this.ocStepStartEventMs >= 1)
        ) {
          stepDurationMs = finishMs - this.ocStepStartEventMs;
          hasValidStepTiming = true;
          const clipped = clipIntervalsToRange(
            this.ocEventToolIntervals,
            this.ocStepStartEventMs,
            finishMs,
          );
          toolMs = mergeIntervalsDurationMs(clipped);
        }
      }
      if (stepDurationMs === undefined && this.ocStepStartArrivalMs !== undefined) {
        stepDurationMs = Math.max(0, now - this.ocStepStartArrivalMs);
        hasValidStepTiming = now > this.ocStepStartArrivalMs;
        const arrivalEndMs = Math.max(this.ocStepStartArrivalMs, now);
        const clipped = clipIntervalsToRange(
          this.ocArrivalToolIntervals,
          this.ocStepStartArrivalMs,
          arrivalEndMs,
        );
        toolMs = mergeIntervalsDurationMs(clipped);
      }
      const durationMs = Math.max(0, stepDurationMs ?? 0);
      const stepGenMs = Math.max(0, durationMs - toolMs);
      this.generationMs += stepGenMs;

      const stepTokens =
        asRecord(part?.tokens) ?? asRecord(ev.tokens) ?? asRecord(ev.usage);
      const outputTokensBefore = this.ocAcc.outputTokens;
      const hadTokens = stepTokens ? accumulateOpenCodeTokens(this.ocAcc, stepTokens) : false;
      const stepOutputTokens = this.ocAcc.outputTokens - outputTokensBefore;
      if (stepOutputTokens > 0 && !hasValidStepTiming) {
        this.opencodeHasUntimedOutputStep = true;
      }
      const rawCost = finiteNonNeg(part?.cost) ?? finiteNonNeg(ev.cost);
      const hadCost = rawCost !== undefined;
      if (rawCost !== undefined) {
        this.ocCostUsd += rawCost;
        this.ocSawCost = true;
      }

      this.ocStepStartRawTs = undefined;
      this.ocStepStartEventMs = undefined;
      this.ocStepStartArrivalMs = undefined;
      this.ocEventToolIntervals = [];
      this.ocArrivalToolIntervals = [];
      this.ocOpenTools.clear();

      if (!hadTokens && !hadCost) return null;
      const snapshot = this.buildOpenCodeUsage();
      return snapshot ? { ...snapshot } : null;
    }

    return null;
  }

  private openCodeToolKey(part: Record<string, unknown>): string {
    const raw = part.callID ?? part.id ?? part.tool;
    if (typeof raw === "string" && raw.length > 0) return raw;
    if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
    return "tool";
  }

  private buildOpenCodeUsage(): RunUsage | undefined {
    const acc = this.ocAcc;
    if (!acc.sawUsage && !this.ocSawCost) return undefined;
    const totalTokens = acc.inputTokens + acc.outputTokens + acc.reportedTotalOnly;
    const hasInOut = acc.inputTokens > 0 || acc.outputTokens > 0 || acc.reportedTotalOnly === 0;
    const gen = this.effectiveGenerationMs();
    const usage: RunUsage = {
      ...(acc.sawUsage
        ? {
            ...(hasInOut ? { inputTokens: acc.inputTokens, outputTokens: acc.outputTokens } : {}),
            ...(acc.reasoningTokens > 0 ? { reasoningTokens: acc.reasoningTokens } : {}),
            ...(acc.cacheReadTokens > 0 ? { cacheReadTokens: acc.cacheReadTokens } : {}),
            ...(acc.cacheWriteTokens > 0 ? { cacheWriteTokens: acc.cacheWriteTokens } : {}),
            ...(totalTokens > 0 ? { totalTokens } : {}),
            ...(gen !== undefined && acc.outputTokens > 0 ? { generationMs: gen } : {}),
          }
        : {}),
      ...(this.ocSawCost ? { costUsd: this.ocCostUsd } : {}),
    };
    return Object.keys(usage).length > 0 ? usage : undefined;
  }

  private ingestAntigravity(ev: Record<string, unknown>, now: number): RunUsage | null {
    void now;
    const eventName =
      typeof ev.event === "string"
        ? ev.event
        : typeof ev.type === "string"
          ? ev.type
          : "";

    if (eventName === "step_update") {
      const stepUpdate = asRecord(ev.step_update);
      if (!stepUpdate) return null;
      if (stepUpdate.step_type !== "agent_response" || stepUpdate.state !== "DONE") {
        return null;
      }
      const rawStepIndex = stepUpdate.step_index;
      const stepIndex: number | string | undefined =
        typeof rawStepIndex === "number" && Number.isFinite(rawStepIndex)
          ? rawStepIndex
          : typeof rawStepIndex === "string" && rawStepIndex.trim().length > 0
            ? rawStepIndex.trim()
            : undefined;

      let changed = false;
      const rawDuration = stepUpdate.duration_seconds;
      if (
        typeof rawDuration === "number" &&
        Number.isFinite(rawDuration) &&
        rawDuration > 0
      ) {
        if (stepIndex !== undefined) {
          this.agyIndexedGenSec.set(stepIndex, rawDuration);
        } else {
          this.agyUnindexedGenSec += rawDuration;
        }
        this.recomputeAgyGenerationMs();
        changed = true;
      }

      const stepRawUsage = asRecord(stepUpdate.usage) ?? asRecord(ev.usage);
      const stepCost =
        finiteNonNeg(stepUpdate.total_cost_usd) ?? finiteNonNeg(ev.total_cost_usd);
      const stepUsage = buildAgyUsage(stepRawUsage, stepCost);
      if (stepUsage) {
        if (stepIndex !== undefined) {
          this.agyIndexedUsage.set(stepIndex, stepUsage);
        } else {
          this.agyUnindexedUsage = addRunUsage(this.agyUnindexedUsage, stepUsage);
        }
        changed = true;
      }

      if (!changed) return null;
      const snapshot = this.buildAntigravityUsage();
      return snapshot ? { ...snapshot } : null;
    }

    if (eventName === "result") {
      const resultObj = asRecord(ev.result);
      const rawUsage = asRecord(ev.usage) ?? asRecord(resultObj?.usage);
      const costUsd =
        finiteNonNeg(ev.total_cost_usd) ?? finiteNonNeg(resultObj?.total_cost_usd);
      const authoritative = buildAgyUsage(rawUsage, costUsd);
      if (authoritative) {
        this.agyAuthoritativeUsage = authoritative;
      } else if (rawUsage === null && costUsd === undefined) {
        return null;
      }
      const snapshot = this.buildAntigravityUsage();
      return snapshot ? { ...snapshot } : null;
    }

    return null;
  }

  private recomputeAgyGenerationMs(): void {
    let totalSec = this.agyUnindexedGenSec;
    for (const sec of this.agyIndexedGenSec.values()) {
      totalSec += sec;
    }
    this.generationMs = totalSec > 0 ? Math.round(totalSec * 1000) : 0;
  }

  private agyAccumulatedStepUsage(): RunUsage | undefined {
    let acc: RunUsage | undefined = this.agyUnindexedUsage;
    for (const usage of this.agyIndexedUsage.values()) {
      acc = addRunUsage(acc, usage);
    }
    return acc;
  }

  private buildAntigravityUsage(): RunUsage | undefined {
    let base: RunUsage | undefined;
    if (this.agyAuthoritativeUsage) {
      const stepUsage = this.agyAccumulatedStepUsage();
      base = usageHasTokenFields(this.agyAuthoritativeUsage)
        ? this.agyAuthoritativeUsage
        : stepUsage
          ? { ...stepUsage, ...this.agyAuthoritativeUsage }
          : this.agyAuthoritativeUsage;
    } else {
      base = this.agyAccumulatedStepUsage();
    }

    const gen = this.roundedGenerationMs();
    if (!base) {
      return gen !== undefined ? { generationMs: gen } : undefined;
    }
    const usage: RunUsage = { ...base };
    if (gen !== undefined && (usage.outputTokens ?? 0) > 0) {
      usage.generationMs = gen;
    } else if ("generationMs" in usage) {
      delete usage.generationMs;
    }
    return usage;
  }
}
