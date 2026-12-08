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

export function ledgerPath(): string {
  return join(meshHome(), "logs", "ledger.jsonl");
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
