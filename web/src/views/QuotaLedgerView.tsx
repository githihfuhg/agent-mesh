import React from 'react';
import { Activity, Check, CheckCircle2, Copy, FolderGit2, RotateCcw, Trash2 } from 'lucide-react';
import type {
  LedgerSummary,
  ManagedWorktreeEntry,
  ProfilesConfig,
  QuotaEntry,
  WorktreePolicyConfig,
} from '../api/types';
import {
  Button,
  Checkbox,
  EmptyState,
  FormField,
  IconButton,
  Metric,
  Panel,
  StatusText,
  ViewHeader,
} from '../shared/ui/ui';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAge(ms: number): string {
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function formatRemaining(until: number, now: number): string {
  const diff = Math.max(0, until - now);
  if (diff === 0) return 'Expired';
  const sec = Math.ceil(diff / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function QuotaLedgerView({
  config,
  quotaState,
  ledgerSummary,
  worktrees,
  clearing,
  cleaningWorktrees,
  onClearQuota,
  onCleanWorktrees,
  onUpdateConfig,
}: {
  config: ProfilesConfig;
  quotaState: Record<string, QuotaEntry>;
  ledgerSummary: LedgerSummary;
  worktrees: ManagedWorktreeEntry[];
  clearing: boolean;
  cleaningWorktrees: boolean;
  onClearQuota: (key?: string) => void;
  onCleanWorktrees: (opts?: { worktreePath?: string; deleteBranches?: boolean }) => void;
  onUpdateConfig: (updater: (prev: ProfilesConfig) => ProfilesConfig) => void;
}) {
  const worktreePolicy = config.worktree;
  const updateWorktreePolicy = (updater: (prev: WorktreePolicyConfig) => WorktreePolicyConfig) => {
    onUpdateConfig((prev) => ({
      ...prev,
      worktree: updater(prev.worktree),
    }));
  };
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const now = Date.now();
  const quotaEntries = Object.values(quotaState).filter((e) => e.authError || e.cooldownUntil > now || e.failures > 0);
  const roleRows = Object.entries(ledgerSummary.byRole);
  const successRate =
    ledgerSummary.totalRuns > 0
      ? `${Math.round((ledgerSummary.successCount / ledgerSummary.totalRuns) * 100)}%`
      : '—';
  const weightedDurationTotal = roleRows.reduce(
    (sum, [, stats]) => sum + stats.runs * stats.avgDurationMs,
    0,
  );
  const overallAvgDurationMs =
    ledgerSummary.totalRuns > 0 ? weightedDurationTotal / ledgerSummary.totalRuns : 0;

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1500);
    } catch {
      // Ignore clipboard failures.
    }
  };

  return (
    <div className="view">
      <ViewHeader
        title="Quota & Ledger"
        copy="Recorded cooldowns, authentication locks, and recent delegation execution history."
      />

      <Panel
        title="Cooldowns & Auth locks"
        actions={
          <Button
            icon={RotateCcw}
            loading={clearing}
            disabled={quotaEntries.length === 0}
            onClick={() => onClearQuota()}
          >
            Clear all
          </Button>
        }
      >
        {quotaEntries.length === 0 ? (
          <EmptyState icon={CheckCircle2} title="No active blocks">
            All runners and sub-providers are clear of cooldowns and authentication locks.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Key</th>
                  <th>State</th>
                  <th>Failures</th>
                  <th>Cooldown / Fix</th>
                  <th>Last error</th>
                  <th className="table-actions-head">Actions</th>
                </tr>
              </thead>
              <tbody>
                {quotaEntries.map((entry) => {
                  const isCooldown = entry.cooldownUntil > now;
                  return (
                    <tr key={entry.key}>
                      <td data-label="Key" className="mono">
                        {entry.key}
                      </td>
                      <td data-label="State">
                        {entry.authError ? (
                          <StatusText tone="danger">Auth error</StatusText>
                        ) : isCooldown ? (
                          <StatusText tone="warn">Cooldown</StatusText>
                        ) : (
                          <StatusText tone="muted">Recovered</StatusText>
                        )}
                      </td>
                      <td data-label="Failures" className="mono">
                        {entry.failures}
                      </td>
                      <td data-label="Cooldown / Fix">
                        {entry.authFixCommand ? (
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <code className="tag">{entry.authFixCommand}</code>
                            <IconButton
                              icon={copiedKey === entry.key ? Check : Copy}
                              aria-label="Copy fix command"
                              onClick={() => copyText(entry.key, entry.authFixCommand!)}
                            />
                          </div>
                        ) : isCooldown ? (
                          <span className="mono">{formatRemaining(entry.cooldownUntil, now)}</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td data-label="Last error" className="muted wrap">
                        {entry.lastError || '—'}
                      </td>
                      <td data-label="Actions">
                        <div className="table-actions">
                          <IconButton
                            icon={RotateCcw}
                            aria-label={`Clear ${entry.key}`}
                            title="Clear entry"
                            disabled={clearing}
                            onClick={() => onClearQuota(entry.key)}
                          />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title={`Isolated worktrees (${worktrees.length})`}
        subtitle="Temporary git checkouts are cleaned automatically on finish after committing changes to their branch."
        actions={
          <div className="action-row">
            <Button
              icon={Trash2}
              loading={cleaningWorktrees}
              disabled={worktrees.length === 0}
              onClick={() => onCleanWorktrees({ deleteBranches: false })}
            >
              Clean all
            </Button>
            <Button
              danger
              icon={Trash2}
              loading={cleaningWorktrees}
              disabled={worktrees.length === 0}
              onClick={() => onCleanWorktrees({ deleteBranches: true })}
            >
              Clean all + branches
            </Button>
          </div>
        }
      >
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
          <Checkbox
            checked={worktreePolicy.alwaysCleanupDirectory}
            onCheckedChange={(checked) =>
              updateWorktreePolicy((w) => ({ ...w, alwaysCleanupDirectory: checked }))
            }
          >
            Always delete worktree directory after run (commits edits to branch)
          </Checkbox>

          <Checkbox
            checked={worktreePolicy.deleteEmptyBranch}
            onCheckedChange={(checked) =>
              updateWorktreePolicy((w) => ({ ...w, deleteEmptyBranch: checked }))
            }
          >
            Delete empty branch when no files changed
          </Checkbox>

          <div style={{ width: '180px' }}>
            <FormField id="wt-stale-hours" label="Auto-prune stale (hours)">
              <input
                id="wt-stale-hours"
                type="number"
                min={0}
                value={worktreePolicy.autoPruneStaleHours}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  if (Number.isFinite(val)) {
                    updateWorktreePolicy((w) => ({
                      ...w,
                      autoPruneStaleHours: Math.max(0, val),
                    }));
                  }
                }}
              />
            </FormField>
          </div>
        </div>

        {worktrees.length === 0 ? (
          <EmptyState icon={FolderGit2} title="No lingering worktrees">
            No checked-out directories remain under ~/.agent-mesh/worktrees.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Branch</th>
                  <th>Status</th>
                  <th>Size</th>
                  <th>Age</th>
                  <th className="table-actions-head">Actions</th>
                </tr>
              </thead>
              <tbody>
                {worktrees.map((wt) => (
                  <tr key={wt.worktreePath}>
                    <td data-label="Name" className="mono">
                      {wt.name}
                    </td>
                    <td data-label="Branch" className="mono wrap">
                      {wt.branch ?? '—'}
                    </td>
                    <td data-label="Status">
                      {wt.orphaned ? (
                        <StatusText tone="warn">Orphaned</StatusText>
                      ) : (
                        <StatusText tone="info">Active</StatusText>
                      )}
                    </td>
                    <td data-label="Size" className="mono">
                      {formatBytes(wt.sizeBytes)}
                    </td>
                    <td data-label="Age" className="mono">
                      {formatAge(wt.ageMs)}
                    </td>
                    <td data-label="Actions">
                      <div className="table-actions">
                        <IconButton
                          icon={Trash2}
                          danger
                          aria-label={`Remove ${wt.name}`}
                          title="Remove worktree directory"
                          disabled={cleaningWorktrees}
                          onClick={() => onCleanWorktrees({ worktreePath: wt.worktreePath })}
                        />
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="mini-grid cols-4">
        <Metric label="Total runs" value={ledgerSummary.totalRuns} />
        <Metric label="Success rate" value={successRate} note={`${ledgerSummary.failCount} failed`} />
        <Metric label="Fallbacks triggered" value={ledgerSummary.fallbackCount} note={`${ledgerSummary.rateLimitedCount} rate-limited`} />
        <Metric label="Avg duration" value={ledgerSummary.totalRuns > 0 ? formatDuration(overallAvgDurationMs) : '—'} />
      </div>

      {roleRows.length > 0 ? (
        <Panel title="Per-role summary">
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Role</th>
                  <th>Runs</th>
                  <th>Succeeded</th>
                  <th>Failed</th>
                  <th>Avg duration</th>
                </tr>
              </thead>
              <tbody>
                {roleRows.map(([roleName, stats]) => (
                  <tr key={roleName}>
                    <td data-label="Role" className="mono">
                      {roleName}
                    </td>
                    <td data-label="Runs" className="mono">
                      {stats.runs}
                    </td>
                    <td data-label="Succeeded" className="mono">
                      {stats.ok}
                    </td>
                    <td data-label="Failed" className="mono">
                      {stats.runs - stats.ok}
                    </td>
                    <td data-label="Avg duration" className="mono">
                      {formatDuration(stats.avgDurationMs)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : null}

      <Panel title="Recent runs">
        {ledgerSummary.recent.length === 0 ? (
          <EmptyState icon={Activity} title="No execution history">
            Delegation runs executed through MCP tools or the CLI will appear here.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Timestamp</th>
                  <th>Role</th>
                  <th>Target</th>
                  <th>Judge</th>
                  <th>Duration</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {ledgerSummary.recent.map((row, idx) => (
                  <tr key={`${row.ts}-${idx}`}>
                    <td data-label="Timestamp" className="mono muted">
                      {new Date(row.ts).toLocaleString()}
                    </td>
                    <td data-label="Role" className="mono">
                      {row.role}
                    </td>
                    <td data-label="Target" className="mono">
                      {row.runner} / {row.model ?? 'default'} ({row.variant ?? 'auto'})
                    </td>
                    <td data-label="Judge">
                      {row.judge ? (
                        <span className="tag">
                          {row.judge.rawScore} → {row.judge.effectiveScore}
                        </span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td data-label="Duration" className="mono">
                      {formatDuration(row.durationMs)}
                    </td>
                    <td data-label="Outcome">
                      {row.ok ? (
                        <StatusText tone="good">{row.fallbackUsed ? 'OK (fallback)' : 'OK'}</StatusText>
                      ) : row.rateLimited ? (
                        <StatusText tone="warn">Rate limited</StatusText>
                      ) : (
                        <StatusText tone="danger">{row.errorKind || 'Failed'}</StatusText>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
