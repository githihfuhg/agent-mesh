import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { quotaStatePath } from "./paths.ts";
import type { QuotaEntry, RunnerKind, RunnerTarget } from "./types.ts";

const COOLDOWN_MINUTES = [5, 15, 30, 60] as const;

const RATE_LIMIT_RE =
  /\b429\b|rate[_ -]?limit|too many requests|quota[_ -]?exceeded|resource_exhausted|overloaded/i;

const AUTH_ERROR_RE =
  /\b401\b|\b403\b|unauthorized|invalid[_ -]?api[_ -]?key|not logged in|login required|please log in|authentication[_ -]?error|token expired|expired token|auth(?:entication)? failed|missing credentials/i;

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
    ...(prev?.authError ? { authError: prev.authError } : {}),
    ...(prev?.authFixCommand ? { authFixCommand: prev.authFixCommand } : {}),
    lastError: errorText.slice(0, 500),
    updatedAt: new Date(nowMs).toISOString(),
  };
  state[key] = entry;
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

    const authBlocked = pEntry?.authError ? pEntry : tEntry?.authError ? tEntry : undefined;
    if (authBlocked) {
      blockedAuth.push({
        target,
        reason: authBlocked.lastError ?? "Authentication error",
        ...(authBlocked.authFixCommand ? { fixCommand: authBlocked.authFixCommand } : {}),
      });
      continue;
    }

    if (isCoolingDown(tEntry, nowMs) && tEntry) {
      coolingDown.push({ target, cooldownUntil: tEntry.cooldownUntil });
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
  const count = Object.values(state).filter(
    (entry) => entry.failures > 0 || entry.cooldownUntil > 0 || entry.authError === true,
  ).length;
  saveQuotaState({}, filePath);
  return count;
}
