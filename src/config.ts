import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { exampleProfilesPath, profilesPath } from "./paths.ts";
import type {
  InheritanceConfig,
  PoolPolicyConfig,
  ProfilesConfig,
  QuotaPolicyConfig,
  RoleConfig,
  RouterConfig,
  RunnerKind,
  RunnerTarget,
  SpecializedRouteConfig,
  VariantLevel,
  WorktreePolicyConfig,
} from "./types.ts";

export const RunnerKindSchema = z.enum(["opencode", "codex", "antigravity", "claude", "ollama"]);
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
  systemPreamble: z.string().trim().min(1).optional(),
  bypassSameModelSkip: z.boolean().optional(),
  fallbackOnRefusal: z.boolean().optional(),
  chain: z.array(RunnerTargetSchema).min(1),
});

export const ScoreTierConfigSchema = z.object({
  label: z.string().min(1),
  description: z.string().min(1),
  target: RunnerTargetSchema,
  fallback: z.array(RunnerTargetSchema).optional(),
});

const ScoreNumberSchema = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(4),
  z.literal(5),
]);

export const SpecializedRouteConfigSchema = z.object({
  enabled: z.boolean(),
  label: z.string().min(1),
  description: z.string().min(1),
  target: RunnerTargetSchema,
  fallback: z.array(RunnerTargetSchema).optional(),
});

export const InheritanceConfigSchema = z.object({
  enabled: z.boolean(),
  includeSkillsIndex: z.boolean(),
  inlineMatchedSkills: z.boolean(),
  includeProjectRules: z.boolean(),
  bridgeMcpToRunners: z.boolean(),
  excludeMcpServers: z.array(z.string().min(1)),
  extraSkillDirs: z.array(z.string().min(1)),
});

export const WorktreePolicyConfigSchema = z.object({
  alwaysCleanupDirectory: z.boolean(),
  deleteEmptyBranch: z.boolean(),
  autoPruneStaleHours: z.number().min(0),
});

export const PoolPolicyConfigSchema = z.object({
  maxConcurrency: z.number().int().min(1).max(64),
  reserveFloorPct: z.number().min(0).max(95),
});

export const QuotaPolicyConfigSchema = z.object({
  pollIntervalMs: z.number().int().min(5_000).max(600_000).optional(),
  queueTimeoutMs: z.number().int().min(1_000).max(1_800_000).optional(),
  startupTimeoutMs: z.number().int().min(5_000).max(600_000).optional(),
  inactivityTimeoutMs: z.number().int().min(10_000).max(900_000).optional(),
  maxTimeoutMs: z.number().int().positive().optional(),
  pools: z.record(z.string().min(1), PoolPolicyConfigSchema).optional(),
});

export const RouterConfigSchema = z.object({
  enabled: z.boolean(),
  judge: RunnerTargetSchema,
  judgeFallback: z.array(RunnerTargetSchema).optional(),
  minDowngradeConfidence: z.number().min(0).max(1),
  minCodingScore: ScoreNumberSchema,
  minCheckerScore: ScoreNumberSchema,
  riskEscalationThreshold: z.number().min(0).max(1),
  scoreMap: z.object({
    "1": ScoreTierConfigSchema,
    "2": ScoreTierConfigSchema,
    "3": ScoreTierConfigSchema,
    "4": ScoreTierConfigSchema,
    "5": ScoreTierConfigSchema,
  }),
  uiRoute: SpecializedRouteConfigSchema.optional(),
});

export const ProfilesConfigSchema = z.object({
  version: z.literal(1),
  activePreset: z.string().min(1).optional(),
  defaultTimeoutMs: z.number().int().positive(),
  roles: z.record(z.string().min(1), RoleConfigSchema),
  router: RouterConfigSchema.optional(),
  inheritance: InheritanceConfigSchema.optional(),
  worktree: WorktreePolicyConfigSchema.optional(),
  quotaPolicy: QuotaPolicyConfigSchema.optional(),
});

export function defaultUiRouteConfig(): SpecializedRouteConfig {
  return {
    enabled: true,
    label: "UI / Design",
    description:
      "Visual design, frontend layout, CSS/Tailwind styling, typography, animations, design systems, and UI components.",
    target: {
      runner: "opencode",
      agent: "coder",
      model: "opencode-go/qwen3.8-max",
      variant: "high",
    },
    fallback: [
      {
        runner: "codex",
        model: "gpt-6.1-sol",
        variant: "high",
      },
    ],
  };
}

export function defaultInheritanceConfig(): InheritanceConfig {
  return {
    enabled: true,
    includeSkillsIndex: true,
    inlineMatchedSkills: true,
    includeProjectRules: true,
    bridgeMcpToRunners: true,
    excludeMcpServers: ["agent-mesh"],
    extraSkillDirs: [],
  };
}

export function defaultWorktreeConfig(): WorktreePolicyConfig {
  return {
    alwaysCleanupDirectory: true,
    deleteEmptyBranch: true,
    autoPruneStaleHours: 24,
  };
}

export function defaultRouterConfig(): RouterConfig {
  return {
    enabled: true,
    judge: {
      runner: "opencode",
      agent: "research",
      model: "opencode/deepseek-v4.1-flash-free",
      variant: "low",
      timeoutMs: 25_000,
    },
    judgeFallback: [
      {
        runner: "opencode",
        agent: "research",
        model: "opencode-go/qwen3.8-flash",
        variant: "low",
        timeoutMs: 25_000,
      },
    ],
    minDowngradeConfidence: 0.7,
    minCodingScore: 2,
    minCheckerScore: 4,
    riskEscalationThreshold: 0.7,
    scoreMap: {
      "1": {
        label: "Trivial / Lookup",
        description: "Read-only search, summarize a file, rename a symbol, single small lookup.",
        target: {
          runner: "opencode",
          agent: "research",
          model: "opencode/deepseek-v4.1-flash-free",
          variant: "low",
        },
      },
      "2": {
        label: "Simple Edit / Tests",
        description: "Small isolated bugfix, add unit tests, straightforward edit in 1-2 files.",
        target: {
          runner: "opencode",
          agent: "coder",
          model: "opencode-go/qwen3.8-flash",
          variant: "low",
        },
      },
      "3": {
        label: "Routine Engineering",
        description: "Well-specified feature or refactor across a few files with clear acceptance criteria.",
        target: {
          runner: "opencode",
          agent: "coder",
          model: "opencode-go/qwen3.8-max",
          variant: "medium",
        },
      },
      "4": {
        label: "Complex Logic / Multi-File",
        description: "Cross-module changes, non-trivial debugging, careful spec or quality review.",
        target: {
          runner: "codex",
          model: "gpt-6.1-sol",
          variant: "high",
        },
        fallback: [
          {
            runner: "opencode",
            agent: "coder",
            model: "opencode-go/deepseek-v4-pro",
            variant: "high",
          },
        ],
      },
      "5": {
        label: "Architecture / Security / Critical",
        description: "Undecided design, race conditions, security audit, irreversible data/migrations.",
        target: {
          runner: "codex",
          model: "gpt-6.2-sol",
          variant: "high",
        },
        fallback: [
          {
            runner: "opencode",
            agent: "checker",
            model: "opencode-go/qwen4-max",
            variant: "high",
          },
        ],
      },
    },
    uiRoute: defaultUiRouteConfig(),
  };
}

export function resolveRouterConfig(config: ProfilesConfig): RouterConfig {
  const base = config.router ?? defaultRouterConfig();
  return {
    ...base,
    uiRoute: base.uiRoute ?? defaultUiRouteConfig(),
  };
}

export function resolveInheritanceConfig(config: ProfilesConfig): InheritanceConfig {
  const defaults = defaultInheritanceConfig();
  if (!config.inheritance) return defaults;
  const mergedExcludes = Array.from(
    new Set(["agent-mesh", ...config.inheritance.excludeMcpServers]),
  );
  return {
    ...defaults,
    ...config.inheritance,
    excludeMcpServers: mergedExcludes,
  };
}

export function resolveWorktreeConfig(config: ProfilesConfig): WorktreePolicyConfig {
  const defaults = defaultWorktreeConfig();
  if (!config.worktree) return defaults;
  return {
    ...defaults,
    ...config.worktree,
  };
}

export function defaultPoolPoliciesForPreset(presetId?: string): Record<string, PoolPolicyConfig> {
  if (presetId === "antigravity-100") {
    return {
      "opencode:go": { maxConcurrency: 10, reserveFloorPct: 5 },
      "opencode:zen": { maxConcurrency: 6, reserveFloorPct: 5 },
      "opencode:default": { maxConcurrency: 4, reserveFloorPct: 10 },
      "antigravity:gemini": { maxConcurrency: 4, reserveFloorPct: 15 },
      "antigravity:third-party": { maxConcurrency: 3, reserveFloorPct: 15 },
      codex: { maxConcurrency: 4, reserveFloorPct: 15 },
      claude: { maxConcurrency: 3, reserveFloorPct: 15 },
      ollama: { maxConcurrency: 2, reserveFloorPct: 0 },
    };
  }
  if (presetId === "opencode-ultra") {
    return {
      "opencode:go": { maxConcurrency: 12, reserveFloorPct: 5 },
      "opencode:zen": { maxConcurrency: 8, reserveFloorPct: 5 },
      "opencode:default": { maxConcurrency: 6, reserveFloorPct: 10 },
      "antigravity:gemini": { maxConcurrency: 2, reserveFloorPct: 15 },
      "antigravity:third-party": { maxConcurrency: 1, reserveFloorPct: 15 },
      codex: { maxConcurrency: 4, reserveFloorPct: 15 },
      claude: { maxConcurrency: 3, reserveFloorPct: 15 },
      ollama: { maxConcurrency: 2, reserveFloorPct: 0 },
    };
  }
  return {
    "opencode:go": { maxConcurrency: 10, reserveFloorPct: 5 },
    "opencode:zen": { maxConcurrency: 6, reserveFloorPct: 5 },
    "opencode:default": { maxConcurrency: 4, reserveFloorPct: 10 },
    "antigravity:gemini": { maxConcurrency: 2, reserveFloorPct: 15 },
    "antigravity:third-party": { maxConcurrency: 1, reserveFloorPct: 15 },
    codex: { maxConcurrency: 4, reserveFloorPct: 15 },
    claude: { maxConcurrency: 3, reserveFloorPct: 15 },
    ollama: { maxConcurrency: 2, reserveFloorPct: 0 },
  };
}

export function defaultQuotaPolicyConfig(presetId?: string): QuotaPolicyConfig {
  return {
    pollIntervalMs: 45_000,
    queueTimeoutMs: 600_000,
    startupTimeoutMs: 60_000,
    inactivityTimeoutMs: 300_000,
    pools: defaultPoolPoliciesForPreset(presetId),
  };
}

export function resolveQuotaPolicyConfig(config?: ProfilesConfig): QuotaPolicyConfig {
  const defaults = defaultQuotaPolicyConfig(config?.activePreset);
  const raw = config?.quotaPolicy;
  if (!raw) return defaults;
  return {
    pollIntervalMs: raw.pollIntervalMs ?? defaults.pollIntervalMs,
    queueTimeoutMs: raw.queueTimeoutMs ?? defaults.queueTimeoutMs,
    startupTimeoutMs: raw.startupTimeoutMs ?? defaults.startupTimeoutMs,
    inactivityTimeoutMs: raw.inactivityTimeoutMs ?? defaults.inactivityTimeoutMs,
    ...(raw.maxTimeoutMs !== undefined ? { maxTimeoutMs: raw.maxTimeoutMs } : {}),
    pools: {
      ...defaults.pools,
      ...(raw.pools ?? {}),
    },
  };
}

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
  low: 1,
  medium: 2,
  high: 3,
  max: 4,
};

const WEAK_MODEL_PATTERN = /(?:^|\/|-)(?:haiku|flash-free|mini|nano|40b-free)\b|-free\b/i;

const MODEL_EFFORT_SUFFIX_RE = /(?:^|[/-]|#)(xhigh|max|high|medium|low)$/i;

export function inferModelEffortRank(target: Pick<RunnerTarget, "model" | "variant">): number {
  if (target.variant) {
    return VARIANT_ORDER[target.variant];
  }
  const model = target.model?.trim();
  if (!model) return 0;
  const match = model.match(MODEL_EFFORT_SUFFIX_RE);
  if (!match?.[1]) return 0;
  const token = match[1].toLowerCase();
  if (token === "xhigh" || token === "max") return 4;
  if (token === "high") return 3;
  if (token === "medium") return 2;
  if (token === "low") return 1;
  return 0;
}

export function defaultAgentForRole(role: string): string {
  if (role === "research") return "research";
  if (role === "checker") return "checker";
  if (role === "architect") return "architect";
  if (role === "security") return "security";
  return "coder";
}

function targetIdentity(target: RunnerTarget): string {
  return [target.runner, target.model ?? "", target.variant ?? "", target.agent ?? ""].join("|");
}

export function deduplicateTargets(targets: RunnerTarget[]): RunnerTarget[] {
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

const PLACEHOLDER_MODEL_PATTERN = /^(default|auto|inherit|none)$/i;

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

  const trimmedModel = override?.model?.trim();
  const explicitModel =
    trimmedModel && !PLACEHOLDER_MODEL_PATTERN.test(trimmedModel) ? trimmedModel : undefined;

  if (
    !override ||
    (!override.runner &&
      !explicitModel &&
      !override.variant &&
      !override.agent &&
      !override.timeoutMs)
  ) {
    return {
      roleConfig,
      chain: roleConfig.chain.map((target) => ({ ...target })),
    };
  }

  const baseTarget = roleConfig.chain[0]!;
  const defaultAgent = defaultAgentForRole(role);
  const runner: RunnerKind = override.runner ?? (explicitModel ? "opencode" : baseTarget.runner);
  const runnerMatch =
    roleConfig.chain.find((target) => target.runner === runner && Boolean(target.model)) ??
    roleConfig.chain.find((target) => target.runner === runner);

  let model: string | undefined;
  if (explicitModel) {
    model = explicitModel;
  } else if (override.runner && override.runner !== baseTarget.runner) {
    if (runnerMatch?.model) {
      model = runnerMatch.model;
    } else {
      throw new Error(
        `Runner override "${runner}" requires an explicit model because role "${role}" has no configured "${runner}" target.`,
      );
    }
  } else {
    model = baseTarget.model;
  }

  let variant =
    override.variant ??
    (override.runner && override.runner !== baseTarget.runner
      ? runnerMatch?.variant
      : baseTarget.variant);

  let agent =
    override.agent ??
    (runner === "opencode" ? runnerMatch?.agent ?? baseTarget.agent ?? defaultAgent : undefined);

  const selectedTarget =
    override.runner && override.runner !== baseTarget.runner ? runnerMatch : baseTarget;
  const isSpecialistAuditRole = role === "architect" || role === "security";
  const effectiveNeverDowngrade = Boolean(roleConfig.neverDowngrade || isSpecialistAuditRole);
  const effectiveReadOnly = isSpecialistAuditRole ? true : Boolean(roleConfig.readOnly);

  if (effectiveNeverDowngrade) {
    if (
      runner === "opencode" &&
      (!agent ||
        agent === "research" ||
        agent === "coder" ||
        (isSpecialistAuditRole && agent === "checker"))
    ) {
      const roleDefault = defaultAgentForRole(role);
      agent =
        effectiveReadOnly && roleDefault !== "research" && roleDefault !== "coder"
          ? roleDefault
          : "checker";
    }
    const baseInferredRank = inferModelEffortRank(baseTarget);
    const baseRank = baseInferredRank > 0 ? baseInferredRank : VARIANT_ORDER.high;
    if (model) {
      if (WEAK_MODEL_PATTERN.test(model)) {
        throw new Error(
          `Role "${role}" has neverDowngrade=true and refuses weaker model override "${model}".`,
        );
      }
      const resolvedModelRank = inferModelEffortRank({ model });
      if (resolvedModelRank > 0 && resolvedModelRank < baseRank) {
        throw new Error(
          `Role "${role}" has neverDowngrade=true and refuses lower-effort model override "${model}".`,
        );
      }
    }
    const resolvedModelRank = inferModelEffortRank({ model });
    if (override.variant && VARIANT_ORDER[override.variant] < baseRank) {
      if (selectedTarget?.variant && VARIANT_ORDER[selectedTarget.variant] >= VARIANT_ORDER.high) {
        variant = selectedTarget.variant;
      } else if (resolvedModelRank >= baseRank) {
        variant = undefined;
      } else {
        variant = baseTarget.variant ?? "high";
      }
    } else if (!override.variant && variant && VARIANT_ORDER[variant] < VARIANT_ORDER.high) {
      variant = resolvedModelRank >= baseRank ? undefined : (baseTarget.variant ?? "high");
    }
  }

  const primaryTarget: RunnerTarget = {
    runner,
    ...(model ? { model } : {}),
    ...(variant ? { variant } : {}),
    ...(runner === "opencode" && agent ? { agent } : {}),
    ...(override.timeoutMs ? { timeoutMs: override.timeoutMs } : {}),
  };

  const chain = deduplicateTargets([
    primaryTarget,
    ...roleConfig.chain.map((target) => ({ ...target })),
  ]);

  return { roleConfig, chain };
}
