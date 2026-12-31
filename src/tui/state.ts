import { defaultAgentForRole } from "../config.ts";
import type { ProfilesConfig, RunnerTarget, VariantLevel } from "../types.ts";

export { defaultAgentForRole };

const STANDARD_VARIANTS: Array<VariantLevel | undefined> = [
  "low",
  "medium",
  "high",
  "max",
  undefined,
];

const CHECKER_VARIANTS: VariantLevel[] = ["high", "max"];

function cloneConfig(config: ProfilesConfig): ProfilesConfig {
  return structuredClone(config);
}

function sameTarget(a: RunnerTarget, b: RunnerTarget): boolean {
  return (
    a.runner === b.runner &&
    (a.model ?? "") === (b.model ?? "") &&
    (a.variant ?? "") === (b.variant ?? "") &&
    (a.agent ?? "") === (b.agent ?? "")
  );
}

export function moveChainItem(
  config: ProfilesConfig,
  role: string,
  index: number,
  delta: -1 | 1,
): ProfilesConfig {
  const next = cloneConfig(config);
  const roleCfg = next.roles[role];
  if (!roleCfg) return next;
  const targetIndex = index + delta;
  if (index < 0 || index >= roleCfg.chain.length) return next;
  if (targetIndex < 0 || targetIndex >= roleCfg.chain.length) return next;

  const current = roleCfg.chain[index]!;
  const swapped = roleCfg.chain[targetIndex]!;
  roleCfg.chain[index] = swapped;
  roleCfg.chain[targetIndex] = current;
  return next;
}

export function cycleTargetVariant(
  config: ProfilesConfig,
  role: string,
  index: number,
): ProfilesConfig {
  const next = cloneConfig(config);
  const roleCfg = next.roles[role];
  if (!roleCfg) return next;
  const target = roleCfg.chain[index];
  if (!target) return next;

  if (roleCfg.neverDowngrade) {
    const pos = CHECKER_VARIANTS.indexOf(target.variant === "max" ? "max" : "high");
    target.variant = CHECKER_VARIANTS[(pos + 1) % CHECKER_VARIANTS.length];
    return next;
  }

  const pos = STANDARD_VARIANTS.indexOf(target.variant);
  const nextVariant = STANDARD_VARIANTS[(pos + 1) % STANDARD_VARIANTS.length];
  if (nextVariant === undefined) {
    delete target.variant;
  } else {
    target.variant = nextVariant;
  }
  return next;
}

export function addTargetToRole(
  config: ProfilesConfig,
  role: string,
  target: RunnerTarget,
): ProfilesConfig {
  const next = cloneConfig(config);
  const roleCfg = next.roles[role];
  if (!roleCfg) return next;

  const normalized: RunnerTarget = {
    ...target,
    ...(target.runner === "opencode" && !target.agent
      ? { agent: defaultAgentForRole(role) }
      : {}),
  };

  if (roleCfg.neverDowngrade && (!normalized.variant || normalized.variant === "low" || normalized.variant === "medium")) {
    normalized.variant = "high";
  }

  if (roleCfg.chain.some((existing) => sameTarget(existing, normalized))) {
    return next;
  }

  roleCfg.chain.push(normalized);
  return next;
}

export function canRemoveTarget(config: ProfilesConfig, role: string): boolean {
  const roleCfg = config.roles[role];
  return Boolean(roleCfg && roleCfg.chain.length > 1);
}

export function removeTargetFromRole(
  config: ProfilesConfig,
  role: string,
  index: number,
): ProfilesConfig {
  const next = cloneConfig(config);
  const roleCfg = next.roles[role];
  if (!roleCfg || roleCfg.chain.length <= 1) return next;
  if (index < 0 || index >= roleCfg.chain.length) return next;
  roleCfg.chain.splice(index, 1);
  return next;
}

export function toggleRoleFlag(
  config: ProfilesConfig,
  role: string,
  flag: "readOnly" | "neverDowngrade" | "bypassSameModelSkip" | "fallbackOnRefusal",
): ProfilesConfig {
  const next = cloneConfig(config);
  const roleCfg = next.roles[role];
  if (!roleCfg) return next;
  roleCfg[flag] = !roleCfg[flag];
  return next;
}

export function filterModels(models: string[], query: string): string[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return models;
  return models.filter((model) => {
    const lower = model.toLowerCase();
    return tokens.every((tok) => lower.includes(tok));
  });
}
