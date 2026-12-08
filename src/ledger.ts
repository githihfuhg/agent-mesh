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
  totalCostUsd: number;
  byRole: Record<string, RoleLedgerStats>;
  recent: LedgerRow[];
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
  let totalCostUsd = 0;

  const durationTotals: Record<string, number> = {};
  const byRole: Record<string, RoleLedgerStats> = {};

  for (const row of rows) {
    if (row.ok) successCount += 1;
    else failCount += 1;
    if (row.rateLimited) rateLimitedCount += 1;
    if (row.errorKind === "auth_error") authErrorCount += 1;
    if (row.fallbackUsed) fallbackCount += 1;

    if (row.usage) {
      totalInputTokens += row.usage.inputTokens ?? 0;
      totalOutputTokens += row.usage.outputTokens ?? 0;
      totalCostUsd += row.usage.costUsd ?? 0;
    }

    const stats = (byRole[row.role] ??= {
      runs: 0,
      ok: 0,
      fallbacks: 0,
      avgDurationMs: 0,
    });
    stats.runs += 1;
    if (row.ok) stats.ok += 1;
    if (row.fallbackUsed) stats.fallbacks += 1;
    durationTotals[row.role] = (durationTotals[row.role] ?? 0) + (row.durationMs || 0);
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
    totalCostUsd,
    byRole,
    recent: rows.slice(-15).reverse(),
  };
}
