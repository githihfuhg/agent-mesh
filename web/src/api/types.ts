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
  minDowngradeConfidence: number;
  minCodingScore: 1 | 2 | 3 | 4 | 5;
  minCheckerScore: 1 | 2 | 3 | 4 | 5;
  riskEscalationThreshold: number;
  scoreMap: Record<ScoreLevel, ScoreTierConfig>;
  uiRoute?: SpecializedRouteConfig;
}

export interface ProfilesConfig {
  version: 1;
  defaultTimeoutMs: number;
  roles: Record<string, RoleConfig>;
  router: RouterConfig;
  inheritance: InheritanceConfig;
  worktree: WorktreePolicyConfig;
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
  matchedRoute?: 'ui' | 'score';
}

export interface LedgerRow {
  ts: string;
  op: 'research' | 'delegate';
  role: string;
  runner: RunnerKind;
  model?: string;
  variant?: string;
  fallbackUsed: boolean;
  durationMs: number;
  ok: boolean;
  rateLimited: boolean;
  errorKind?: string;
  judge?: JudgeSummary;
  cwd: string;
}

export interface RoleLedgerStats {
  runs: number;
  ok: number;
  fallbacks: number;
  avgDurationMs: number;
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
  totalCostUsd: number;
  byRole: Record<string, RoleLedgerStats>;
  recent: LedgerRow[];
}

export interface StateResponse {
  profilesSource: string;
  userProfilesPath: string;
  config: ProfilesConfig;
  quotaState: Record<string, QuotaEntry>;
  ledgerSummary: LedgerSummary;
  providers: ProviderStatus[];
  context: ContextSnapshot;
  worktrees: ManagedWorktreeEntry[];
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
