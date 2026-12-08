import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { exampleProfilesPath, profilesPath } from "./paths.ts";
import type { ProfilesConfig, RoleConfig, RunnerKind, RunnerTarget, VariantLevel } from "./types.ts";

export const RunnerKindSchema = z.enum(["opencode", "claude", "codex"]);
export const VariantLevelSchema = z.enum(["low", "medium", "high", "max"]);

export const RunnerTargetSchema = z.object({
  runner: RunnerKindSchema,
  model: z.string().min(1).optional(),
  variant: VariantLevelSchema.optional(),
  agent: z.string().min(1).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export const RoleConfigSchema = z.object({
  description: z.string().min(1),
  readOnly: z.boolean().optional(),
  neverDowngrade: z.boolean().optional(),
  maxConcurrency: z.number().int().positive().optional(),
  chain: z.array(RunnerTargetSchema).min(1),
});

export const ProfilesConfigSchema = z.object({
  version: z.literal(1),
  defaultTimeoutMs: z.number().int().positive(),
  roles: z.record(z.string().min(1), RoleConfigSchema),
});

export interface LoadedProfiles {
  config: ProfilesConfig;
  source: string;
}

export function loadProfiles(customPath?: string): LoadedProfiles {
  const candidates = [customPath, profilesPath(), exampleProfilesPath()].filter(
    (item): item is string => Boolean(item),
  );

  const source = candidates.find((candidate) => existsSync(candidate));
  if (!source) {
    throw new Error(`No profiles configuration found. Checked: ${candidates.join(", ")}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(source, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse profiles JSON at ${source}: ${message}`);
  }

  const parsed = ProfilesConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid profiles configuration at ${source}: ${issues}`);
  }

  return { config: parsed.data, source };
}

export function saveProfiles(config: ProfilesConfig, targetPath?: string): string {
  const parsed = ProfilesConfigSchema.safeParse(config);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid profiles configuration: ${issues}`);
  }
  const dest = targetPath ?? profilesPath();
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, `${JSON.stringify(parsed.data, null, 2)}\n`, "utf8");
  return dest;
}

export interface RoleOverride {
  runner?: RunnerKind;
  model?: string;
  variant?: VariantLevel;
  agent?: string;
  timeoutMs?: number;
}

const VARIANT_ORDER: Record<VariantLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  max: 3,
};

const WEAK_MODEL_PATTERN = /(?:^|\/|-)((?:haiku|flash-free|mini|nano|40b-free)\b|-free$)/i;

export function defaultAgentForRole(role: string): string {
  if (role === "research") return "research";
  if (role === "checker") return "checker";
  return "coder";
}

function targetIdentity(target: RunnerTarget): string {
  return [target.runner, target.model ?? "", target.variant ?? "", target.agent ?? ""].join("|");
}

function deduplicateTargets(targets: RunnerTarget[]): RunnerTarget[] {
  const seen = new Set<string>();
  const unique: RunnerTarget[] = [];
  for (const target of targets) {
    const key = targetIdentity(target);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(target);
    }
  }
  return unique;
}

export function resolveRoleChain(
  config: ProfilesConfig,
  role: string,
  override?: RoleOverride,
): { roleConfig: RoleConfig; chain: RunnerTarget[] } {
  const roleConfig = config.roles[role];
  if (!roleConfig) {
    const available = Object.keys(config.roles).join(", ");
    throw new Error(`Unknown role "${role}". Available roles: ${available}`);
  }

  if (!override || (!override.runner && !override.model && !override.variant && !override.agent && !override.timeoutMs)) {
    return {
      roleConfig,
      chain: roleConfig.chain.map((target) => ({ ...target })),
    };
  }

  const baseTarget = roleConfig.chain[0]!;
  const defaultAgent = defaultAgentForRole(role);
  const runner: RunnerKind = override.runner ?? (override.model ? "opencode" : baseTarget.runner);

  let agent = override.agent ?? (runner === "opencode" ? baseTarget.agent ?? defaultAgent : undefined);
  let variant = override.variant ?? baseTarget.variant;
  let model = override.model ?? (override.runner && override.runner !== baseTarget.runner ? undefined : baseTarget.model);

  if (roleConfig.neverDowngrade) {
    if (runner === "opencode" && (!agent || agent === "research")) {
      agent = "checker";
    }
    const baseVariantRank = baseTarget.variant ? VARIANT_ORDER[baseTarget.variant] : VARIANT_ORDER.high;
    if (variant && VARIANT_ORDER[variant] < baseVariantRank) {
      variant = baseTarget.variant ?? "high";
    }
    if (override.model && WEAK_MODEL_PATTERN.test(override.model)) {
      throw new Error(
        `Role "${role}" has neverDowngrade=true and refuses weaker model override "${override.model}".`,
      );
    }
  }

  const primaryTarget: RunnerTarget = {
    runner,
    ...(model ? { model } : {}),
    ...(variant ? { variant } : {}),
    ...(runner === "opencode" && agent ? { agent } : {}),
    ...(override.timeoutMs ? { timeoutMs: override.timeoutMs } : {}),
  };

  // Pin to single target only if caller explicitly pinned a non-default runner without wanting role fallbacks?
  // Prepending primaryTarget ahead of the role's configured chain preserves automatic rate-limit fallback.
  const chain = deduplicateTargets([primaryTarget, ...roleConfig.chain.map((target) => ({ ...target }))]);

  return { roleConfig, chain };
}
