import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { ledgerPath } from "./paths.ts";
import type { LedgerRow } from "./types.ts";

export interface RoleLedgerStats {
  runs: number;
  ok: number;
  fallbacks: number;
  avgDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface RunnerLedgerStats {
  runs: number;
  ok: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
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
  totalTokens: number;
  totalCostUsd: number;
  byRole: Record<string, RoleLedgerStats>;
  byRunner: Record<string, RunnerLedgerStats>;
  recent: LedgerRow[];
}

export function computeRowTotalTokens(row: LedgerRow): number {
  const u = row.usage;
  if (!u) return 0;
  if (typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens) && u.totalTokens > 0) {
    return u.totalTokens;
  }
  return (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.reasoningTokens ?? 0);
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
  let totalTokens = 0;
  let totalCostUsd = 0;

  const durationTotals: Record<string, number> = {};
  const byRole: Record<string, RoleLedgerStats> = {};
  const byRunner: Record<string, RunnerLedgerStats> = {};

  for (const row of rows) {
    if (row.ok) successCount += 1;
    else failCount += 1;
    if (row.rateLimited) rateLimitedCount += 1;
    if (row.errorKind === "auth_error") authErrorCount += 1;
    if (row.fallbackUsed) fallbackCount += 1;

    const rowIn = row.usage?.inputTokens ?? 0;
    const rowOut = row.usage?.outputTokens ?? 0;
    const rowReason = row.usage?.reasoningTokens ?? 0;
    const rowCache = row.usage?.cacheReadTokens ?? 0;
    const rowTotal = computeRowTotalTokens(row);
    const rowCost = row.usage?.costUsd ?? 0;

    totalInputTokens += rowIn;
    totalOutputTokens += rowOut;
    totalReasoningTokens += rowReason;
    totalCacheReadTokens += rowCache;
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
    stats.totalTokens += rowTotal;
    stats.costUsd += rowCost;
    durationTotals[row.role] = (durationTotals[row.role] ?? 0) + (row.durationMs || 0);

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
    rStats.totalTokens += rowTotal;
    rStats.costUsd += rowCost;
  }

  for (const [role, stats] of Object.entries(byRole)) {
    stats.avgDurationMs = stats.runs > 0 ? Math.round((durationTotals[role] ?? 0) / stats.runs) : 0;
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
    totalTokens,
    totalCostUsd,
    byRole,
    byRunner,
    recent: rows.slice(-30).reverse(),
  };
}
