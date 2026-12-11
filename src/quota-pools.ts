import type {
  HarnessQuotaBucket,
  PoolPolicyConfig,
  QuotaPolicyConfig,
  QuotaPoolId,
  RunnerKind,
  RunnerTarget,
} from "./types.ts";

const THIRD_PARTY_TEXT_RE = /third[- ]?party usage limit/i;
const THIRD_PARTY_GROUP_RE = /claude|third[- ]?party|gpt|partner|anthropic|openai/i;

export function poolIdForTarget(target: RunnerTarget, errorText?: string): QuotaPoolId {
  switch (target.runner) {
    case "antigravity": {
      if (errorText && THIRD_PARTY_TEXT_RE.test(errorText)) {
        return "antigravity:third-party";
      }
      const model = target.model?.trim() ?? "";
      if (!model || /^gemini/i.test(model)) {
        return "antigravity:gemini";
      }
      return "antigravity:third-party";
    }
    case "opencode": {
      const model = target.model?.trim() ?? "";
      if (!model || model.startsWith("opencode-go/")) {
        return "opencode:go";
      }
      if (model.startsWith("opencode/")) {
        return "opencode:zen";
      }
      if (model.includes("/")) {
        const sub = model.split("/")[0]!.trim().toLowerCase();
        if (sub) return `opencode:${sub}`;
      }
      return "opencode:go";
    }
    case "codex":
      return "codex";
    case "claude":
      return "claude";
    case "ollama":
      return "ollama";
  }
}

export function runnerForPoolId(poolId: QuotaPoolId): RunnerKind {
  if (poolId.startsWith("antigravity:")) return "antigravity";
  if (poolId.startsWith("opencode:")) return "opencode";
  if (poolId === "codex") return "codex";
  if (poolId === "claude") return "claude";
  return "ollama";
}

export function poolKey(poolId: QuotaPoolId): string {
  return `pool:${poolId}`;
}

export function poolPolicyFor(poolId: QuotaPoolId, policy: QuotaPolicyConfig): PoolPolicyConfig {
  const exact = policy.pools[poolId];
  if (exact) return exact;
  if (poolId.startsWith("opencode:")) {
    return policy.pools["opencode:default"] ?? { maxConcurrency: 4, reserveFloorPct: 10 };
  }
  return { maxConcurrency: 4, reserveFloorPct: 10 };
}

export function poolIdForBucket(runner: RunnerKind, bucket: HarnessQuotaBucket): QuotaPoolId {
  if (runner === "antigravity") {
    const label = `${bucket.group ?? ""} ${bucket.id ?? ""} ${bucket.label ?? ""}`;
    return THIRD_PARTY_GROUP_RE.test(label) ? "antigravity:third-party" : "antigravity:gemini";
  }
  if (runner === "opencode") {
    return "opencode:go";
  }
  if (runner === "codex") return "codex";
  if (runner === "claude") return "claude";
  return "ollama";
}

export interface EffectiveBucketResolution {
  window: "5h" | "weekly" | "monthly" | "custom" | "none";
  effectiveRemainingPct: number | null;
  weeklyRemainingPct: number | null;
  effectiveResetAt?: string;
  usedWeeklyGuard: boolean;
}

export function resolveEffectiveBucket(
  buckets: HarnessQuotaBucket[],
  reserveFloorPct: number,
  nowMs: number = Date.now(),
): EffectiveBucketResolution {
  // Drop stale buckets whose resetAt has already passed (e.g. old Codex session telemetry).
  const freshBuckets = buckets.filter((b) => {
    if (!b.resetAt) return true;
    const t = Date.parse(b.resetAt);
    return !Number.isFinite(t) || t > nowMs;
  });

  if (freshBuckets.length === 0) {
    return {
      window: "none",
      effectiveRemainingPct: null,
      weeklyRemainingPct: null,
      usedWeeklyGuard: false,
    };
  }

  const pickLowest = (win: HarnessQuotaBucket["window"]): HarnessQuotaBucket | undefined => {
    const matches = freshBuckets.filter((b) => b.window === win);
    if (matches.length === 0) return undefined;
    return matches.reduce((best, cur) => (cur.remainingPct < best.remainingPct ? cur : best));
  };

  const fiveH = pickLowest("5h");
  const weekly = pickLowest("weekly");
  const monthly = pickLowest("monthly");
  const custom = pickLowest("custom");

  const primary = fiveH ?? weekly ?? monthly ?? custom;
  if (!primary) {
    return {
      window: "none",
      effectiveRemainingPct: null,
      weeklyRemainingPct: null,
      usedWeeklyGuard: false,
    };
  }

  const weeklyRemainingPct = weekly ? weekly.remainingPct : null;

  if (
    primary.window === "5h" &&
    weekly &&
    (weekly.remainingPct <= reserveFloorPct + 5 ||
      (weekly.remainingPct < primary.remainingPct && weekly.remainingPct <= 15))
  ) {
    return {
      window: "weekly",
      effectiveRemainingPct: Math.min(primary.remainingPct, weekly.remainingPct),
      weeklyRemainingPct,
      ...(weekly.resetAt ? { effectiveResetAt: weekly.resetAt } : {}),
      usedWeeklyGuard: true,
    };
  }

  return {
    window: primary.window,
    effectiveRemainingPct: primary.remainingPct,
    weeklyRemainingPct,
    ...(primary.resetAt ? { effectiveResetAt: primary.resetAt } : {}),
    usedWeeklyGuard: false,
  };
}

export function formatPoolShortLabel(poolId: QuotaPoolId): string {
  switch (poolId) {
    case "antigravity:gemini":
      return "AG-Gem";
    case "antigravity:third-party":
      return "AG-3P";
    case "opencode:go":
      return "OC-Go";
    case "opencode:zen":
      return "OC-Zen";
    case "codex":
      return "Codex";
    case "claude":
      return "Claude";
    case "ollama":
      return "Ollama";
    default:
      return poolId.startsWith("opencode:") ? `OC-${poolId.slice("opencode:".length)}` : poolId;
  }
}

export const KNOWN_QUOTA_POOLS: QuotaPoolId[] = [
  "opencode:go",
  "antigravity:gemini",
  "antigravity:third-party",
  "codex",
  "claude",
  "ollama",
];
