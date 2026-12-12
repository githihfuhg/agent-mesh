import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  loadProfiles,
  ProfilesConfigSchema,
  resolveInheritanceConfig,
  resolveRouterConfig,
  resolveWorktreeConfig,
  saveProfiles,
} from "./config.ts";
import { syncOpenCodeNativeSetup } from "./opencode-sync.ts";
import { builtinPresetsDir, profilesPath, userPresetsDir } from "./paths.ts";
import type { PresetSummary, ProfilesConfig, RunnerTarget, ScoreLevel } from "./types.ts";

const PRESET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export const PresetFileSchema = z.object({
  id: z.string().regex(PRESET_ID_RE, "Preset id must be alphanumeric with . _ - (1-64 chars)"),
  name: z.string().min(1),
  description: z.string().min(1),
  config: ProfilesConfigSchema,
});

export interface LoadedPreset {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "user";
  path: string;
  config: ProfilesConfig;
}

export interface PresetOptions {
  profilesPath?: string;
  builtinDir?: string;
  userDir?: string;
}

function formatTarget(t?: RunnerTarget): string {
  if (!t) return "—";
  const model = t.model ?? "default";
  const variant = t.variant ? `#${t.variant}` : "";
  return `${t.runner}:${model}${variant}`;
}

function readPresetDir(dir: string, source: "builtin" | "user"): LoadedPreset[] {
  if (!existsSync(dir)) return [];
  const results: LoadedPreset[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort();
  } catch {
    return [];
  }

  for (const file of files) {
    const fullPath = join(dir, file);
    try {
      const raw = JSON.parse(readFileSync(fullPath, "utf8")) as unknown;
      const parsed = PresetFileSchema.safeParse(raw);
      if (!parsed.success) continue;
      results.push({
        id: parsed.data.id,
        name: parsed.data.name,
        description: parsed.data.description,
        source,
        path: fullPath,
        config: parsed.data.config,
      });
    } catch {
      // Ignore unreadable/invalid preset files.
    }
  }
  return results;
}

export function normalizePresetId(id: string): string {
  const trimmed = id.trim();
  if (!PRESET_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid preset id "${id}". Use 1-64 characters matching [a-zA-Z0-9._-] starting with a letter or digit.`,
    );
  }
  return trimmed;
}

function loadAllPresets(opts?: PresetOptions): LoadedPreset[] {
  const builtins = readPresetDir(opts?.builtinDir ?? builtinPresetsDir(), "builtin");
  const users = readPresetDir(opts?.userDir ?? userPresetsDir(), "user");
  const byId = new Map<string, LoadedPreset>();
  for (const p of builtins) byId.set(p.id, p);
  for (const p of users) byId.set(p.id, p);
  return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
}

function toSummary(preset: LoadedPreset, activePreset?: string): PresetSummary {
  const router = resolveRouterConfig(preset.config);
  const roleHeads: Record<string, string> = {};
  for (const [role, def] of Object.entries(preset.config.roles)) {
    roleHeads[role] = formatTarget(def.chain[0]);
  }
  const scoreHeads: Record<ScoreLevel, string> = {
    "1": formatTarget(router.scoreMap["1"].target),
    "2": formatTarget(router.scoreMap["2"].target),
    "3": formatTarget(router.scoreMap["3"].target),
    "4": formatTarget(router.scoreMap["4"].target),
    "5": formatTarget(router.scoreMap["5"].target),
  };
  const judgeFallbackModels = (router.judgeFallback ?? []).map((t) => formatTarget(t));
  return {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    source: preset.source,
    path: preset.path,
    active: activePreset === preset.id,
    judgeModel: formatTarget(router.judge),
    ...(judgeFallbackModels.length > 0 ? { judgeFallbackModels } : {}),
    roleHeads,
    scoreHeads,
    ...(router.uiRoute?.enabled ? { uiTarget: formatTarget(router.uiRoute.target) } : {}),
  };
}

export function listPresets(opts?: PresetOptions & { activePreset?: string }): PresetSummary[] {
  let activePreset = opts?.activePreset;
  if (activePreset === undefined) {
    try {
      activePreset = loadProfiles(opts?.profilesPath).config.activePreset;
    } catch {
      activePreset = undefined;
    }
  }
  return loadAllPresets(opts).map((p) => toSummary(p, activePreset));
}

export function getPreset(id: string, opts?: PresetOptions): LoadedPreset | null {
  const normalized = normalizePresetId(id);
  return loadAllPresets(opts).find((p) => p.id === normalized) ?? null;
}

export function applyPreset(
  id: string,
  opts?: PresetOptions,
): { preset: PresetSummary; savedTo: string; config: ProfilesConfig; presets: PresetSummary[] } {
  const found = getPreset(id, opts);
  if (!found) {
    const available = loadAllPresets(opts)
      .map((p) => p.id)
      .join(", ");
    throw new Error(
      `Preset "${id}" not found.${available ? ` Available presets: ${available}` : ""}`,
    );
  }

  let existing: ProfilesConfig | null = null;
  try {
    existing = loadProfiles(opts?.profilesPath).config;
  } catch {
    existing = null;
  }

  const preservedQuotaPolicy = existing?.quotaPolicy ?? found.config.quotaPolicy;
  const nextConfig: ProfilesConfig = {
    version: 1,
    activePreset: found.id,
    defaultTimeoutMs: found.config.defaultTimeoutMs,
    roles: found.config.roles,
    router: resolveRouterConfig(found.config),
    inheritance: existing?.inheritance
      ? resolveInheritanceConfig(existing)
      : resolveInheritanceConfig(found.config),
    worktree: existing?.worktree
      ? resolveWorktreeConfig(existing)
      : resolveWorktreeConfig(found.config),
    ...(preservedQuotaPolicy ? { quotaPolicy: preservedQuotaPolicy } : {}),
  };

  const savedTo = saveProfiles(nextConfig, opts?.profilesPath ?? profilesPath());
  // Automatically re-sync native OpenCode subagents (@mesh-*) whenever the real user preset changes.
  if (!opts?.profilesPath && existsSync(join(homedir(), ".config", "opencode"))) {
    try {
      syncOpenCodeNativeSetup(nextConfig, { mergeConfig: false });
    } catch {
      // Non-fatal sync error; preset was already saved.
    }
  }
  const presets = listPresets({ ...opts, activePreset: found.id });
  const activeSummary = presets.find((p) => p.id === found.id) ?? toSummary(found, found.id);
  return {
    preset: activeSummary,
    savedTo,
    config: nextConfig,
    presets,
  };
}

export function saveUserPreset(
  id: string,
  meta?: { name?: string; description?: string; config?: ProfilesConfig },
  opts?: PresetOptions,
): { preset: PresetSummary; savedTo: string; config: ProfilesConfig; presets: PresetSummary[] } {
  const normalized = normalizePresetId(id);
  const existingPreset = getPreset(normalized, opts);
  const sourceConfig = meta?.config
    ? ProfilesConfigSchema.parse(meta.config)
    : loadProfiles(opts?.profilesPath).config;
  const hydrated: ProfilesConfig = {
    version: 1,
    defaultTimeoutMs: sourceConfig.defaultTimeoutMs,
    roles: sourceConfig.roles,
    router: resolveRouterConfig(sourceConfig),
    inheritance: resolveInheritanceConfig(sourceConfig),
    worktree: resolveWorktreeConfig(sourceConfig),
    ...(sourceConfig.quotaPolicy ? { quotaPolicy: sourceConfig.quotaPolicy } : {}),
  };

  const filePayload = PresetFileSchema.parse({
    id: normalized,
    name: meta?.name?.trim() || existingPreset?.name || normalized,
    description:
      meta?.description?.trim() ||
      existingPreset?.description ||
      `Custom preset saved from ${basename(opts?.profilesPath ?? profilesPath())}`,
    config: hydrated,
  });

  const dir = opts?.userDir ?? userPresetsDir();
  mkdirSync(dir, { recursive: true });
  const targetPath = join(dir, `${normalized}.json`);
  writeFileSync(targetPath, `${JSON.stringify(filePayload, null, 2)}\n`, "utf8");

  // Mark the saved preset as active in profiles.json
  const updatedProfile: ProfilesConfig = { ...hydrated, activePreset: normalized };
  saveProfiles(updatedProfile, opts?.profilesPath ?? profilesPath());
  if (!opts?.profilesPath && existsSync(join(homedir(), ".config", "opencode"))) {
    try {
      syncOpenCodeNativeSetup(updatedProfile, { mergeConfig: false });
    } catch {
      // Non-fatal sync error; preset was already saved.
    }
  }

  const presets = listPresets({ ...opts, activePreset: normalized });
  const summary = presets.find((p) => p.id === normalized)!;
  return {
    preset: summary,
    savedTo: targetPath,
    config: updatedProfile,
    presets,
  };
}

export function deleteUserPreset(
  id: string,
  opts?: PresetOptions,
): { deleted: string; resetToBuiltin: boolean; config: ProfilesConfig; presets: PresetSummary[] } {
  const normalized = normalizePresetId(id);
  const dir = opts?.userDir ?? userPresetsDir();
  const targetPath = join(dir, `${normalized}.json`);
  if (!existsSync(targetPath)) {
    throw new Error(`Custom preset "${normalized}" not found (built-in presets cannot be deleted).`);
  }

  unlinkSync(targetPath);

  const builtinExists = existsSync(join(opts?.builtinDir ?? builtinPresetsDir(), `${normalized}.json`));
  const { config } = loadProfiles(opts?.profilesPath);
  let nextConfig: ProfilesConfig = {
    ...config,
    router: resolveRouterConfig(config),
    inheritance: resolveInheritanceConfig(config),
    worktree: resolveWorktreeConfig(config),
  };

  if (nextConfig.activePreset === normalized && !builtinExists) {
    const { activePreset: _removed, ...rest } = nextConfig;
    nextConfig = rest;
    saveProfiles(nextConfig, opts?.profilesPath ?? profilesPath());
  }

  const presets = listPresets({ ...opts, activePreset: nextConfig.activePreset });
  return {
    deleted: normalized,
    resetToBuiltin: builtinExists,
    config: nextConfig,
    presets,
  };
}
