import type { LedgerRow, ModelLedgerStats, RunUsage } from '../../api/types';

export interface NormalizedUsage {
  inputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

function nonNegFinite(value?: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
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

  const allowLegacyExclusive = runner === undefined || runner === 'opencode';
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

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatAge(ms: number): string {
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatRemaining(until: number, now: number): string {
  const diff = Math.max(0, until - now);
  if (diff === 0) return 'Expired';
  const sec = Math.ceil(diff / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

// Keep the run speed calculation and tooltip in sync with src/speed.ts.
export interface OutputSpeed {
  tokensPerSec: number;
  outputTokens: number;
  basisMs: number;
  source: 'generation' | 'wall';
}

export function computeOutputSpeed(
  usage?: Pick<RunUsage, 'outputTokens' | 'generationMs'>,
  durationMs?: number,
): OutputSpeed | undefined {
  const outputTokens = usage?.outputTokens;
  if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens <= 0) {
    return undefined;
  }

  let basisMs: number;
  let source: 'generation' | 'wall';
  if (
    typeof usage?.generationMs === 'number' &&
    Number.isFinite(usage.generationMs) &&
    usage.generationMs > 0
  ) {
    basisMs = usage.generationMs;
    source = 'generation';
  } else if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0) {
    basisMs = durationMs;
    source = 'wall';
  } else {
    return undefined;
  }

  const tokensPerSec = outputTokens / (basisMs / 1000);
  if (!Number.isFinite(tokensPerSec) || tokensPerSec <= 0) {
    return undefined;
  }

  return {
    tokensPerSec,
    outputTokens,
    basisMs,
    source,
  };
}

export function formatOutputSpeed(speed?: OutputSpeed | number): string {
  const val = typeof speed === 'number' ? speed : speed?.tokensPerSec;
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
    return '';
  }
  if (val < 10) {
    return `${val.toFixed(1)} tok/s`;
  }
  return `${Math.round(val)} tok/s`;
}

function formatDurationForTooltip(ms: number): string {
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(1)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  if (remSec === 60) {
    return `${mins + 1}m 0s`;
  }
  return `${mins}m ${remSec}s`;
}

export function formatOutputSpeedTooltip(
  usage?: Pick<RunUsage, 'outputTokens' | 'generationMs'>,
  durationMs?: number,
): string {
  const speed = computeOutputSpeed(usage, durationMs);
  if (!speed) return '';

  const formattedSpeed = formatOutputSpeed(speed);
  if (!formattedSpeed) return '';
  const formattedTokens = speed.outputTokens.toLocaleString('en-US');

  if (speed.source === 'generation') {
    const genDur = formatDurationForTooltip(speed.basisMs);
    let tooltip = `Model speed: ${formattedSpeed} (${formattedTokens} out tok / ${genDur} gen)`;
    if (
      typeof durationMs === 'number' &&
      Number.isFinite(durationMs) &&
      durationMs > speed.basisMs * 1.05
    ) {
      const endToEndSpeed = formatOutputSpeed(speed.outputTokens / (durationMs / 1000));
      if (endToEndSpeed) {
        const wallDur = formatDurationForTooltip(durationMs);
        tooltip += `\nEnd-to-end: ${endToEndSpeed} (${wallDur} total)`;
      }
    }
    return tooltip;
  }

  const wallDur = formatDurationForTooltip(speed.basisMs);
  return `Avg speed: ${formattedSpeed} (${formattedTokens} out tok / ${wallDur} wall)`;
}

export function lookupModelSpeed(
  byModel: Record<string, ModelLedgerStats> | undefined,
  runner: string,
  model?: string,
  variant?: string,
): {
  avgOutputTokPerSec: number;
  speedSource: 'generation' | 'wall';
  runs: number;
  exactVariant: boolean;
} | undefined {
  if (!byModel) return undefined;
  const name = model?.trim() || 'default';
  const variantName = variant?.trim();
  const exact = variantName ? byModel[`${runner}:${name}#${variantName}`] : undefined;
  const exactSpeed = nonNegFinite(exact?.avgOutputTokPerSec);
  if (exact && exactSpeed) {
    return {
      avgOutputTokPerSec: exactSpeed,
      speedSource: exact.speedSource ?? 'wall',
      runs: exact.speedRuns,
      exactVariant: true,
    };
  }

  const emptyTotals = () => ({
    outputTokens: 0,
    basisMs: 0,
    runs: 0,
    weightedSpeed: 0,
    hasLegacy: false,
  });
  const totals = { generation: emptyTotals(), wall: emptyTotals() };
  for (const stats of Object.values(byModel)) {
    if (stats.runner !== runner || (stats.model?.trim() || 'default') !== name) continue;
    const runs = nonNegFinite(stats.speedRuns);
    if (!runs) continue;
    const tokens = nonNegFinite(stats.speedOutputTokens);
    const ms = nonNegFinite(stats.speedBasisMs);
    const legacy = stats.speedOutputTokens === undefined && stats.speedBasisMs === undefined;
    const speed = nonNegFinite(stats.avgOutputTokPerSec);
    if (legacy ? !speed : !tokens || !ms) continue;

    // Older servers only supplied per-variant averages and observation counts.
    const total = totals[stats.speedSource ?? 'wall'];
    total.hasLegacy ||= legacy;
    total.outputTokens += tokens;
    total.basisMs += ms;
    total.weightedSpeed += (speed || tokens / (ms / 1000)) * runs;
    total.runs += runs;
  }
  const speedSource = totals.generation.runs ? 'generation' : 'wall';
  const { outputTokens, basisMs, weightedSpeed, runs, hasLegacy } = totals[speedSource];
  if (!runs) return undefined;
  const avgOutputTokPerSec = hasLegacy
    ? weightedSpeed / runs
    : Math.round((outputTokens / (basisMs / 1000)) * 10) / 10;
  if (!nonNegFinite(avgOutputTokPerSec)) return undefined;
  return { avgOutputTokPerSec, speedSource, runs, exactVariant: false };
}

export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(Math.round(count));
}

export function rowTotalTokens(row: LedgerRow): number {
  return normalizeRunUsage(row.usage, row.runner).totalTokens;
}

export function formatUsageTooltip(usage?: RunUsage, runner?: string): string {
  const norm = normalizeRunUsage(usage, runner);
  if (norm.totalTokens <= 0) return '';
  const inParts: string[] = [];
  if (norm.cacheReadTokens > 0 || norm.cacheWriteTokens > 0) {
    inParts.push(`${norm.uncachedInputTokens.toLocaleString()} new`);
    if (norm.cacheReadTokens > 0) {
      inParts.push(`${norm.cacheReadTokens.toLocaleString()} cached`);
    }
    if (norm.cacheWriteTokens > 0) {
      inParts.push(`${norm.cacheWriteTokens.toLocaleString()} cache write`);
    }
  } else {
    inParts.push(norm.inputTokens.toLocaleString());
  }
  const outPart =
    norm.reasoningTokens > 0
      ? norm.reasoningTokens <= norm.outputTokens
        ? `${norm.outputTokens.toLocaleString()} out (${norm.reasoningTokens.toLocaleString()} reasoning)`
        : `${norm.outputTokens.toLocaleString()} out · ${norm.reasoningTokens.toLocaleString()} reasoning`
      : `${norm.outputTokens.toLocaleString()} out`;
  return `${inParts.join(' + ')} in / ${outPart}`;
}

export function formatStatsTooltip(stats: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}): string {
  const cacheRead = nonNegFinite(stats.cacheReadTokens);
  const cacheWrite = nonNegFinite(stats.cacheWriteTokens);
  const safeIn = nonNegFinite(stats.inputTokens);
  const safeOut = nonNegFinite(stats.outputTokens);
  const uncachedIn = Math.max(0, safeIn - cacheRead - cacheWrite);
  const inParts: string[] = [];
  if (cacheRead > 0 || cacheWrite > 0) {
    inParts.push(`${uncachedIn.toLocaleString()} new`);
    if (cacheRead > 0) inParts.push(`${cacheRead.toLocaleString()} cached`);
    if (cacheWrite > 0) inParts.push(`${cacheWrite.toLocaleString()} cache write`);
  } else {
    inParts.push(safeIn.toLocaleString());
  }
  const reasoning = nonNegFinite(stats.reasoningTokens);
  const outPart =
    reasoning > 0
      ? reasoning <= safeOut
        ? `${safeOut.toLocaleString()} out (${reasoning.toLocaleString()} reasoning)`
        : `${safeOut.toLocaleString()} out · ${reasoning.toLocaleString()} reasoning`
      : `${safeOut.toLocaleString()} out`;
  return `${inParts.join(' + ')} in / ${outPart}`;
}

export function formatCacheShare(cacheReadTokens: number, inputTokens: number): string | null {
  const safeCache = nonNegFinite(cacheReadTokens);
  const safeIn = nonNegFinite(inputTokens);
  if (safeCache <= 0 || safeIn <= 0) return null;
  const pct = Math.min(100, Math.round((safeCache / safeIn) * 100));
  return pct > 0 ? `${pct}% cached` : null;
}

export function formatResetShort(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `Resets ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  }
  return `Resets ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

export function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

export function formatDisplayPath(fullPath: string): string {
  return fullPath.replace(/^\/(?:Users|home)\/[^/]+/, '~');
}

export function formatShortModel(runner: string, model?: string, variant?: string): string {
  const clean = model ? model.replace(/^[^/]+\//, '') : 'default';
  return `${runner}:${clean}${variant ? `#${variant}` : ''}`;
}
