import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { quotaStatePath } from "./paths.ts";
import type { QuotaEntry, RunnerTarget } from "./types.ts";

const COOLDOWN_MINUTES = [5, 15, 30, 60] as const;

const RATE_LIMIT_RE =
  /\b429\b|rate[_ -]?limit|too many requests|quota[_ -]?exceeded|resource_exhausted|overloaded/i;

export function targetKey(target: RunnerTarget): string {
  return `${target.runner}:${target.model ?? "default"}`;
}

export function isRateLimitError(text: string): boolean {
  return RATE_LIMIT_RE.test(text);
}

export function loadQuotaState(filePath: string = quotaStatePath()): Record<string, QuotaEntry> {
  if (!existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, QuotaEntry>;
  } catch {
    return {};
  }
}

export function saveQuotaState(state: Record<string, QuotaEntry>, filePath: string = quotaStatePath()): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export function isCoolingDown(entry: QuotaEntry | undefined, nowMs: number = Date.now()): boolean {
  return Boolean(entry && entry.cooldownUntil > nowMs);
}

export function recordRateLimit(
  target: RunnerTarget,
  errorText: string,
  filePath: string = quotaStatePath(),
  nowMs: number = Date.now(),
): QuotaEntry {
  const state = loadQuotaState(filePath);
  const key = targetKey(target);
  const prev = state[key];
  const failures = (prev?.failures ?? 0) + 1;
  const idx = Math.min(failures - 1, COOLDOWN_MINUTES.length - 1);
  const minutes = COOLDOWN_MINUTES[idx] ?? 60;
  const entry: QuotaEntry = {
    key,
    failures,
    cooldownUntil: nowMs + minutes * 60_000,
    lastError: errorText.slice(0, 500),
    updatedAt: new Date(nowMs).toISOString(),
  };
  state[key] = entry;
  saveQuotaState(state, filePath);
  return entry;
}

export function recordSuccess(
  target: RunnerTarget,
  filePath: string = quotaStatePath(),
  nowMs: number = Date.now(),
): void {
  const state = loadQuotaState(filePath);
  const key = targetKey(target);
  if (!state[key]) return;
  state[key] = {
    key,
    failures: 0,
    cooldownUntil: 0,
    updatedAt: new Date(nowMs).toISOString(),
  };
  saveQuotaState(state, filePath);
}

export function orderTargetsByHealth(
  chain: RunnerTarget[],
  state: Record<string, QuotaEntry>,
  nowMs: number = Date.now(),
): {
  ready: RunnerTarget[];
  coolingDown: Array<{ target: RunnerTarget; cooldownUntil: number }>;
} {
  const ready: RunnerTarget[] = [];
  const coolingDown: Array<{ target: RunnerTarget; cooldownUntil: number }> = [];

  for (const target of chain) {
    const entry = state[targetKey(target)];
    if (isCoolingDown(entry, nowMs) && entry) {
      coolingDown.push({ target, cooldownUntil: entry.cooldownUntil });
    } else {
      ready.push(target);
    }
  }

  coolingDown.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
  return { ready, coolingDown };
}

export function clearCooldown(
  key: string,
  filePath: string = quotaStatePath(),
  nowMs: number = Date.now(),
): boolean {
  const state = loadQuotaState(filePath);
  if (!state[key]) return false;
  state[key] = {
    key,
    failures: 0,
    cooldownUntil: 0,
    updatedAt: new Date(nowMs).toISOString(),
  };
  saveQuotaState(state, filePath);
  return true;
}

export function clearAllCooldowns(filePath: string = quotaStatePath()): number {
  const state = loadQuotaState(filePath);
  const count = Object.values(state).filter(
    (entry) => entry.failures > 0 || entry.cooldownUntil > 0,
  ).length;
  saveQuotaState({}, filePath);
  return count;
}
