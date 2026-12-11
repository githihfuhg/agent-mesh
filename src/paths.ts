import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function meshHome(): string {
  const fromEnv = process.env.AGENT_MESH_HOME?.trim();
  return fromEnv ? resolve(fromEnv) : join(homedir(), ".agent-mesh");
}

export function profilesPath(): string {
  return join(meshHome(), "profiles.json");
}

export function quotaStatePath(): string {
  return join(meshHome(), "state", "quota.json");
}

export function quotaHistoryPath(): string {
  return join(meshHome(), "state", "quota-history.jsonl");
}

export function quotaBudgetPath(): string {
  return join(meshHome(), "state", "quota-budget.json");
}

export function quotaRefreshLockPath(): string {
  return join(meshHome(), "state", "quota-refresh.lock");
}

export function slotsStatePath(): string {
  return join(meshHome(), "state", "slots.json");
}

export function slotsLockPath(): string {
  return join(meshHome(), "state", "slots.lock");
}

export function hookJudgeCachePath(): string {
  return join(meshHome(), "state", "hook-judge-cache.json");
}

export function hookTurnStatePath(): string {
  return join(meshHome(), "state", "hook-turn-state.json");
}

export function activeRunsPath(): string {
  return join(meshHome(), "state", "active-runs.json");
}

export function chatRunsDir(): string {
  return join(meshHome(), "state", "chats");
}

export function chatTitlesPath(): string {
  return join(meshHome(), "state", "chat-titles.json");
}

export function ledgerPath(): string {
  return join(meshHome(), "logs", "ledger.jsonl");
}

export function runLogsDir(): string {
  return join(meshHome(), "logs", "runs");
}

export function worktreesDir(): string {
  return join(meshHome(), "worktrees");
}

export function worktreesMetaPath(): string {
  return join(meshHome(), "worktrees-meta.json");
}

export function repoRoot(): string {
  return resolve(import.meta.dir, "..");
}

export function exampleProfilesPath(): string {
  return join(repoRoot(), "config", "profiles.example.json");
}

export function builtinPresetsDir(): string {
  return join(repoRoot(), "config", "presets");
}

export function userPresetsDir(): string {
  return join(meshHome(), "presets");
}
