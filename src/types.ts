export type RunnerKind = "opencode" | "codex" | "antigravity" | "claude" | "ollama";

export type VariantLevel = "low" | "medium" | "high" | "max";

export type RoleName = "research" | "coder_routine" | "checker" | (string & {});

export type ErrorKind =
  | "none"
  | "rate_limited"
  | "auth_error"
  | "not_installed"
  | "timeout"
  | "execution_error";

export type ScoreLevel = "1" | "2" | "3" | "4" | "5";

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

export interface ScoreTierConfig {
  label: string;
  description: string;
  target: RunnerTarget;
  fallback?: RunnerTarget[];
}

export interface RouterConfig {
  enabled: boolean;
  judge: RunnerTarget;
  minDowngradeConfidence: number;
  minCodingScore: 1 | 2 | 3 | 4 | 5;
  minCheckerScore: 1 | 2 | 3 | 4 | 5;
  riskEscalationThreshold: number;
  scoreMap: Record<ScoreLevel, ScoreTierConfig>;
}

export interface ProfilesConfig {
  version: 1;
  defaultTimeoutMs: number;
  roles: Record<string, RoleConfig>;
  router?: RouterConfig;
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
  errorKind?: ErrorKind;
  authFixCommand?: string;
  error?: string;
  usage?: RunUsage;
}

export interface QuotaEntry {
  key: string;
  failures: number;
  cooldownUntil: number;
  authError?: boolean;
  authFixCommand?: string;
  lastError?: string;
  updatedAt: string;
}

export interface JudgeSummary {
  rawScore: number;
  effectiveScore: number;
  confidence: number | null;
  risky: number | null;
  reason: string;
  policyNote: string;
  judgeModel?: string;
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
  errorKind?: ErrorKind;
  judge?: JudgeSummary;
  cwd: string;
  usage?: RunUsage;
}

export interface ProviderStatus {
  runner: RunnerKind;
  installed: boolean;
  binaryPath?: string;
  authenticated: boolean;
  authStatus: "ok" | "auth_error" | "not_installed" | "unknown";
  authDetail: string;
  fixCommand?: string;
  models: string[];
}
