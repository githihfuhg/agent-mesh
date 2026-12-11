import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { quotaStatePath } from "./paths.ts";
import { poolIdForTarget, poolKey } from "./quota-pools.ts";
import type { QuotaEntry, QuotaPoolId, RunnerKind, RunnerTarget } from "./types.ts";

const COOLDOWN_MINUTES = [5, 15, 30, 60] as const;
const MIN_PARSED_RESET_MS = 30_000;
const MAX_PARSED_RESET_MS = 24 * 3_600_000;

const RATE_LIMIT_RE =
  /\b429\b|rate[_ -]?limit|too many requests|quota[_ -]?exceeded|quota reached|usage limit reached|individual quota|resource_exhausted|overloaded/i;

const POOL_QUOTA_EXHAUSTED_RE =
  /individual quota|usage limit reached|quota reached|quota[_ -]?exceeded|resource_exhausted|5[- ]?hour|weekly limit|monthly limit|resets?\s+in/i;

export function isPoolLevelRateLimit(target: RunnerTarget, errorText: string): boolean {
  if (target.runner === "antigravity" || target.runner === "codex" || target.runner === "claude") {
    return true;
  }
  return POOL_QUOTA_EXHAUSTED_RE.test(errorText);
}

const AUTH_ERROR_RE =
  /\b401\b|\b403\b|unauthorized|unauthenticated|permission_denied|invalid[_ -]?api[_ -]?key|not logged in|login required|please log in|authentication[_ -]?error|token expired|expired token|auth(?:entication)? failed|missing credentials/i;

const NOT_INSTALLED_RE =
  /ENOENT|command not found|executable not found|no such file or directory/i;

export function targetKey(target: RunnerTarget): string {
  return `${target.runner}:${target.model ?? "default"}`;
}

export function providerKey(target: RunnerTarget): string {
  if (target.runner === "opencode" && target.model && target.model.includes("/")) {
    const subProvider = target.model.split("/")[0]!;
    return `opencode-provider:${subProvider}`;
  }
  return `provider:${target.runner}`;
}

export function authFixCommandFor(runner: RunnerKind): string {
  switch (runner) {
    case "opencode":
      return "opencode auth login";
    case "codex":
      return "codex login";
    case "antigravity":
      return "agy";
    case "claude":
      return "claude auth login";
    case "ollama":
      return "ollama serve";
  }
}

export function isRateLimitError(text: string): boolean {
  return RATE_LIMIT_RE.test(text);
}

export function isAuthError(text: string): boolean {
  return AUTH_ERROR_RE.test(text);
}

export function isNotInstalledError(text: string): boolean {
  return NOT_INSTALLED_RE.test(text);
}

/**
 * Parse a provider-reported cooldown / reset duration from raw error text.
 * Supports:
 *   - "Resets in 1h5m38s", "Resets in 4h 23m 14s", "Resets in 45m", "try again in 30s"
 *   - "retry-after: 120" / "retry_after=120"
 *   - "resets at 2026-12-11T20:00:00Z"
 */
export function parseResetDurationMs(errorText: string, nowMs: number = Date.now()): number | null {
  if (!errorText) return null;

  // 1. Human duration: "resets in 1h5m38s" / "try again in 2m 10s" / "retry in 45s"
  const relMatch = errorText.match(
    /(?:resets?\s+in|try\s+again\s+in|retry\s+in|wait\s+for)\s+((?:\d+\s*(?:d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)\s*)+)/i,
  );
  if (relMatch?.[1]) {
    let totalMs = 0;
    const partRe = /(\d+)\s*(d|days?|h|hrs?|hours?|m|mins?|minutes?|s|secs?|seconds?)/gi;
    let m: RegExpExecArray | null;
    while ((m = partRe.exec(relMatch[1])) !== null) {
      const value = Number.parseInt(m[1]!, 10);
      if (!Number.isFinite(value) || value < 0) continue;
      const unit = m[2]!.toLowerCase();
      if (unit.startsWith("d")) totalMs += value * 86_400_000;
      else if (unit.startsWith("h")) totalMs += value * 3_600_000;
      else if (unit.startsWith("m")) totalMs += value * 60_000;
      else if (unit.startsWith("s")) totalMs += value * 1_000;
    }
    if (totalMs > 0) {
      return Math.max(MIN_PARSED_RESET_MS, Math.min(MAX_PARSED_RESET_MS, totalMs));
    }
  }

  // 2. Retry-After header / field in seconds
  const retryAfterMatch = errorText.match(/retry[-_ ]?after\s*[:=]\s*(\d+)/i);
  if (retryAfterMatch?.[1]) {
    const secs = Number.parseInt(retryAfterMatch[1], 10);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.max(MIN_PARSED_RESET_MS, Math.min(MAX_PARSED_RESET_MS, secs * 1_000));
    }
  }

  // 3. Explicit ISO timestamp: "resets at 2026-12-11T20:00:00Z"
  const isoMatch = errorText.match(
    /(?:resets?\s+at|available\s+at)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/i,
  );
  if (isoMatch?.[1]) {
    const ts = Date.parse(isoMatch[1]);
    if (Number.isFinite(ts) && ts > nowMs) {
      const diff = ts - nowMs;
      return Math.max(MIN_PARSED_RESET_MS, Math.min(MAX_PARSED_RESET_MS, diff));
    }
  }

  return null;
}

export function getPoolCooldownUntil(
  poolId: QuotaPoolId,
  state: Record<string, QuotaEntry>,
  nowMs: number = Date.now(),
): number {
  const entry = state[poolKey(poolId)];
  if (!entry || entry.cooldownUntil <= nowMs) return 0;
  return entry.cooldownUntil;
}

export function isPoolCoolingDown(
  poolId: QuotaPoolId,
  state: Record<string, QuotaEntry>,
  nowMs: number = Date.now(),
): boolean {
  return getPoolCooldownUntil(poolId, state, nowMs) > nowMs;
}

export function isPoolAuthBlocked(
  poolId: QuotaPoolId,
  state: Record<string, QuotaEntry>,
): QuotaEntry | undefined {
  if (poolId.startsWith("antigravity:")) {
    return state["provider:antigravity"]?.authError ? state["provider:antigravity"] : undefined;
  }
  if (poolId.startsWith("opencode:")) {
    const sub = poolId.slice("opencode:".length);
    const subKey =
      sub === "go"
        ? "opencode-provider:opencode-go"
        : sub === "zen"
          ? "opencode-provider:opencode"
          : `opencode-provider:${sub}`;
    if (state[subKey]?.authError) return state[subKey];
    if (state["provider:opencode"]?.authError) return state["provider:opencode"];
    return undefined;
  }
  const pKey = `provider:${poolId}`;
  return state[pKey]?.authError ? state[pKey] : undefined;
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

export function saveQuotaState(
  state: Record<string, QuotaEntry>,
  filePath: string = quotaStatePath(),
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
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
  const pId = poolIdForTarget(target, errorText);
  const pKey = poolKey(pId);

  // Parse exact reset time from raw error text BEFORE truncating to 500 chars.
  const parsedResetMs = parseResetDurationMs(errorText, nowMs);

  const prev = state[key];
  const failures = (prev?.failures ?? 0) + 1;
  const idx = Math.min(failures - 1, COOLDOWN_MINUTES.length - 1);
  const fallbackMs = (COOLDOWN_MINUTES[idx] ?? 60) * 60_000;
  const cooldownUntil = nowMs + (parsedResetMs ?? fallbackMs);
  const truncatedError = errorText.slice(0, 500);
  const updatedAt = new Date(nowMs).toISOString();

  const entry: QuotaEntry = {
    key,
    failures,
    cooldownUntil,
    ...(prev?.authError ? { authError: prev.authError } : {}),
    ...(prev?.authFixCommand ? { authFixCommand: prev.authFixCommand } : {}),
    lastError: truncatedError,
    updatedAt,
  };
  state[key] = entry;

  // Record pool-level cooldown when the rate limit applies to the shared subscription pool
  // (always true for antigravity/codex/claude; for opencode when the error indicates quota exhaustion
  // rather than single-model transient throttling).
  if (isPoolLevelRateLimit(target, errorText)) {
    const prevPool = state[pKey];
    const poolFailures = (prevPool?.failures ?? 0) + 1;
    const poolIdx = Math.min(poolFailures - 1, COOLDOWN_MINUTES.length - 1);
    const poolFallbackMs = (COOLDOWN_MINUTES[poolIdx] ?? 60) * 60_000;
    const poolCooldownUntil = Math.max(
      prevPool?.cooldownUntil ?? 0,
      nowMs + (parsedResetMs ?? poolFallbackMs),
    );
    state[pKey] = {
      key: pKey,
      failures: poolFailures,
      cooldownUntil: poolCooldownUntil,
      lastError: truncatedError,
      updatedAt,
    };
  }

  saveQuotaState(state, filePath);
  return entry;
}

export function recordAuthError(
  target: RunnerTarget,
  errorText: string,
  filePath: string = quotaStatePath(),
  nowMs: number = Date.now(),
): QuotaEntry {
  const state = loadQuotaState(filePath);
  const key = providerKey(target);
  const prev = state[key];
  const fixCommand = authFixCommandFor(target.runner);
  const entry: QuotaEntry = {
    key,
    failures: (prev?.failures ?? 0) + 1,
    cooldownUntil: 0,
    authError: true,
    authFixCommand: fixCommand,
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
  const tKey = targetKey(target);
  const pKey = providerKey(target);
  const poolStateKey = poolKey(poolIdForTarget(target));
  let changed = false;

  if (state[tKey] && (state[tKey].failures > 0 || state[tKey].cooldownUntil > 0 || state[tKey].authError)) {
    state[tKey] = {
      key: tKey,
      failures: 0,
      cooldownUntil: 0,
      updatedAt: new Date(nowMs).toISOString(),
    };
    changed = true;
  }

  if (state[poolStateKey] && (state[poolStateKey].failures > 0 || state[poolStateKey].cooldownUntil > 0)) {
    state[poolStateKey] = {
      key: poolStateKey,
      failures: 0,
      cooldownUntil: 0,
      updatedAt: new Date(nowMs).toISOString(),
    };
    changed = true;
  }

  if (state[pKey]?.authError) {
    state[pKey] = {
      key: pKey,
      failures: 0,
      cooldownUntil: 0,
      updatedAt: new Date(nowMs).toISOString(),
    };
    changed = true;
  }

  if (changed) {
    saveQuotaState(state, filePath);
  }
}

export function orderTargetsByHealth(
  chain: RunnerTarget[],
  state: Record<string, QuotaEntry>,
  nowMs: number = Date.now(),
): {
  ready: RunnerTarget[];
  coolingDown: Array<{ target: RunnerTarget; cooldownUntil: number }>;
  blockedAuth: Array<{ target: RunnerTarget; reason: string; fixCommand?: string }>;
} {
  const ready: RunnerTarget[] = [];
  const coolingDown: Array<{ target: RunnerTarget; cooldownUntil: number }> = [];
  const blockedAuth: Array<{ target: RunnerTarget; reason: string; fixCommand?: string }> = [];

  for (const target of chain) {
    const pEntry = state[providerKey(target)];
    const tEntry = state[targetKey(target)];
    const poolId = poolIdForTarget(target);
    const poolEntry = state[poolKey(poolId)];

    const authBlocked = pEntry?.authError ? pEntry : tEntry?.authError ? tEntry : undefined;
    if (authBlocked) {
      blockedAuth.push({
        target,
        reason: authBlocked.lastError ?? "Authentication error",
        ...(authBlocked.authFixCommand ? { fixCommand: authBlocked.authFixCommand } : {}),
      });
      continue;
    }

    const effectiveCooldownUntil = Math.max(
      isCoolingDown(tEntry, nowMs) && tEntry ? tEntry.cooldownUntil : 0,
      isCoolingDown(poolEntry, nowMs) && poolEntry ? poolEntry.cooldownUntil : 0,
    );

    if (effectiveCooldownUntil > nowMs) {
      coolingDown.push({ target, cooldownUntil: effectiveCooldownUntil });
    } else {
      ready.push(target);
    }
  }

  coolingDown.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
  return { ready, coolingDown, blockedAuth };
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
    authError: false,
    updatedAt: new Date(nowMs).toISOString(),
  };
  saveQuotaState(state, filePath);
  return true;
}

export function clearAllCooldowns(filePath: string = quotaStatePath()): number {
  const state = loadQuotaState(filePath);
  const activeEntries = Object.values(state).filter(
    (entry) => entry.failures > 0 || entry.cooldownUntil > 0 || entry.authError === true,
  );
  const nonPoolCount = activeEntries.filter((entry) => !entry.key.startsWith("pool:")).length;
  const count = nonPoolCount > 0 ? nonPoolCount : activeEntries.length;
  saveQuotaState({}, filePath);
  return count;
}
