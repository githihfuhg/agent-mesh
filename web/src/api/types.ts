export type RunnerKind = 'opencode' | 'codex' | 'antigravity' | 'claude' | 'ollama';

export type VariantLevel = 'low' | 'medium' | 'high' | 'max';

export type ScoreLevel = '1' | '2' | '3' | '4' | '5';

export type Tone = '' | 'good' | 'warn' | 'danger' | 'info' | 'muted';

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

export type TaskCategory = 'general' | 'ui';

export type SkillSource =
  | 'workspace'
  | 'agents'
  | 'antigravity'
  | 'codex'
  | 'claude'
  | 'opencode'
  | 'custom';

export interface DiscoveredSkill {
  name: string;
  description: string;
  path: string;
  source: SkillSource;
}

export interface RedactedMcpServer {
  name: string;
  source: SkillSource;
  sourcePath: string;
  transport: 'stdio' | 'remote';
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

export interface ManagedWorktreeEntry {
  worktreePath: string;
  name: string;
  repoRoot?: string;
  branch?: string;
  baseCommit?: string;
  createdAt: string;
  ageMs: number;
  sizeBytes: number;
  orphaned: boolean;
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
  router: RouterConfig;
  inheritance: InheritanceConfig;
  worktree: WorktreePolicyConfig;
}

export interface PresetSummary {
  id: string;
  name: string;
  description: string;
  source: 'builtin' | 'user';
  path: string;
  active: boolean;
  judgeModel?: string;
  judgeFallbackModels?: string[];
  roleHeads: Record<string, string>;
  scoreHeads: Record<ScoreLevel, string>;
  uiTarget?: string;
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

export interface ProviderStatus {
  runner: RunnerKind;
  installed: boolean;
  binaryPath?: string;
  authenticated: boolean;
  authStatus: 'ok' | 'auth_error' | 'not_installed' | 'unknown';
  authDetail: string;
  fixCommand?: string;
  models: string[];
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
  matchedRoute?: 'ui' | 'score' | 'role';
}

export interface RunUsage {
  generationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  costUsd?: number;
}

export interface LedgerRow {
  ts: string;
  op: 'research' | 'delegate';
  role: string;
  runner: RunnerKind;
  model?: string;
  variant?: string;
  task?: string;
  fallbackUsed: boolean;
  durationMs: number;
  ok: boolean;
  rateLimited: boolean;
  errorKind?: string;
  judge?: JudgeSummary;
  cwd: string;
  usage?: RunUsage;
}

export interface RoleLedgerStats {
  runs: number;
  ok: number;
  fallbacks: number;
  avgDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
  avgOutputTokPerSec?: number;
  speedSource?: 'generation' | 'wall';
}

export interface RunnerLedgerStats {
  runs: number;
  ok: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
  avgOutputTokPerSec?: number;
  speedSource?: 'generation' | 'wall';
}

export interface ModelLedgerStats {
  key: string;
  runner: RunnerKind;
  model?: string;
  variant?: string;
  runs: number;
  ok: number;
  fallbacks: number;
  avgDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
  costUsd: number;
  avgOutputTokPerSec?: number;
  speedSource?: 'generation' | 'wall';
  speedRuns: number;
  speedOutputTokens?: number;
  speedBasisMs?: number;
}

export interface LedgerSummary {
  totalRuns: number;
  successCount: number;
  failCount: number;
  rateLimitedCount: number;
  authErrorCount: number;
  fallbackCount: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalReasoningTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens?: number;
  totalTokens: number;
  totalCostUsd: number;
  byRole: Record<string, RoleLedgerStats>;
  byRunner: Record<string, RunnerLedgerStats>;
  byModel?: Record<string, ModelLedgerStats>;
  recent: LedgerRow[];
}

export interface HarnessQuotaBucket {
  id: string;
  group: string;
  label: string;
  window: '5h' | 'weekly' | 'monthly' | 'custom';
  remainingPct: number;
  usedPct: number;
  resetAt?: string;
}

export interface HarnessQuotaSnapshot {
  runner: RunnerKind;
  status: 'ok' | 'unavailable' | 'not_installed' | 'error';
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

export interface PoolBudget {
  poolId: string;
  runner: RunnerKind;
  window: '5h' | 'weekly' | 'monthly' | 'custom' | 'none';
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
  state: 'healthy' | 'throttled' | 'exhausted' | 'cooldown' | 'auth_error' | 'unknown';
  cooldownUntil?: number;
  reason?: string;
  updatedAt: string;
}

export interface QuotaBudgetSnapshot {
  updatedAt: string;
  lastForcedRefreshAt?: string;
  pools: Record<string, PoolBudget>;
}

export interface HarnessUsageResponse {
  harnesses: HarnessQuotaSnapshot[];
  cached: boolean;
  quotaBudget?: QuotaBudgetSnapshot;
}

export interface LiveRunRecord {
  id: string;
  status: 'running' | 'ok' | 'failed';
  op: 'research' | 'delegate';
  role: string;
  runner: RunnerKind;
  model?: string;
  variant?: string;
  task: string;
  cwd: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  durationMs?: number;
  attempt: number;
  fallbackUsed: boolean;
  judge?: JudgeSummary;
  usage?: RunUsage;
  worktreeBranch?: string;
  changedFiles?: string[];
  error?: string;
  errorKind?: string;
  logTail: string;
  resultPreview?: string;
}

export interface StateResponse {
  profilesSource: string;
  userProfilesPath: string;
  config: ProfilesConfig;
  presets: PresetSummary[];
  quotaState: Record<string, QuotaEntry>;
  ledgerSummary: LedgerSummary;
  providers: ProviderStatus[];
  context: ContextSnapshot;
  worktrees: ManagedWorktreeEntry[];
}

export interface PresetApplyResponse {
  ok: boolean;
  activePreset: string;
  savedTo: string;
  preset: PresetSummary;
  presets: PresetSummary[];
  config: ProfilesConfig;
}

export interface PresetDeleteResponse {
  ok: boolean;
  deleted: string;
  resetToBuiltin: boolean;
  activePreset: string | null;
  presets: PresetSummary[];
  config: ProfilesConfig;
}

export interface RouterTestResponse {
  judge: JudgeSummary & { enabled?: boolean; escalatedByPolicy?: boolean };
  selectedTarget: RunnerTarget | null;
  chain: RunnerTarget[];
}

export interface ContextSyncResponse {
  ok: boolean;
  synced: Array<{ skill: string; target: string; action: 'created' | 'updated' }>;
  skipped: string[];
  context: ContextSnapshot;
}

export interface WorktreesCleanResponse {
  ok: boolean;
  result: {
    removedCount: number;
    freedBytes: number;
    removed: string[];
    errors: Array<{ path: string; error: string }>;
  };
  worktrees: ManagedWorktreeEntry[];
}

export const RUNNERS: RunnerKind[] = ['opencode', 'codex', 'antigravity', 'claude', 'ollama'];

export const VARIANTS: Array<{ value: '' | VariantLevel; label: string }> = [
  { value: '', label: 'Auto' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'max', label: 'Max' },
];
