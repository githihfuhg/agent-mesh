import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { ledgerPath } from "./paths.ts";
import { computeOutputSpeed, modelStatsKey, roundOutputSpeed, type OutputSpeed } from "./speed.ts";
import type { LedgerRow, RunUsage, RunnerKind } from "./types.ts";

export interface NormalizedUsage {
  /** Total input tokens (including cached reads and cache writes). */
  inputTokens: number;
  /** Uncached (new) input tokens. */
  uncachedInputTokens: number;
  /** Total output tokens (including reasoning). */
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

function nonNegFinite(value?: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function normalizeRunUsage(u?: RunUsage, runner?: string): NormalizedUsage {
  if (!u) {
    return {
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
    };
  }
  const rawIn = nonNegFinite(u.inputTokens);
  const rawOut = nonNegFinite(u.outputTokens);
  const reasoning = nonNegFinite(u.reasoningTokens);
  const cacheRead = nonNegFinite(u.cacheReadTokens);
  const cacheWrite = nonNegFinite(u.cacheWriteTokens);
  const rawTotal = nonNegFinite(u.totalTokens);
  const hadInvalidComponent =
    (u.inputTokens !== undefined && (!Number.isFinite(u.inputTokens) || u.inputTokens < 0)) ||
    (u.outputTokens !== undefined && (!Number.isFinite(u.outputTokens) || u.outputTokens < 0));

  // Backward compatibility: older OpenCode rows stored uncached inputTokens and non-reasoning
  // outputTokens separately while setting totalTokens = rawIn + rawOut + reasoning + cacheRead + cacheWrite.
  // Restrict this heuristic to OpenCode (or unspecified runner) so other runners are never re-expanded.
  const allowLegacyExclusive = runner === undefined || runner === "opencode";
  const exclusiveSum = rawIn + rawOut + reasoning + cacheRead + cacheWrite;
  const isLegacyExclusive =
    allowLegacyExclusive &&
    rawTotal > 0 &&
    rawTotal > rawIn + rawOut &&
    rawTotal === exclusiveSum;

  const inputTokens = isLegacyExclusive ? rawIn + cacheRead + cacheWrite : rawIn;
  const outputTokens = isLegacyExclusive ? rawOut + reasoning : rawOut;
  const uncachedInputTokens = isLegacyExclusive
    ? rawIn
    : Math.max(0, rawIn - cacheRead - cacheWrite);
  const totalTokens =
    !hadInvalidComponent && rawTotal > 0 ? rawTotal : inputTokens + outputTokens;

  return {
    inputTokens,
    uncachedInputTokens,
    outputTokens,
    reasoningTokens: reasoning,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens,
  };
}

export interface RoleLedgerStats {
  runs: number;
  ok: number;
  fallbacks: number;
  avgDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
  avgOutputTokPerSec?: number;
  speedSource?: "generation" | "wall";
}

export interface RunnerLedgerStats {
  runs: number;
  ok: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
  avgOutputTokPerSec?: number;
  speedSource?: "generation" | "wall";
}

export interface ModelLedgerStats {
  key: string;
  runner: RunnerKind;
  model?: string;
  variant?: string;
  runs: number;
  ok: number;
  fallbacks: number;
  avgDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
  avgOutputTokPerSec?: number;
  speedSource?: "generation" | "wall";
  speedRuns: number;
  speedOutputTokens: number;
  speedBasisMs: number;
}

export interface LedgerSummary {
  totalRuns: number;
  successCount: number;
  failCount: number;
  rateLimitedCount: number;
  authErrorCount: number;
  fallbackCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  byRole: Record<string, RoleLedgerStats>;
  byRunner: Record<string, RunnerLedgerStats>;
  byModel: Record<string, ModelLedgerStats>;
  recent: LedgerRow[];
}

export function computeRowTotalTokens(row: LedgerRow): number {
  return normalizeRunUsage(row.usage, row.runner).totalTokens;
}

export async function appendLedger(row: LedgerRow, filePath: string = ledgerPath()): Promise<void> {
  try {
    await mkdir(dirname(filePath), { recursive: true });
    await appendFile(filePath, `${JSON.stringify(row)}\n`, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[agent-mesh] failed to append ledger: ${message}`);
  }
}

export function readLedger(filePath: string = ledgerPath()): LedgerRow[] {
  if (!existsSync(filePath)) return [];
  let raw = "";
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return [];
  }

  const rows: LedgerRow[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Partial<LedgerRow>;
        if (typeof rec.ts === "string" && typeof rec.role === "string" && typeof rec.runner === "string") {
          rows.push(rec as LedgerRow);
        }
      }
    } catch {
      // Skip malformed line.
    }
  }
  return rows;
}

interface SpeedAccumulator {
  genOutputTokens: number;
  genBasisMs: number;
  genRuns: number;
  allOutputTokens: number;
  allBasisMs: number;
  allSpeedRuns: number;
}

function createSpeedAccumulator(): SpeedAccumulator {
  return {
    genOutputTokens: 0,
    genBasisMs: 0,
    genRuns: 0,
    allOutputTokens: 0,
    allBasisMs: 0,
    allSpeedRuns: 0,
  };
}

function getSpeedAccumulator(
  map: Map<string, SpeedAccumulator>,
  key: string,
): SpeedAccumulator {
  let acc = map.get(key);
  if (!acc) {
    acc = createSpeedAccumulator();
    map.set(key, acc);
  }
  return acc;
}

function accumulateSpeed(acc: SpeedAccumulator, speed: OutputSpeed | undefined): void {
  if (!speed) return;
  acc.allOutputTokens += speed.outputTokens;
  acc.allBasisMs += speed.basisMs;
  acc.allSpeedRuns += 1;
  if (speed.source === "generation") {
    acc.genOutputTokens += speed.outputTokens;
    acc.genBasisMs += speed.basisMs;
    acc.genRuns += 1;
  }
}

function finalizeSpeed(acc: SpeedAccumulator): {
  avgOutputTokPerSec?: number;
  speedSource?: "generation" | "wall";
  speedRuns: number;
  speedOutputTokens: number;
  speedBasisMs: number;
} {
  if (acc.genBasisMs > 0 && acc.genOutputTokens > 0) {
    const avgOutputTokPerSec = roundOutputSpeed(
      acc.genOutputTokens / (acc.genBasisMs / 1000),
    );
    if (avgOutputTokPerSec !== undefined) {
      return {
        avgOutputTokPerSec,
        speedSource: "generation",
        speedRuns: acc.genRuns,
        speedOutputTokens: acc.genOutputTokens,
        speedBasisMs: acc.genBasisMs,
      };
    }
  }
  if (acc.allBasisMs > 0 && acc.allOutputTokens > 0) {
    const avgOutputTokPerSec = roundOutputSpeed(
      acc.allOutputTokens / (acc.allBasisMs / 1000),
    );
    if (avgOutputTokPerSec !== undefined) {
      return {
        avgOutputTokPerSec,
        speedSource: "wall",
        speedRuns: acc.allSpeedRuns,
        speedOutputTokens: acc.allOutputTokens,
        speedBasisMs: acc.allBasisMs,
      };
    }
  }
  return { speedRuns: 0, speedOutputTokens: 0, speedBasisMs: 0 };
}

export function summarizeLedger(rows: LedgerRow[]): LedgerSummary {
  let successCount = 0;
  let failCount = 0;
  let rateLimitedCount = 0;
  let authErrorCount = 0;
  let fallbackCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalReasoningTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;

  const durationTotals: Record<string, number> = {};
  const modelDurationTotals: Record<string, number> = {};
  const byRole: Record<string, RoleLedgerStats> = {};
  const byRunner: Record<string, RunnerLedgerStats> = {};
  const byModel: Record<string, ModelLedgerStats> = {};
  const roleSpeed = new Map<string, SpeedAccumulator>();
  const runnerSpeed = new Map<string, SpeedAccumulator>();
  const modelSpeed = new Map<string, SpeedAccumulator>();

  for (const row of rows) {
    if (row.ok) successCount += 1;
    else failCount += 1;
    if (row.rateLimited) rateLimitedCount += 1;
    if (row.errorKind === "auth_error") authErrorCount += 1;
    if (row.fallbackUsed) fallbackCount += 1;

    const norm = normalizeRunUsage(row.usage, row.runner);
    const rowIn = norm.inputTokens;
    const rowOut = norm.outputTokens;
    const rowReason = norm.reasoningTokens;
    const rowCacheRead = norm.cacheReadTokens;
    const rowCacheWrite = norm.cacheWriteTokens;
    const rowTotal = norm.totalTokens;
    const rowCost = nonNegFinite(row.usage?.costUsd);
    const speed = computeOutputSpeed(
      { outputTokens: norm.outputTokens, generationMs: row.usage?.generationMs },
      row.durationMs,
    );

    totalInputTokens += rowIn;
    totalOutputTokens += rowOut;
    totalReasoningTokens += rowReason;
    totalCacheReadTokens += rowCacheRead;
    totalCacheWriteTokens += rowCacheWrite;
    totalTokens += rowTotal;
    totalCostUsd += rowCost;

    const stats = (byRole[row.role] ??= {
      runs: 0,
      ok: 0,
      fallbacks: 0,
      avgDurationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    });
    stats.runs += 1;
    if (row.ok) stats.ok += 1;
    if (row.fallbackUsed) stats.fallbacks += 1;
    stats.inputTokens += rowIn;
    stats.outputTokens += rowOut;
    if (rowCacheRead > 0) {
      stats.cacheReadTokens = (stats.cacheReadTokens ?? 0) + rowCacheRead;
    }
    if (rowCacheWrite > 0) {
      stats.cacheWriteTokens = (stats.cacheWriteTokens ?? 0) + rowCacheWrite;
    }
    stats.totalTokens += rowTotal;
    stats.costUsd += rowCost;
    durationTotals[row.role] = (durationTotals[row.role] ?? 0) + (row.durationMs || 0);
    accumulateSpeed(getSpeedAccumulator(roleSpeed, row.role), speed);

    const rStats = (byRunner[row.runner] ??= {
      runs: 0,
      ok: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    });
    rStats.runs += 1;
    if (row.ok) rStats.ok += 1;
    rStats.inputTokens += rowIn;
    rStats.outputTokens += rowOut;
    if (rowCacheRead > 0) {
      rStats.cacheReadTokens = (rStats.cacheReadTokens ?? 0) + rowCacheRead;
    }
    if (rowCacheWrite > 0) {
      rStats.cacheWriteTokens = (rStats.cacheWriteTokens ?? 0) + rowCacheWrite;
    }
    rStats.totalTokens += rowTotal;
    rStats.costUsd += rowCost;
    accumulateSpeed(getSpeedAccumulator(runnerSpeed, row.runner), speed);

    const modelKey = modelStatsKey(row.runner, row.model, row.variant);
    const mStats = (byModel[modelKey] ??= {
      key: modelKey,
      runner: row.runner,
      ...(row.model ? { model: row.model } : {}),
      ...(row.variant ? { variant: row.variant } : {}),
      runs: 0,
      ok: 0,
      fallbacks: 0,
      avgDurationMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      speedRuns: 0,
      speedOutputTokens: 0,
      speedBasisMs: 0,
    });
    mStats.runs += 1;
    if (row.ok) mStats.ok += 1;
    if (row.fallbackUsed) mStats.fallbacks += 1;
    mStats.inputTokens += rowIn;
    mStats.outputTokens += rowOut;
    if (rowReason > 0) {
      mStats.reasoningTokens = (mStats.reasoningTokens ?? 0) + rowReason;
    }
    if (rowCacheRead > 0) {
      mStats.cacheReadTokens = (mStats.cacheReadTokens ?? 0) + rowCacheRead;
    }
    if (rowCacheWrite > 0) {
      mStats.cacheWriteTokens = (mStats.cacheWriteTokens ?? 0) + rowCacheWrite;
    }
    mStats.totalTokens += rowTotal;
    mStats.costUsd += rowCost;
    modelDurationTotals[modelKey] = (modelDurationTotals[modelKey] ?? 0) + (row.durationMs || 0);
    accumulateSpeed(getSpeedAccumulator(modelSpeed, modelKey), speed);
  }

  for (const [role, stats] of Object.entries(byRole)) {
    stats.avgDurationMs = stats.runs > 0 ? Math.round((durationTotals[role] ?? 0) / stats.runs) : 0;
    const speed = finalizeSpeed(roleSpeed.get(role) ?? createSpeedAccumulator());
    if (speed.avgOutputTokPerSec !== undefined) {
      stats.avgOutputTokPerSec = speed.avgOutputTokPerSec;
    }
    if (speed.speedSource !== undefined) {
      stats.speedSource = speed.speedSource;
    }
  }

  for (const [runner, stats] of Object.entries(byRunner)) {
    const speed = finalizeSpeed(runnerSpeed.get(runner) ?? createSpeedAccumulator());
    if (speed.avgOutputTokPerSec !== undefined) {
      stats.avgOutputTokPerSec = speed.avgOutputTokPerSec;
    }
    if (speed.speedSource !== undefined) {
      stats.speedSource = speed.speedSource;
    }
  }

  for (const [key, stats] of Object.entries(byModel)) {
    stats.avgDurationMs =
      stats.runs > 0 ? Math.round((modelDurationTotals[key] ?? 0) / stats.runs) : 0;
    const speed = finalizeSpeed(modelSpeed.get(key) ?? createSpeedAccumulator());
    if (speed.avgOutputTokPerSec !== undefined) {
      stats.avgOutputTokPerSec = speed.avgOutputTokPerSec;
    }
    if (speed.speedSource !== undefined) {
      stats.speedSource = speed.speedSource;
    }
    stats.speedRuns = speed.speedRuns;
    stats.speedOutputTokens = speed.speedOutputTokens;
    stats.speedBasisMs = speed.speedBasisMs;
  }

  return {
    totalRuns: rows.length,
    successCount,
    failCount,
    rateLimitedCount,
    authErrorCount,
    fallbackCount,
    totalInputTokens,
    totalOutputTokens,
    totalReasoningTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    totalTokens,
    totalCostUsd,
    byRole,
    byRunner,
    byModel,
    recent: rows.slice(-30).reverse(),
  };
}
