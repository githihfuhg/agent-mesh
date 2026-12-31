export type RunnerKind = "opencode" | "codex" | "antigravity" | "claude" | "ollama";

export type VariantLevel = "low" | "medium" | "high" | "max";

export type RoleName =
  | "research"
  | "coder_routine"
  | "ui_design"
  | "manual_tester"
  | "checker"
  | "architect"
  | "security"
  | (string & {});

export type TaskCategory = "general" | "ui";

export type ErrorKind =
  | "none"
  | "rate_limited"
  | "auth_error"
  | "not_installed"
  | "timeout"
  | "execution_error"
  | "refusal";

export type ScoreLevel = "1" | "2" | "3" | "4" | "5";

export type SkillSource =
  | "workspace"
  | "agents"
  | "antigravity"
  | "codex"
  | "claude"
  | "opencode"
  | "custom";

export interface DiscoveredSkill {
  name: string;
  description: string;
  path: string;
  source: SkillSource;
  content?: string;
}

export interface DiscoveredMcpServer {
  name: string;
  source: SkillSource;
  sourcePath: string;
  transport: "stdio" | "remote";
  portable: boolean;
  excluded: boolean;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  note?: string;
}

export interface RedactedMcpServer {
  name: string;
  source: SkillSource;
  sourcePath: string;
  transport: "stdio" | "remote";
  portable: boolean;
  excluded: boolean;
  hasEnv: boolean;
  hasHeaders: boolean;
  endpointLabel: string;
  note?: string;
}

export interface ProjectRuleExcerpt {
  path: string;
  label: string;
  excerpt: string;
}

export interface ContextSnapshot {
  skills: DiscoveredSkill[];
  mcpServers: RedactedMcpServer[];
  projectRules: ProjectRuleExcerpt[];
}

export interface InheritanceConfig {
  enabled: boolean;
  includeSkillsIndex: boolean;
  inlineMatchedSkills: boolean;
  includeProjectRules: boolean;
  bridgeMcpToRunners: boolean;
  excludeMcpServers: string[];
  extraSkillDirs: string[];
}

export interface WorktreePolicyConfig {
  alwaysCleanupDirectory: boolean;
  deleteEmptyBranch: boolean;
  autoPruneStaleHours: number;
}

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
  systemPreamble?: string;
  bypassSameModelSkip?: boolean;
  fallbackOnRefusal?: boolean;
  chain: RunnerTarget[];
}

export interface ScoreTierConfig {
  label: string;
  description: string;
  target: RunnerTarget;
  fallback?: RunnerTarget[];
}

export interface SpecializedRouteConfig {
  enabled: boolean;
  label: string;
  description: string;
  target: RunnerTarget;
  fallback?: RunnerTarget[];
}

export interface RouterConfig {
  enabled: boolean;
  judge: RunnerTarget;
  judgeFallback?: RunnerTarget[];
  minDowngradeConfidence: number;
  minCodingScore: 1 | 2 | 3 | 4 | 5;
  minCheckerScore: 1 | 2 | 3 | 4 | 5;
  riskEscalationThreshold: number;
  scoreMap: Record<ScoreLevel, ScoreTierConfig>;
  uiRoute?: SpecializedRouteConfig;
}

export interface ProfilesConfig {
  version: 1;
  activePreset?: string;
  defaultTimeoutMs: number;
  roles: Record<string, RoleConfig>;
  router?: RouterConfig;
  inheritance?: InheritanceConfig;
  worktree?: WorktreePolicyConfig;
  quotaPolicy?: Partial<QuotaPolicyConfig>;
}

export type QuotaPoolId =
  | "antigravity:gemini"
  | "antigravity:third-party"
  | "opencode:go"
  | "opencode:zen"
  | "codex"
  | "claude"
  | "ollama"
  | `opencode:${string}`;

export interface PoolPolicyConfig {
  maxConcurrency: number;
  reserveFloorPct: number;
}

export interface QuotaPolicyConfig {
  pollIntervalMs: number;
  queueTimeoutMs: number;
  startupTimeoutMs: number;
  inactivityTimeoutMs: number;
  maxTimeoutMs?: number;
  pools: Record<string, PoolPolicyConfig>;
}

export interface QuotaHistorySample {
  ts: number;
  poolId: QuotaPoolId;
  window: "5h" | "weekly" | "monthly" | "custom";
  remainingPct: number;
  resetAt?: string;
  activeSlots: number;
}

export type PoolBudgetState =
  | "healthy"
  | "throttled"
  | "exhausted"
  | "cooldown"
  | "auth_error"
  | "unknown";

export interface PoolBudget {
  poolId: QuotaPoolId;
  runner: RunnerKind;
  window: "5h" | "weekly" | "monthly" | "custom" | "none";
  remainingPct: number | null;
  weeklyRemainingPct: number | null;
  resetAt?: string;
  burnRatePctPerHour: number | null;
  safeBurnRatePctPerHour: number | null;
  burnPressure: number | null;
  timeToExhaustionHours: number | null;
  maxConcurrency: number;
  allowedConcurrency: number;
  activeSlots: number;
  availableSlots: number;
  state: PoolBudgetState;
  cooldownUntil?: number;
  reason?: string;
  updatedAt: string;
}

export interface QuotaBudgetSnapshot {
  policyKey?: string;
  updatedAt: string;
  lastForcedRefreshAt?: string;
  pools: Record<string, PoolBudget>;
}

export interface SlotLease {
  slotId: string;
  runId: string;
  poolId: QuotaPoolId;
  runner: RunnerKind;
  model?: string;
  role?: string;
  pid: number;
  chatId?: string;
  acquiredAt: number;
  heartbeatAt: number;
}

export interface FallbackAttemptRecord {
  runner: RunnerKind;
  model?: string;
  variant?: VariantLevel;
  poolId: QuotaPoolId;
  outcome: "ok" | "failed" | "skipped" | "spillover";
  errorKind?: ErrorKind;
  durationMs: number;
  reason?: string;
}

export interface PresetSummary {
  id: string;
  name: string;
  description: string;
  source: "builtin" | "user";
  path: string;
  active: boolean;
  judgeModel?: string;
  judgeFallbackModels?: string[];
  roleHeads: Record<string, string>;
  scoreHeads: Record<ScoreLevel, string>;
  uiTarget?: string;
}

export interface ResolvedAttachment {
  path: string;
  originalPath: string;
  kind: "image" | "file";
  mimeType: string;
  sizeBytes: number;
}

export interface RunRequest {
  prompt: string;
  cwd: string;
  target: RunnerTarget;
  runId?: string;
  readOnly?: boolean;
  timeoutMs?: number;
  startupTimeoutMs?: number;
  inactivityTimeoutMs?: number;
  maxTimeoutMs?: number;
  attachments?: ResolvedAttachment[];
  mcpServers?: DiscoveredMcpServer[];
  onOutputChunk?: (chunk: string, stream: "stdout" | "stderr") => void;
  onAttemptReset?: () => void;
}

export interface RunUsage {
  /** Total input tokens processed (including cached reads and cache writes). */
  inputTokens?: number;
  /** Total output tokens generated (including reasoning/thinking tokens). */
  outputTokens?: number;
  /** Subset of outputTokens spent on reasoning/thinking. */
  reasoningTokens?: number;
  /** Subset of inputTokens served from prompt cache. */
  cacheReadTokens?: number;
  /** Subset of inputTokens written to prompt cache. */
  cacheWriteTokens?: number;
  /** Total tokens processed (= inputTokens + outputTokens). */
  totalTokens?: number;
  costUsd?: number;
  /** Pure model/API generation time in ms, excluding queue wait and local tool execution. */
  generationMs?: number;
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
  category?: TaskCategory;
  matchedRoute?: "ui" | "score" | "role";
}

export interface LedgerRow {
  ts: string;
  op: "research" | "delegate";
  role: string;
  runner: RunnerKind;
  model?: string;
  variant?: string;
  task?: string;
  fallbackUsed: boolean;
  durationMs: number;
  ok: boolean;
  rateLimited: boolean;
  errorKind?: ErrorKind;
  judge?: JudgeSummary;
  cwd: string;
  usage?: RunUsage;
}

export interface HarnessQuotaBucket {
  id: string;
  group: string;
  label: string;
  window: "5h" | "weekly" | "monthly" | "custom";
  remainingPct: number;
  usedPct: number;
  resetAt?: string;
}

export interface HarnessQuotaSnapshot {
  runner: RunnerKind;
  status: "ok" | "unavailable" | "not_installed" | "error";
  detail: string;
  plan?: string;
  fetchedAt: string;
  buckets: HarnessQuotaBucket[];
  usageWindow?: {
    label: string;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens?: number;
    totalTokens: number;
    sessions?: number;
    prompts?: number;
    costUsd?: number;
  };
}

export interface LiveRunRecord {
  id: string;
  status: "running" | "ok" | "failed" | "unknown";
  op: "research" | "delegate" | "native";
  nativeDepth?: number;
  role: string;
  runner: RunnerKind;
  model?: string;
  variant?: string;
  task: string;
  cwd: string;
  chatId?: string;
  harness?: "antigravity" | "claude" | "codex" | "opencode";
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  durationMs?: number;
  attempt: number;
  fallbackUsed: boolean;
  fallbackTrace?: FallbackAttemptRecord[];
  judge?: JudgeSummary;
  usage?: RunUsage;
  worktreeBranch?: string;
  changedFiles?: string[];
  error?: string;
  errorKind?: ErrorKind;
  logPath?: string;
  logTail: string;
  resultPreview?: string;
}

export type ChatTitleSource = "manual" | "host" | "judge" | "prompt";

export interface ChatTitleEntry {
  title: string;
  source: ChatTitleSource;
  updatedAt: string;
  harness?: "antigravity" | "claude" | "codex" | "opencode";
}

export type ChatTitlesMap = Record<string, ChatTitleEntry>;

export interface ChatSummary {
  chatId: string | null;
  label: string;
  title?: string;
  titleSource?: ChatTitleSource;
  cwd?: string;
  runningCount: number;
  totalCount: number;
  lastActivityAt: string;
  latestTask?: string;
  monitorAt?: number;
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
