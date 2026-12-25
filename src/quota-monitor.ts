import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { loadProfiles, resolveQuotaPolicyConfig } from "./config.ts";
import {
  quotaBudgetPath,
  quotaHistoryPath,
  quotaRefreshLockPath,
  quotaStatePath,
  slotsStatePath,
} from "./paths.ts";
import {
  getPoolCooldownUntil,
  isPoolAuthBlocked,
  loadQuotaState,
} from "./quota.ts";
import {
  KNOWN_QUOTA_POOLS,
  poolIdForBucket,
  poolPolicyFor,
  resolveEffectiveBucket,
  runnerForPoolId,
} from "./quota-pools.ts";
import { countActiveSlotsByPool } from "./slots.ts";
import type {
  HarnessQuotaBucket,
  HarnessQuotaSnapshot,
  PoolBudget,
  ProfilesConfig,
  QuotaBudgetSnapshot,
  QuotaEntry,
  QuotaHistorySample,
  QuotaPolicyConfig,
  QuotaPoolId,
} from "./types.ts";
import { collectHarnessQuotas } from "./usage.ts";

const HISTORY_RETENTION_MS = 24 * 3_600_000;
const HISTORY_COMPACT_LINES = 2_000;
const NORMAL_DEDUP_MS = 30_000;
const FORCED_DEDUP_MS = 10_000;
const REFRESH_LOCK_STALE_MS = 30_000;
const MIN_BURN_SPAN_MS = 3 * 60_000;
const PRIMARY_BURN_WINDOW_MS = 60 * 60_000;
const EXTENDED_BURN_WINDOW_MS = 180 * 60_000;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function loadQuotaHistory(
  filePath: string = quotaHistoryPath(),
  nowMs: number = Date.now(),
): QuotaHistorySample[] {
  if (!existsSync(filePath)) return [];
  const cutoff = nowMs - HISTORY_RETENTION_MS;
  try {
    const lines = readFileSync(filePath, "utf8").split("\n");
    const samples: QuotaHistorySample[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as QuotaHistorySample;
        if (
          parsed &&
          typeof parsed.ts === "number" &&
          parsed.ts >= cutoff &&
          typeof parsed.poolId === "string" &&
          typeof parsed.remainingPct === "number"
        ) {
          samples.push(parsed);
        }
      } catch {
        // Ignore corrupt JSONL line.
      }
    }
    return samples;
  } catch {
    return [];
  }
}

export function appendQuotaHistory(
  samples: QuotaHistorySample[],
  filePath: string = quotaHistoryPath(),
  nowMs: number = Date.now(),
): void {
  if (samples.length === 0) return;
  mkdirSync(dirname(filePath), { recursive: true });
  const serialized = `${samples.map((s) => JSON.stringify(s)).join("\n")}\n`;
  appendFileSync(filePath, serialized, "utf8");

  // Compact when file grows large to enforce 24h rolling retention.
  try {
    const content = readFileSync(filePath, "utf8");
    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length > HISTORY_COMPACT_LINES) {
      const retained = loadQuotaHistory(filePath, nowMs);
      const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
      writeFileSync(
        tmp,
        retained.length > 0 ? `${retained.map((s) => JSON.stringify(s)).join("\n")}\n` : "",
        "utf8",
      );
      renameSync(tmp, filePath);
    }
  } catch {
    // Best-effort compaction.
  }
}

/**
 * Compute burn rate (%/hour) for a (poolId, window) over the current contiguous quota window.
 * Discards samples prior to a reset boundary (remainingPct jump > 2% or resetAt shift > 5m).
 */
export function computeBurnRate(
  history: QuotaHistorySample[],
  poolId: QuotaPoolId,
  window: "5h" | "weekly" | "monthly" | "custom",
  nowMs: number = Date.now(),
): { burnRatePctPerHour: number | null; sampleCount: number } {
  const matching = history
    .filter((s) => s.poolId === poolId && s.window === window && s.ts <= nowMs)
    .sort((a, b) => a.ts - b.ts);

  if (matching.length < 2) {
    return { burnRatePctPerHour: null, sampleCount: matching.length };
  }

  // Walk backwards from latest sample to stay within the current contiguous quota window.
  const segment: QuotaHistorySample[] = [matching[matching.length - 1]!];
  for (let i = matching.length - 2; i >= 0; i--) {
    const prev = matching[i]!;
    const newer = segment[0]!;
    // Reset boundary: remainingPct jumped UP by > 2%
    if (newer.remainingPct - prev.remainingPct > 2) break;
    // Reset boundary: resetAt shifted by > 5 minutes
    if (newer.resetAt && prev.resetAt) {
      const tNew = Date.parse(newer.resetAt);
      const tPrev = Date.parse(prev.resetAt);
      if (Number.isFinite(tNew) && Number.isFinite(tPrev) && Math.abs(tNew - tPrev) > 5 * 60_000) {
        break;
      }
    }
    segment.unshift(prev);
  }

  const latest = segment[segment.length - 1]!;
  const pickWindow = (maxAgeMs: number): QuotaHistorySample[] =>
    segment.filter((s) => latest.ts - s.ts <= maxAgeMs);

  let windowed = pickWindow(PRIMARY_BURN_WINDOW_MS);
  if (windowed.length < 2 || latest.ts - windowed[0]!.ts < MIN_BURN_SPAN_MS) {
    windowed = pickWindow(EXTENDED_BURN_WINDOW_MS);
  }

  if (windowed.length < 2) {
    return { burnRatePctPerHour: null, sampleCount: windowed.length };
  }

  const oldest = windowed[0]!;
  const spanMs = latest.ts - oldest.ts;
  if (spanMs < MIN_BURN_SPAN_MS) {
    return { burnRatePctPerHour: null, sampleCount: windowed.length };
  }

  const deltaUsed = Math.max(0, oldest.remainingPct - latest.remainingPct);
  const deltaHours = spanMs / 3_600_000;
  return {
    burnRatePctPerHour: round2(deltaUsed / deltaHours),
    sampleCount: windowed.length,
  };
}

export function computePoolBudget(opts: {
  poolId: QuotaPoolId;
  buckets: HarnessQuotaBucket[];
  history: QuotaHistorySample[];
  quotaState: Record<string, QuotaEntry>;
  activeSlots: number;
  policy: QuotaPolicyConfig;
  nowMs?: number;
  conservativeUnknown?: boolean;
}): PoolBudget {
  const nowMs = opts.nowMs ?? Date.now();
  const updatedAt = new Date(nowMs).toISOString();
  const runner = runnerForPoolId(opts.poolId);
  const poolCfg = poolPolicyFor(opts.poolId, opts.policy);
  const maxConcurrency = poolCfg.maxConcurrency;
  const reserveFloorPct = poolCfg.reserveFloorPct;
  const activeSlots = Math.max(0, opts.activeSlots);

  const resolved = resolveEffectiveBucket(opts.buckets, reserveFloorPct, nowMs);
  const remainingPct = resolved.effectiveRemainingPct;
  const resetAt = resolved.effectiveResetAt;

  // Compute burn rate on the resolved window if available
  const burn =
    resolved.window !== "none"
      ? computeBurnRate(opts.history, opts.poolId, resolved.window, nowMs)
      : { burnRatePctPerHour: null, sampleCount: 0 };

  let safeBurnRatePctPerHour: number | null = null;
  let burnPressure: number | null = null;
  let timeToExhaustionHours: number | null = null;
  let hoursUntilReset: number | null = null;

  if (remainingPct !== null) {
    const defaultHorizonHours =
      resolved.window === "5h" ? 5 : resolved.window === "weekly" ? 168 : 720;
    if (resetAt) {
      const parsedReset = Date.parse(resetAt);
      if (Number.isFinite(parsedReset) && parsedReset > nowMs) {
        hoursUntilReset = Math.max(0.1, (parsedReset - nowMs) / 3_600_000);
      }
    }
    if (hoursUntilReset === null) {
      hoursUntilReset = defaultHorizonHours;
    }

    const usableRemaining = Math.max(0, remainingPct - reserveFloorPct);
    safeBurnRatePctPerHour = round2(usableRemaining / hoursUntilReset);

    if (burn.burnRatePctPerHour !== null) {
      if (safeBurnRatePctPerHour > 0) {
        burnPressure = round2(burn.burnRatePctPerHour / safeBurnRatePctPerHour);
      } else {
        burnPressure = burn.burnRatePctPerHour > 0 ? 99 : 0;
      }
      if (burn.burnRatePctPerHour > 0.1) {
        timeToExhaustionHours = round2(usableRemaining / burn.burnRatePctPerHour);
      }
    }
  }

  // 1. Hard auth block
  const authBlocked = isPoolAuthBlocked(opts.poolId, opts.quotaState);
  if (authBlocked) {
    return {
      poolId: opts.poolId,
      runner,
      window: resolved.window,
      remainingPct,
      weeklyRemainingPct: resolved.weeklyRemainingPct,
      ...(resetAt ? { resetAt } : {}),
      burnRatePctPerHour: burn.burnRatePctPerHour,
      safeBurnRatePctPerHour,
      burnPressure,
      timeToExhaustionHours,
      maxConcurrency,
      allowedConcurrency: 0,
      activeSlots,
      availableSlots: 0,
      state: "auth_error",
      reason: authBlocked.lastError ?? "Authentication required",
      updatedAt,
    };
  }

  // 2. Active pool cooldown
  const cooldownUntil = getPoolCooldownUntil(opts.poolId, opts.quotaState, nowMs);
  if (cooldownUntil > nowMs) {
    const mins = Math.max(1, Math.ceil((cooldownUntil - nowMs) / 60_000));
    return {
      poolId: opts.poolId,
      runner,
      window: resolved.window,
      remainingPct,
      weeklyRemainingPct: resolved.weeklyRemainingPct,
      ...(resetAt ? { resetAt } : {}),
      burnRatePctPerHour: burn.burnRatePctPerHour,
      safeBurnRatePctPerHour,
      burnPressure,
      timeToExhaustionHours,
      maxConcurrency,
      allowedConcurrency: 0,
      activeSlots,
      availableSlots: 0,
      state: "cooldown",
      cooldownUntil,
      reason: `pool cooldown (${mins}m remaining)`,
      updatedAt,
    };
  }

  // 3. No quota API data available
  if (remainingPct === null) {
    const allowed = opts.conservativeUnknown ? Math.min(maxConcurrency, 2) : maxConcurrency;
    return {
      poolId: opts.poolId,
      runner,
      window: "none",
      remainingPct: null,
      weeklyRemainingPct: null,
      burnRatePctPerHour: null,
      safeBurnRatePctPerHour: null,
      burnPressure: null,
      timeToExhaustionHours: null,
      maxConcurrency,
      allowedConcurrency: allowed,
      activeSlots,
      availableSlots: Math.max(0, allowed - activeSlots),
      state: "unknown",
      ...(opts.conservativeUnknown ? { reason: "stale quota cache (conservative cap)" } : {}),
      updatedAt,
    };
  }

  // 4. Exhausted / at reserve floor
  if (remainingPct <= reserveFloorPct) {
    return {
      poolId: opts.poolId,
      runner,
      window: resolved.window,
      remainingPct,
      weeklyRemainingPct: resolved.weeklyRemainingPct,
      ...(resetAt ? { resetAt } : {}),
      burnRatePctPerHour: burn.burnRatePctPerHour,
      safeBurnRatePctPerHour,
      burnPressure,
      timeToExhaustionHours,
      maxConcurrency,
      allowedConcurrency: 0,
      activeSlots,
      availableSlots: 0,
      state: "exhausted",
      reason: `remaining ${remainingPct}% <= ${reserveFloorPct}% reserve floor`,
      updatedAt,
    };
  }

  // 5. Dynamic scaling by remaining quota + burn-rate damping
  const usableFraction = Math.max(
    0,
    Math.min(1, (remainingPct - reserveFloorPct) / Math.max(1, 100 - reserveFloorPct)),
  );
  const remainingCap = Math.max(1, Math.round(maxConcurrency * usableFraction));

  let burnFactor = 1.0;
  if (burnPressure !== null) {
    if (burnPressure > 2.5) burnFactor = 0.25;
    else if (burnPressure > 1.5) burnFactor = 0.5;
    else if (burnPressure > 1.0) burnFactor = 0.75;
  }

  // Pre-emptive burn protection to preserve reserve for main chat
  const criticalBurn =
    (burnPressure !== null && burnPressure > 3.0 && remainingPct < reserveFloorPct + 15) ||
    (timeToExhaustionHours !== null &&
      timeToExhaustionHours < 0.35 &&
      hoursUntilReset !== null &&
      hoursUntilReset > 1.0);

  let allowedConcurrency: number;
  let state: PoolBudget["state"];
  let reason: string | undefined;

  if (criticalBurn) {
    allowedConcurrency = 0;
    state = "throttled";
    reason = `high burn rate (${burn.burnRatePctPerHour}%/h) protecting reserve`;
  } else {
    allowedConcurrency = Math.min(
      maxConcurrency,
      Math.max(1, Math.floor(remainingCap * burnFactor)),
    );
    state = allowedConcurrency < maxConcurrency ? "throttled" : "healthy";
    if (resolved.usedWeeklyGuard) {
      reason = `weekly quota guard (${resolved.weeklyRemainingPct}% weekly)`;
    } else if (burnPressure !== null && burnPressure > 1.0 && allowedConcurrency < maxConcurrency) {
      reason = `burn-rate throttled (${burn.burnRatePctPerHour}%/h, ${burnPressure}x pace)`;
    } else if (allowedConcurrency < maxConcurrency) {
      reason = `scaled by remaining ${remainingPct}% ${resolved.window}`;
    }
  }

  return {
    poolId: opts.poolId,
    runner,
    window: resolved.window,
    remainingPct,
    weeklyRemainingPct: resolved.weeklyRemainingPct,
    ...(resetAt ? { resetAt } : {}),
    burnRatePctPerHour: burn.burnRatePctPerHour,
    safeBurnRatePctPerHour,
    burnPressure,
    timeToExhaustionHours,
    maxConcurrency,
    allowedConcurrency,
    activeSlots,
    availableSlots: Math.max(0, allowedConcurrency - activeSlots),
    state,
    ...(reason ? { reason } : {}),
    updatedAt,
  };
}

function groupBucketsByPool(snapshots: HarnessQuotaSnapshot[]): Map<QuotaPoolId, HarnessQuotaBucket[]> {
  const map = new Map<QuotaPoolId, HarnessQuotaBucket[]>();
  const add = (poolId: QuotaPoolId, bucket: HarnessQuotaBucket) => {
    const list = map.get(poolId) ?? [];
    list.push(bucket);
    map.set(poolId, list);
  };

  for (const snap of snapshots) {
    if (snap.status !== "ok" || snap.buckets.length === 0) continue;
    for (const bucket of snap.buckets) {
      const poolId = poolIdForBucket(snap.runner, bucket);
      add(poolId, bucket);
    }
  }

  // If Antigravity returned only a single ungrouped group mapped to gemini and no third-party buckets,
  // mirror as fallback so antigravity:third-party still sees quota visibility.
  if (map.has("antigravity:gemini") && !map.has("antigravity:third-party")) {
    const gemBuckets = map.get("antigravity:gemini")!;
    const allUngrouped = gemBuckets.every((b) => !/gemini/i.test(`${b.group} ${b.id}`));
    if (allUngrouped) {
      map.set("antigravity:third-party", gemBuckets);
    }
  }

  return map;
}

function writeBudgetAtomic(filePath: string, snapshot: QuotaBudgetSnapshot): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  renameSync(tmp, filePath);
}

function readBudgetRaw(filePath: string): QuotaBudgetSnapshot | null {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as QuotaBudgetSnapshot;
    if (!parsed || typeof parsed !== "object" || !parsed.pools) return null;
    return parsed;
  } catch {
    return null;
  }
}

function tryAcquireRefreshLock(lockPath: string): { fd: number; token: string } | null {
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = `${process.pid}:${randomBytes(6).toString("hex")}`;
  try {
    const fd = openSync(lockPath, "wx");
    writeFileSync(fd, `${token}\n`, "utf8");
    return { fd, token };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EEXIST") return null;
    try {
      const st = statSync(lockPath);
      if (Date.now() - st.mtimeMs > REFRESH_LOCK_STALE_MS) {
        unlinkSync(lockPath);
        const fd = openSync(lockPath, "wx");
        writeFileSync(fd, `${token}\n`, "utf8");
        return { fd, token };
      }
    } catch {
      return null;
    }
    return null;
  }
}

function releaseRefreshLock(
  lockPath: string,
  lock: { fd: number; token: string } | null,
): void {
  if (lock === null) return;
  try {
    closeSync(lock.fd);
  } catch {
    // Ignore.
  }
  try {
    const current = readFileSync(lockPath, "utf8").trim();
    if (current === lock.token) {
      unlinkSync(lockPath);
    }
  } catch {
    // Ignore.
  }
}

/**
 * Fast synchronous read (<2ms) used by PreInvocation hooks and runners.
 * Overlays live slots.json counts and live quota.json cooldowns/auth errors onto cached percentages.
 */
export function readQuotaBudget(opts?: {
  budgetPath?: string;
  slotsPath?: string;
  quotaPath?: string;
  config?: ProfilesConfig;
  nowMs?: number;
}): QuotaBudgetSnapshot | null {
  const bPath = opts?.budgetPath ?? quotaBudgetPath();
  const raw = readBudgetRaw(bPath);
  if (!raw) return null;
  if (opts?.config && raw.policyKey !== JSON.stringify(resolveQuotaPolicyConfig(opts.config))) {
    return null;
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const policy = resolveQuotaPolicyConfig(opts?.config);
  const slotCounts = countActiveSlotsByPool({ slotsPath: opts?.slotsPath ?? slotsStatePath(), nowMs });
  const quotaState = loadQuotaState(opts?.quotaPath ?? quotaStatePath());
  const pools: Record<string, PoolBudget> = {};

  for (const [id, pool] of Object.entries(raw.pools)) {
    const poolId = id as QuotaPoolId;
    const activeSlots = slotCounts[poolId] ?? 0;
    const authBlocked = isPoolAuthBlocked(poolId, quotaState);
    const cooldownUntil = getPoolCooldownUntil(poolId, quotaState, nowMs);

    if (authBlocked) {
      pools[id] = {
        ...pool,
        activeSlots,
        allowedConcurrency: 0,
        availableSlots: 0,
        state: "auth_error",
        reason: authBlocked.lastError ?? "Authentication required",
      };
    } else if (cooldownUntil > nowMs) {
      const mins = Math.max(1, Math.ceil((cooldownUntil - nowMs) / 60_000));
      pools[id] = {
        ...pool,
        activeSlots,
        allowedConcurrency: 0,
        availableSlots: 0,
        state: "cooldown",
        cooldownUntil,
        reason: `pool cooldown (${mins}m remaining)`,
      };
    } else if (pool.state === "cooldown" || pool.state === "auth_error") {
      // Re-evaluate against reserve floor & cached remainingPct when a cooldown clears (never blindly restore maxConcurrency).
      const poolCfg = poolPolicyFor(poolId, policy);
      if (pool.remainingPct !== null && pool.remainingPct <= poolCfg.reserveFloorPct) {
        pools[id] = {
          ...pool,
          activeSlots,
          allowedConcurrency: 0,
          availableSlots: 0,
          state: "exhausted",
          cooldownUntil: undefined,
          reason: `remaining ${pool.remainingPct}% <= ${poolCfg.reserveFloorPct}% reserve floor`,
        };
      } else {
        const usableFraction =
          pool.remainingPct !== null
            ? Math.max(
                0,
                Math.min(
                  1,
                  (pool.remainingPct - poolCfg.reserveFloorPct) /
                    Math.max(1, 100 - poolCfg.reserveFloorPct),
                ),
              )
            : 1;
        const allowed = Math.max(1, Math.round(pool.maxConcurrency * usableFraction));
        pools[id] = {
          ...pool,
          activeSlots,
          allowedConcurrency: allowed,
          availableSlots: Math.max(0, allowed - activeSlots),
          state: pool.remainingPct === null ? "unknown" : allowed < pool.maxConcurrency ? "throttled" : "healthy",
          cooldownUntil: undefined,
        };
      }
    } else {
      pools[id] = {
        ...pool,
        activeSlots,
        availableSlots: Math.max(0, pool.allowedConcurrency - activeSlots),
      };
    }
  }

  return {
    ...raw,
    pools,
  };
}

export async function refreshQuotaBudget(opts?: {
  force?: boolean;
  config?: ProfilesConfig;
  budgetPath?: string;
  historyPath?: string;
  lockPath?: string;
  quotaPath?: string;
  slotsPath?: string;
  collectFn?: () => Promise<HarnessQuotaSnapshot[]>;
  nowMs?: number;
}): Promise<QuotaBudgetSnapshot> {
  const nowMs = opts?.nowMs ?? Date.now();
  const bPath = opts?.budgetPath ?? quotaBudgetPath();
  const hPath = opts?.historyPath ?? quotaHistoryPath();
  const lPath = opts?.lockPath ?? quotaRefreshLockPath();
  const qPath = opts?.quotaPath ?? quotaStatePath();
  const sPath = opts?.slotsPath ?? slotsStatePath();

  let config = opts?.config;
  if (!config) {
    try {
      config = loadProfiles().config;
    } catch {
      // Use default limits when starting without a profile.
    }
  }
  const policy = resolveQuotaPolicyConfig(config);
  const existing = readQuotaBudget({
    config,
    budgetPath: bPath,
    slotsPath: sPath,
    quotaPath: qPath,
    nowMs,
  });

  // Cross-process freshness dedup
  if (existing) {
    const ageMs = nowMs - Date.parse(existing.updatedAt);
    if (!opts?.force && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < NORMAL_DEDUP_MS) {
      return existing;
    }
    if (opts?.force && existing.lastForcedRefreshAt) {
      const forcedAgeMs = nowMs - Date.parse(existing.lastForcedRefreshAt);
      if (Number.isFinite(forcedAgeMs) && forcedAgeMs >= 0 && forcedAgeMs < FORCED_DEDUP_MS) {
        return existing;
      }
    }
  }

  const lockFd = tryAcquireRefreshLock(lPath);
  if (lockFd === null && existing) {
    // Another process is refreshing right now; return latest cached snapshot with live slots.
    return existing;
  }

  try {
    const collectFn = opts?.collectFn ?? collectHarnessQuotas;
    const snapshots = await collectFn();
    const bucketMap = groupBucketsByPool(snapshots);
    const slotCounts = countActiveSlotsByPool({ slotsPath: sPath, nowMs });
    const quotaState = loadQuotaState(qPath);

    // Append new history samples for all observed buckets
    const newSamples: QuotaHistorySample[] = [];
    for (const [poolId, buckets] of bucketMap.entries()) {
      for (const b of buckets) {
        newSamples.push({
          ts: nowMs,
          poolId,
          window: b.window,
          remainingPct: b.remainingPct,
          ...(b.resetAt ? { resetAt: b.resetAt } : {}),
          activeSlots: slotCounts[poolId] ?? 0,
        });
      }
    }
    appendQuotaHistory(newSamples, hPath, nowMs);
    const history = loadQuotaHistory(hPath, nowMs);

    const allPoolIds = new Set<QuotaPoolId>([...KNOWN_QUOTA_POOLS, ...bucketMap.keys()]);
    for (const key of Object.keys(policy.pools)) {
      if (key !== "opencode:default") {
        allPoolIds.add(key as QuotaPoolId);
      }
    }

    const pools: Record<string, PoolBudget> = {};
    for (const poolId of allPoolIds) {
      pools[poolId] = computePoolBudget({
        poolId,
        buckets: bucketMap.get(poolId) ?? [],
        history,
        quotaState,
        activeSlots: slotCounts[poolId] ?? 0,
        policy,
        nowMs,
      });
    }

    const snapshot: QuotaBudgetSnapshot = {
      policyKey: JSON.stringify(policy),
      updatedAt: new Date(nowMs).toISOString(),
      ...(opts?.force
        ? { lastForcedRefreshAt: new Date(nowMs).toISOString() }
        : existing?.lastForcedRefreshAt
          ? { lastForcedRefreshAt: existing.lastForcedRefreshAt }
          : {}),
      pools,
    };

    writeBudgetAtomic(bPath, snapshot);
    return snapshot;
  } finally {
    releaseRefreshLock(lPath, lockFd);
  }
}

export async function ensureFreshQuotaBudget(opts?: {
  config?: ProfilesConfig;
  budgetPath?: string;
  historyPath?: string;
  lockPath?: string;
  quotaPath?: string;
  slotsPath?: string;
  collectFn?: () => Promise<HarnessQuotaSnapshot[]>;
  inlineTimeoutMs?: number;
  nowMs?: number;
}): Promise<QuotaBudgetSnapshot> {
  const nowMs = opts?.nowMs ?? Date.now();
  const policy = resolveQuotaPolicyConfig(opts?.config);
  const maxStaleMs = policy.pollIntervalMs * 3;
  const cached = readQuotaBudget({
    budgetPath: opts?.budgetPath,
    slotsPath: opts?.slotsPath,
    quotaPath: opts?.quotaPath,
    config: opts?.config,
    nowMs,
  });

  if (cached) {
    const ageMs = nowMs - Date.parse(cached.updatedAt);
    const hasExpiredReset = Object.values(cached.pools).some((pool) => {
      if (!pool.resetAt) return false;
      const resetMs = Date.parse(pool.resetAt);
      return Number.isFinite(resetMs) && resetMs <= nowMs;
    });
    if (
      Number.isFinite(ageMs) &&
      ageMs >= 0 &&
      ageMs <= maxStaleMs &&
      !(hasExpiredReset && ageMs >= NORMAL_DEDUP_MS)
    ) {
      return cached;
    }
  }

  const inlineTimeoutMs = opts?.inlineTimeoutMs ?? 4_000;
  try {
    const refreshed = await Promise.race([
      refreshQuotaBudget({
        config: opts?.config,
        budgetPath: opts?.budgetPath,
        historyPath: opts?.historyPath,
        lockPath: opts?.lockPath,
        quotaPath: opts?.quotaPath,
        slotsPath: opts?.slotsPath,
        collectFn: opts?.collectFn,
        nowMs,
      }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), inlineTimeoutMs)),
    ]);
    if (refreshed) {
      const refreshedAgeMs = nowMs - Date.parse(refreshed.updatedAt);
      if (Number.isFinite(refreshedAgeMs) && refreshedAgeMs <= maxStaleMs) {
        return refreshed;
      }
    }
  } catch {
    // Fall through to conservative fallback.
  }

  // Fallback: build conservative budgets without trusting hours-old percentages
  const slotCounts = countActiveSlotsByPool({
    slotsPath: opts?.slotsPath ?? slotsStatePath(),
    nowMs,
  });
  const quotaState = loadQuotaState(opts?.quotaPath ?? quotaStatePath());
  const pools: Record<string, PoolBudget> = {};
  for (const poolId of KNOWN_QUOTA_POOLS) {
    pools[poolId] = computePoolBudget({
      poolId,
      buckets: [],
      history: [],
      quotaState,
      activeSlots: slotCounts[poolId] ?? 0,
      policy,
      nowMs,
      conservativeUnknown: true,
    });
  }
  return {
    updatedAt: new Date(nowMs).toISOString(),
    pools,
  };
}

export function getPoolBudgetFromSnapshot(
  snapshot: QuotaBudgetSnapshot | null,
  poolId: QuotaPoolId,
  policy: QuotaPolicyConfig,
  quotaState: Record<string, QuotaEntry>,
  activeSlots: number,
  nowMs: number = Date.now(),
): PoolBudget {
  const existing = snapshot?.pools[poolId];
  if (existing) {
    return {
      ...existing,
      activeSlots,
      availableSlots: Math.max(0, existing.allowedConcurrency - activeSlots),
    };
  }
  return computePoolBudget({
    poolId,
    buckets: [],
    history: [],
    quotaState,
    activeSlots,
    policy,
    nowMs,
  });
}

export function startQuotaMonitorPoller(opts?: {
  config?: ProfilesConfig;
  pollIntervalMs?: number;
}): { stop: () => void } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const resolveIntervalMs = (): number => {
    if (opts?.pollIntervalMs !== undefined) return opts.pollIntervalMs;
    if (opts?.config) return resolveQuotaPolicyConfig(opts.config).pollIntervalMs;
    try {
      return resolveQuotaPolicyConfig(loadProfiles().config).pollIntervalMs;
    } catch {
      return resolveQuotaPolicyConfig().pollIntervalMs;
    }
  };

  const scheduleNext = () => {
    if (stopped) return;
    const delayMs = Math.max(1_000, resolveIntervalMs());
    timer = setTimeout(() => {
      if (stopped) return;
      void refreshQuotaBudget({ config: opts?.config })
        .catch(() => {})
        .finally(() => {
          scheduleNext();
        });
    }, delayMs);
    // Do not prevent short-lived CLI processes from exiting
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref: () => void }).unref();
    }
  };

  // Non-blocking initial refresh, then dynamically reschedule using live pollIntervalMs
  void refreshQuotaBudget({ config: opts?.config })
    .catch(() => {})
    .finally(() => {
      scheduleNext();
    });

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
