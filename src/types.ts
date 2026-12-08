export type RunnerKind = "opencode" | "claude" | "codex";

export type VariantLevel = "low" | "medium" | "high" | "max";

export type RoleName = "research" | "coder_routine" | "checker" | (string & {});

export interface RunnerTarget {
  runner: RunnerKind;
  model?: string;
  variant?: VariantLevel;
  agent?: string;
  timeoutMs?: number;
}

export interface RoleConfig {
  description: string;
  readOnly?: boolean;
  neverDowngrade?: boolean;
  maxConcurrency?: number;
  chain: RunnerTarget[];
}

export interface ProfilesConfig {
  version: 1;
  defaultTimeoutMs: number;
  roles: Record<string, RoleConfig>;
}

export interface RunRequest {
  prompt: string;
  cwd: string;
  target: RunnerTarget;
  readOnly?: boolean;
  timeoutMs?: number;
}

export interface RunUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface RunResult {
  ok: boolean;
  runner: RunnerKind;
  model?: string;
  variant?: string;
  output: string;
  rawEvents?: unknown[];
  durationMs: number;
  exitCode: number;
  rateLimited: boolean;
  error?: string;
  usage?: RunUsage;
}

export interface QuotaEntry {
  key: string;
  failures: number;
  cooldownUntil: number;
  lastError?: string;
  updatedAt: string;
}

export interface LedgerRow {
  ts: string;
  op: "research" | "delegate";
  role: string;
  runner: RunnerKind;
  model?: string;
  variant?: string;
  fallbackUsed: boolean;
  durationMs: number;
  ok: boolean;
  rateLimited: boolean;
  cwd: string;
  usage?: RunUsage;
}
