import React from 'react';
import { Check, Copy, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { fetchLiveRuns, fetchRunLog } from '../api/client';
import type {
  HarnessQuotaSnapshot,
  LedgerRow,
  LedgerSummary,
  LiveRunRecord,
  ManagedWorktreeEntry,
  ProfilesConfig,
  QuotaEntry,
  WorktreePolicyConfig,
} from '../api/types';
import { cx } from '../shared/lib/cn';
import {
  Button,
  Checkbox,
  EmptyState,
  FormField,
  IconButton,
  Section,
  StatusText,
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

function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(Math.round(count));
}

function rowTotalTokens(row: LedgerRow): number {
  const u = row.usage;
  if (!u) return 0;
  if (typeof u.totalTokens === 'number' && u.totalTokens > 0) return u.totalTokens;
  return (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.reasoningTokens ?? 0);
}

function formatResetShort(iso?: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `resets ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  }
  return `resets ${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

export function QuotaLedgerView({
  config,
  quotaState,
  ledgerSummary,
  harnessQuotas,
  loadingQuotas,
  onRefreshQuotas,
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
  harnessQuotas: HarnessQuotaSnapshot[];
  loadingQuotas: boolean;
  onRefreshQuotas: () => void;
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
  const [liveRuns, setLiveRuns] = React.useState<LiveRunRecord[]>([]);
  const [loadingLive, setLoadingLive] = React.useState(false);
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null);
  const [runLogTab, setRunLogTab] = React.useState<'result' | 'log'>('result');
  const [fullLogs, setFullLogs] = React.useState<Record<string, string>>({});

  const loadLive = React.useCallback(async () => {
    setLoadingLive(true);
    try {
      const res = await fetchLiveRuns();
      setLiveRuns(res.runs ?? []);
    } catch {
      // Non-fatal polling error.
    } finally {
      setLoadingLive(false);
    }
  }, []);

  React.useEffect(() => {
    void loadLive();
  }, [loadLive]);

  const hasRunningSubagent = liveRuns.some((r) => r.status === 'running');
  React.useEffect(() => {
    const id = window.setInterval(() => {
      void loadLive();
    }, hasRunningSubagent ? 1500 : 8000);
    return () => window.clearInterval(id);
  }, [hasRunningSubagent, loadLive]);

  const selectedRun = liveRuns.find((r) => r.id === selectedRunId) ?? null;

  const loadFullRunLog = async (id: string) => {
    try {
      const res = await fetchRunLog(id);
      setFullLogs((prev) => ({ ...prev, [id]: res.log }));
    } catch {
      // Non-fatal.
    }
  };

  const now = Date.now();
  const quotaEntries = Object.values(quotaState).filter(
    (e) => e.authError || e.cooldownUntil > now || e.failures > 0,
  );
  const roleRows = Object.entries(ledgerSummary.byRole);
  const runnerRows = Object.entries(ledgerSummary.byRunner ?? {});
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

  const totalTokens =
    ledgerSummary.totalTokens ||
    ledgerSummary.totalInputTokens + ledgerSummary.totalOutputTokens;

  const copyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1500);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <div className="view">
      {/* Live Subagent Runs */}
      <Section
        title="Live subagents"
        meta={
          hasRunningSubagent
            ? `${liveRuns.filter((r) => r.status === 'running').length} running`
            : liveRuns.length > 0
              ? String(liveRuns.length)
              : undefined
        }
        actions={
          <Button ghost icon={RefreshCw} loading={loadingLive} onClick={() => void loadLive()}>
            Refresh
          </Button>
        }
      >
        {liveRuns.length === 0 ? (
          <EmptyState title="No subagent runs recorded yet" />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Status</th>
                    <th>Role</th>
                    <th>Model</th>
                    <th>Task</th>
                    <th className="col-num">Time</th>
                    <th className="col-num">Tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {liveRuns.slice(0, 15).map((run) => {
                    const isSelected = run.id === selectedRunId;
                    const runTok =
                      run.usage?.totalTokens ??
                      (run.usage?.inputTokens ?? 0) +
                        (run.usage?.outputTokens ?? 0) +
                        (run.usage?.reasoningTokens ?? 0);
                    const elapsedMs =
                      run.status === 'running'
                        ? Math.max(0, now - Date.parse(run.startedAt))
                        : run.durationMs ?? 0;
                    return (
                      <tr
                        key={run.id}
                        onClick={() => {
                          setSelectedRunId(isSelected ? null : run.id);
                          setRunLogTab(run.status === 'running' ? 'log' : 'result');
                        }}
                        style={{
                          cursor: 'pointer',
                          background: isSelected ? 'var(--bg-subtle)' : undefined,
                        }}
                      >
                        <td className="col-nowrap">
                          <StatusText
                            tone={
                              run.status === 'running'
                                ? 'info'
                                : run.status === 'ok'
                                  ? 'good'
                                  : 'danger'
                            }
                          >
                            {run.status === 'running'
                              ? 'Running'
                              : run.status === 'ok'
                                ? 'Done'
                                : 'Failed'}
                          </StatusText>
                        </td>
                        <td className="col-nowrap">
                          <span className="tag">{run.role}</span>
                          {run.judge?.effectiveScore ? (
                            <span className="tag" style={{ marginLeft: 4 }}>
                              S{run.judge.effectiveScore}
                            </span>
                          ) : null}
                        </td>
                        <td className="col-nowrap mono" style={{ fontSize: 'var(--text-xs)' }}>
                          {run.runner}:{run.model?.replace(/^[^/]+\//, '') ?? 'default'}
                        </td>
                        <td
                          style={{
                            maxWidth: 320,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={run.task}
                        >
                          {run.task}
                        </td>
                        <td className="col-num mono">{formatDuration(elapsedMs)}</td>
                        <td className="col-num mono">{runTok > 0 ? formatTokens(runTok) : '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {selectedRun && (
              <div className="surface surface-pad" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-2)' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' }}>
                    <Button
                      ghost={runLogTab !== 'result'}
                      onClick={() => setRunLogTab('result')}
                    >
                      Result
                    </Button>
                    <Button
                      ghost={runLogTab !== 'log'}
                      onClick={() => setRunLogTab('log')}
                    >
                      Live log
                    </Button>
                    {runLogTab === 'log' && (
                      <Button ghost onClick={() => void loadFullRunLog(selectedRun.id)}>
                        Load full log
                      </Button>
                    )}
                  </div>
                  <span className="mono muted" style={{ fontSize: 'var(--text-xs)' }}>
                    {selectedRun.cwd}
                    {selectedRun.worktreeBranch ? ` · ${selectedRun.worktreeBranch}` : ''}
                  </span>
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    padding: 'var(--sp-3)',
                    background: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius-sm)',
                    fontSize: 'var(--text-xs)',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    maxHeight: 340,
                    overflow: 'auto',
                  }}
                >
                  {runLogTab === 'log'
                    ? fullLogs[selectedRun.id] ?? (selectedRun.logTail || 'Waiting for output…')
                    : selectedRun.resultPreview ||
                      selectedRun.error ||
                      (selectedRun.status === 'running' ? 'Still running…' : 'No output.')}
                </pre>
              </div>
            )}
          </div>
        )}
      </Section>

      {/* Harness Quotas */}
      <Section
        title="Harness quota"
        meta={harnessQuotas.length > 0 ? `${harnessQuotas.filter((h) => h.status === 'ok').length}/${harnessQuotas.length}` : undefined}
        actions={
          <Button ghost icon={RefreshCw} loading={loadingQuotas} onClick={onRefreshQuotas}>
            Refresh
          </Button>
        }
      >
        {loadingQuotas && harnessQuotas.length === 0 ? (
          <div className="surface-pad muted" style={{ fontSize: 'var(--text-xs)' }}>
            Loading harness quota…
          </div>
        ) : harnessQuotas.length === 0 ? (
          <EmptyState title="No harness quota data" />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Harness</th>
                  <th>Status</th>
                  <th>Quota &amp; usage</th>
                </tr>
              </thead>
              <tbody>
                {harnessQuotas.map((h) => (
                  <tr key={h.runner}>
                    <td className="col-nowrap">
                      <div className="flex items-center gap-1.5">
                        <span style={{ color: 'var(--fg-strong)', fontWeight: 500 }}>{h.runner}</span>
                        {h.plan ? <span className="tag">{h.plan}</span> : null}
                      </div>
                    </td>
                    <td className="col-nowrap">
                      {h.status === 'ok' ? (
                        <StatusText tone="good">OK</StatusText>
                      ) : h.status === 'not_installed' ? (
                        <StatusText tone="muted">Not installed</StatusText>
                      ) : h.status === 'error' ? (
                        <StatusText tone="danger">Error</StatusText>
                      ) : (
                        <StatusText tone="muted">Unavailable</StatusText>
                      )}
                    </td>
                    <td className="col-expand">
                      {h.buckets.length > 0 || h.usageWindow ? (
                        <div className="flex flex-col gap-2">
                          {h.buckets.length > 0 && (
                            <div className="quota-meter-list">
                              {h.buckets.map((b) => {
                                const fillTone =
                                  b.remainingPct <= 10
                                    ? 'is-danger'
                                    : b.remainingPct <= 25
                                      ? 'is-warn'
                                      : undefined;
                                const resetLabel = formatResetShort(b.resetAt);
                                return (
                                  <div key={b.id} className="quota-meter-row">
                                    <span style={{ color: 'var(--fg)' }}>
                                      {b.group !== h.runner && b.group.toLowerCase() !== h.runner
                                        ? `${b.group} (${b.label})`
                                        : b.label}
                                    </span>
                                    <div className="quota-bar" aria-hidden="true">
                                      <div
                                        className={cx('quota-bar-fill', fillTone)}
                                        style={{ width: `${Math.max(0, Math.min(100, b.remainingPct))}%` }}
                                      />
                                    </div>
                                    <span className="mono tabular-nums" style={{ textAlign: 'right', color: 'var(--fg-strong)' }}>
                                      {Math.round(b.remainingPct)}%
                                    </span>
                                    <span className="muted" style={{ fontSize: 'var(--text-xs)' }}>
                                      {resetLabel}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                          {h.usageWindow && (
                            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                              <span
                                className="mono tabular-nums"
                                style={{
                                  color: h.buckets.length > 0 ? 'var(--fg-muted)' : 'var(--fg-strong)',
                                  fontWeight: h.buckets.length > 0 ? 400 : 500,
                                  fontSize: h.buckets.length > 0 ? 'var(--text-xs)' : undefined,
                                }}
                              >
                                {formatTokens(h.usageWindow.totalTokens)} tokens
                              </span>
                              <span className="mono muted tabular-nums" style={{ fontSize: 'var(--text-xs)' }}>
                                {formatTokens(h.usageWindow.inputTokens)} in / {formatTokens(h.usageWindow.outputTokens)} out
                                {h.usageWindow.cacheReadTokens > 0
                                  ? ` / ${formatTokens(h.usageWindow.cacheReadTokens)} cache`
                                  : ''}
                              </span>
                              <span className="muted" style={{ fontSize: 'var(--text-xs)' }}>
                                {h.detail}
                              </span>
                            </div>
                          )}
                        </div>
                      ) : (
                        <span className="muted">{h.detail}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      {/* Runs & Tokens */}
      <div className="section-block">
        <div className="section-head">
          <div className="section-heading">
            <h2 className="section-title">Runs &amp; tokens</h2>
            <span className="section-meta">{ledgerSummary.totalRuns}</span>
          </div>
        </div>

        <div className="stat-strip">
          <div className="stat-cell">
            <span className="stat-label">Runs</span>
            <span className="stat-value">{ledgerSummary.totalRuns}</span>
            <span className="stat-sub">
              {successRate} ok{ledgerSummary.failCount > 0 ? `, ${ledgerSummary.failCount} failed` : ''}
            </span>
          </div>
          <div className="stat-cell">
            <span className="stat-label">Total tokens</span>
            <span className="stat-value">{totalTokens > 0 ? formatTokens(totalTokens) : '—'}</span>
            {totalTokens > 0 ? (
              <span className="stat-sub mono">
                {formatTokens(ledgerSummary.totalInputTokens)} in / {formatTokens(ledgerSummary.totalOutputTokens)} out
              </span>
            ) : null}
          </div>
          <div className="stat-cell">
            <span className="stat-label">Fallbacks</span>
            <span className="stat-value">{ledgerSummary.fallbackCount}</span>
            {ledgerSummary.rateLimitedCount > 0 ? (
              <span className="stat-sub">{ledgerSummary.rateLimitedCount} rate-limited</span>
            ) : null}
          </div>
          <div className="stat-cell">
            <span className="stat-label">Avg duration</span>
            <span className="stat-value">
              {ledgerSummary.totalRuns > 0 ? formatDuration(overallAvgDurationMs) : '—'}
            </span>
            {ledgerSummary.totalCostUsd > 0 ? (
              <span className="stat-sub mono">${ledgerSummary.totalCostUsd.toFixed(4)}</span>
            ) : null}
          </div>
        </div>

        {roleRows.length > 0 ? (
          <div className="surface">
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Role</th>
                    <th>Runs</th>
                    <th>Succeeded</th>
                    <th>Tokens</th>
                    <th>Avg duration</th>
                  </tr>
                </thead>
                <tbody>
                  {roleRows.map(([roleName, stats]) => (
                    <tr key={roleName}>
                      <td className="mono">{roleName}</td>
                      <td className="mono tabular-nums">{stats.runs}</td>
                      <td className="mono tabular-nums">{stats.ok}</td>
                      <td className="mono tabular-nums">
                        {stats.totalTokens > 0 ? (
                          <span title={`${stats.inputTokens.toLocaleString()} in / ${stats.outputTokens.toLocaleString()} out`}>
                            {formatTokens(stats.totalTokens)}{' '}
                            <span className="muted" style={{ fontSize: 'var(--text-xs)' }}>
                              ({formatTokens(stats.inputTokens)} / {formatTokens(stats.outputTokens)})
                            </span>
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="mono tabular-nums">{formatDuration(stats.avgDurationMs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}

        {runnerRows.length > 0 ? (
          <div className="surface">
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Harness (agent-mesh)</th>
                    <th>Runs</th>
                    <th>Input</th>
                    <th>Output</th>
                    <th>Total tokens</th>
                  </tr>
                </thead>
                <tbody>
                  {runnerRows.map(([runnerName, stats]) => (
                    <tr key={runnerName}>
                      <td className="mono">{runnerName}</td>
                      <td className="mono tabular-nums">{stats.runs}</td>
                      <td className="mono tabular-nums">{stats.inputTokens > 0 ? formatTokens(stats.inputTokens) : '—'}</td>
                      <td className="mono tabular-nums">{stats.outputTokens > 0 ? formatTokens(stats.outputTokens) : '—'}</td>
                      <td className="mono tabular-nums" style={{ color: 'var(--fg-strong)', fontWeight: 500 }}>
                        {stats.totalTokens > 0 ? formatTokens(stats.totalTokens) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : null}

        <div className="surface">
          {ledgerSummary.recent.length === 0 ? (
            <EmptyState title="No runs recorded yet" />
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Role</th>
                    <th>Task</th>
                    <th>Target</th>
                    <th>Tokens</th>
                    <th>Duration</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {ledgerSummary.recent.map((row, idx) => {
                    const tok = rowTotalTokens(row);
                    const inTok = row.usage?.inputTokens ?? 0;
                    const outTok = row.usage?.outputTokens ?? 0;
                    return (
                      <tr key={`${row.ts}-${idx}`}>
                        <td className="mono muted tabular-nums col-nowrap" style={{ fontSize: 'var(--text-xs)' }}>
                          {new Date(row.ts).toLocaleString()}
                        </td>
                        <td className="mono col-nowrap">{row.role}</td>
                        <td className="col-expand" style={{ maxWidth: '280px' }}>
                          {row.task ? (
                            <span
                              title={row.task}
                              style={{
                                display: 'block',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {row.task}
                            </span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td className="mono col-nowrap" style={{ fontSize: 'var(--text-xs)' }}>
                          {row.runner} / {row.model ?? 'default'}
                          {row.variant ? `#${row.variant}` : ''}
                        </td>
                        <td className="mono tabular-nums col-nowrap">
                          {tok > 0 ? (
                            <span title={`${inTok.toLocaleString()} in / ${outTok.toLocaleString()} out`}>
                              {formatTokens(tok)}
                            </span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td className="mono tabular-nums col-nowrap">{formatDuration(row.durationMs)}</td>
                        <td className="col-nowrap">
                          {row.ok ? (
                            <StatusText tone="good">{row.fallbackUsed ? 'OK (fallback)' : 'OK'}</StatusText>
                          ) : row.rateLimited ? (
                            <StatusText tone="warn">Rate limited</StatusText>
                          ) : (
                            <StatusText tone="danger">{row.errorKind || 'Failed'}</StatusText>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Cooldowns & locks */}
      <Section
        title="Cooldowns & locks"
        meta={quotaEntries.length}
        actions={
          quotaEntries.length > 0 ? (
            <Button loading={clearing} onClick={() => onClearQuota()}>
              Clear all
            </Button>
          ) : null
        }
      >
        {quotaEntries.length === 0 ? (
          <EmptyState title="No active blocks" />
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Target</th>
                  <th>State</th>
                  <th>Failures</th>
                  <th>Remaining / Fix</th>
                  <th>Last error</th>
                  <th className="table-actions-head">Actions</th>
                </tr>
              </thead>
              <tbody>
                {quotaEntries.map((entry) => {
                  const isCooldown = entry.cooldownUntil > now;
                  return (
                    <tr key={entry.key}>
                      <td className="mono col-nowrap">{entry.key}</td>
                      <td className="col-nowrap">
                        {entry.authError ? (
                          <StatusText tone="danger">Auth error</StatusText>
                        ) : isCooldown ? (
                          <StatusText tone="warn">Cooldown</StatusText>
                        ) : (
                          <StatusText tone="muted">Recovered</StatusText>
                        )}
                      </td>
                      <td className="mono tabular-nums col-nowrap">{entry.failures}</td>
                      <td className="col-nowrap">
                        {entry.authFixCommand ? (
                          <div className="flex items-center gap-1 flex-wrap">
                            <code className="tag">{entry.authFixCommand}</code>
                            <IconButton
                              ghost
                              icon={copiedKey === entry.key ? Check : Copy}
                              aria-label="Copy fix command"
                              onClick={() => copyText(entry.key, entry.authFixCommand!)}
                            />
                          </div>
                        ) : isCooldown ? (
                          <span className="mono tabular-nums">{formatRemaining(entry.cooldownUntil, now)}</span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="muted wrap">{entry.lastError || '—'}</td>
                      <td>
                        <div className="table-actions">
                          <IconButton
                            ghost
                            icon={RotateCcw}
                            aria-label={`Clear ${entry.key}`}
                            title="Clear"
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
      </Section>

      {/* Worktrees */}
      <Section
        title="Worktrees"
        meta={worktrees.length}
        actions={
          worktrees.length > 0 ? (
            <>
              <Button
                loading={cleaningWorktrees}
                onClick={() => onCleanWorktrees({ deleteBranches: false })}
              >
                Clean all
              </Button>
              <Button
                danger
                loading={cleaningWorktrees}
                onClick={() => onCleanWorktrees({ deleteBranches: true })}
              >
                Clean + branches
              </Button>
            </>
          ) : null
        }
      >
        <div
          className="surface-pad flex flex-wrap items-end justify-between gap-4"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
            <Checkbox
              checked={worktreePolicy.alwaysCleanupDirectory}
              onCheckedChange={(checked) =>
                updateWorktreePolicy((w) => ({ ...w, alwaysCleanupDirectory: checked }))
              }
            >
              Auto-delete directory after run
            </Checkbox>

            <Checkbox
              checked={worktreePolicy.deleteEmptyBranch}
              onCheckedChange={(checked) =>
                updateWorktreePolicy((w) => ({ ...w, deleteEmptyBranch: checked }))
              }
            >
              Delete empty branch
            </Checkbox>
          </div>

          <div style={{ width: '160px' }}>
            <FormField id="wt-stale-hours" label="Prune stale (hours)">
              <input
                id="wt-stale-hours"
                type="number"
                className="mono"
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
          <EmptyState title="No active worktrees" />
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
                    <td className="mono col-nowrap">{wt.name}</td>
                    <td className="mono col-expand wrap">{wt.branch ?? '—'}</td>
                    <td className="col-nowrap">
                      {wt.orphaned ? (
                        <StatusText tone="warn">Orphaned</StatusText>
                      ) : (
                        <StatusText tone="info">Active</StatusText>
                      )}
                    </td>
                    <td className="mono tabular-nums col-nowrap">{formatBytes(wt.sizeBytes)}</td>
                    <td className="mono tabular-nums col-nowrap">{formatAge(wt.ageMs)}</td>
                    <td className="col-nowrap">
                      <div className="table-actions">
                        <IconButton
                          ghost
                          danger
                          icon={Trash2}
                          aria-label={`Remove ${wt.name}`}
                          title="Remove"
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
      </Section>
    </div>
  );
}
