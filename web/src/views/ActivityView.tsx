import React from 'react';
import { RefreshCw, Trash2, X } from 'lucide-react';
import { fetchLiveRuns, fetchRunLog } from '../api/client';
import type {
  LedgerSummary,
  LiveRunRecord,
  ManagedWorktreeEntry,
  ProfilesConfig,
  WorktreePolicyConfig,
} from '../api/types';
import { cx } from '../shared/lib/cn';
import {
  computeOutputSpeed,
  formatAge,
  formatBytes,
  formatCacheShare,
  formatDisplayPath,
  formatDuration,
  formatOutputSpeed,
  formatOutputSpeedTooltip,
  formatShortModel,
  formatShortTime,
  formatStatsTooltip,
  formatTokens,
  formatUsageTooltip,
  normalizeRunUsage,
} from '../shared/lib/format';
import {
  Button,
  Checkbox,
  EmptyState,
  IconButton,
  Section,
  SegmentedControl,
  StatusText,
} from '../shared/ui/ui';

type RunsTab = 'live' | 'history' | 'breakdown';

function RunSpeedCell({
  outputTokens,
  generationMs,
  durationMs,
}: {
  outputTokens: number;
  generationMs?: number;
  durationMs?: number;
}) {
  const usage = { outputTokens, generationMs };
  const speed = computeOutputSpeed(usage, durationMs);
  return (
    <td
      className="col-num mono tabular-nums col-nowrap"
      title={formatOutputSpeedTooltip(usage, durationMs)}
    >
      {formatOutputSpeed(speed) || '—'}
    </td>
  );
}

export function ActivityView({
  config,
  ledgerSummary,
  worktrees,
  cleaningWorktrees,
  onCleanWorktrees,
  onUpdateConfig,
}: {
  config: ProfilesConfig;
  ledgerSummary: LedgerSummary;
  worktrees: ManagedWorktreeEntry[];
  cleaningWorktrees: boolean;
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

  const [runsTab, setRunsTab] = React.useState<RunsTab>('live');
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

  const runningCount = liveRuns.filter((r) => r.status === 'running').length;
  const hasRunningSubagent = runningCount > 0;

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
  const roleRows = Object.entries(ledgerSummary.byRole);
  const runnerRows = Object.entries(ledgerSummary.byRunner ?? {});
  const modelRows = React.useMemo(
    () =>
      Object.values(ledgerSummary.byModel ?? {}).sort(
        (a, b) => b.runs - a.runs || (b.avgOutputTokPerSec ?? 0) - (a.avgOutputTokPerSec ?? 0),
      ),
    [ledgerSummary.byModel],
  );
  const successRate =
    ledgerSummary.totalRuns > 0
      ? `${Math.round((ledgerSummary.successCount / ledgerSummary.totalRuns) * 100)}%`
      : null;
  const weightedDurationTotal = roleRows.reduce(
    (sum, [, stats]) => sum + stats.runs * stats.avgDurationMs,
    0,
  );
  const overallAvgDurationMs =
    ledgerSummary.totalRuns > 0 ? weightedDurationTotal / ledgerSummary.totalRuns : 0;

  const totalTokens =
    ledgerSummary.totalTokens ||
    ledgerSummary.totalInputTokens + ledgerSummary.totalOutputTokens;
  const totalCacheShare = formatCacheShare(
    ledgerSummary.totalCacheReadTokens,
    ledgerSummary.totalInputTokens,
  );
  const totalTokensTooltip =
    totalTokens > 0
      ? formatStatsTooltip({
          inputTokens: ledgerSummary.totalInputTokens,
          outputTokens: ledgerSummary.totalOutputTokens,
          cacheReadTokens: ledgerSummary.totalCacheReadTokens,
          cacheWriteTokens: ledgerSummary.totalCacheWriteTokens,
          reasoningTokens: ledgerSummary.totalReasoningTokens,
        })
      : undefined;

  return (
    <div className="view view-compact">
      <div className="stat-strip is-compact">
        <div className="stat-cell">
          <span className="stat-label">Runs</span>
          <span className="stat-value">{ledgerSummary.totalRuns}</span>
          {successRate ? (
            <span className="stat-sub">
              {successRate} ok
              {ledgerSummary.failCount > 0 ? `, ${ledgerSummary.failCount} failed` : ''}
            </span>
          ) : null}
        </div>
        <div className="stat-cell" title={totalTokensTooltip}>
          <span className="stat-label">Tokens</span>
          <span className="stat-value">{totalTokens > 0 ? formatTokens(totalTokens) : '—'}</span>
          {totalTokens > 0 ? (
            <span className="stat-sub mono">
              {formatTokens(ledgerSummary.totalInputTokens)} in /{' '}
              {formatTokens(ledgerSummary.totalOutputTokens)} out
              {totalCacheShare ? ` · ${totalCacheShare}` : ''}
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

      <section className="section-block">
        <div className="section-head">
          <div className="section-heading">
            <h2 className="section-title">Runs</h2>
            {runningCount > 0 ? (
              <StatusText tone="info">{runningCount} running</StatusText>
            ) : null}
          </div>
          <div className="action-row">
            <SegmentedControl
              value={runsTab}
              onValueChange={(next) => setRunsTab(next as RunsTab)}
              options={[
                {
                  value: 'live',
                  label:
                    liveRuns.length > 0 ? (
                      <span className="seg-label">
                        Live <span className="seg-count">{liveRuns.length}</span>
                      </span>
                    ) : (
                      'Live'
                    ),
                },
                {
                  value: 'history',
                  label:
                    ledgerSummary.recent.length > 0 ? (
                      <span className="seg-label">
                        History <span className="seg-count">{ledgerSummary.recent.length}</span>
                      </span>
                    ) : (
                      'History'
                    ),
                },
                {
                  value: 'breakdown',
                  label: 'Breakdown',
                },
              ]}
            />
            {runsTab === 'live' ? (
              <IconButton
                ghost
                icon={RefreshCw}
                loading={loadingLive}
                aria-label="Refresh live runs"
                title="Refresh"
                onClick={() => void loadLive()}
              />
            ) : null}
          </div>
        </div>

        {runsTab === 'live' ? (
          <div className="surface">
            {liveRuns.length === 0 ? (
              <EmptyState compact title="No live subagent runs yet" />
            ) : (
              <>
                <div className="table-wrap">
                  <table className="data-table is-compact">
                    <thead>
                      <tr>
                        <th>Status</th>
                        <th>Role</th>
                        <th>Model</th>
                        <th>Task</th>
                        <th className="col-num">Duration</th>
                        <th className="col-num">Speed</th>
                        <th className="col-num">Tokens</th>
                      </tr>
                    </thead>
                    <tbody>
                      {liveRuns.slice(0, 15).map((run) => {
                        const isSelected = run.id === selectedRunId;
                        const normUsage = normalizeRunUsage(run.usage, run.runner);
                        const runTok = normUsage.totalTokens;
                        const runCacheShare = formatCacheShare(
                          normUsage.cacheReadTokens,
                          normUsage.inputTokens,
                        );
                        const elapsedMs =
                          run.status === 'running'
                            ? Math.max(0, now - Date.parse(run.startedAt))
                            : run.durationMs ?? 0;
                        return (
                          <tr
                            key={run.id}
                            className={cx('row-clickable', isSelected && 'is-selected')}
                            onClick={() => {
                              setSelectedRunId(isSelected ? null : run.id);
                              setRunLogTab(run.status === 'running' ? 'log' : 'result');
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
                              <span className="role-cell">
                                <span className="mono">{run.role}</span>
                                {run.judge?.effectiveScore ? (
                                  <span className="tag">S{run.judge.effectiveScore}</span>
                                ) : null}
                              </span>
                            </td>
                            <td className="col-nowrap mono cell-xs">
                              {formatShortModel(run.runner, run.model)}
                            </td>
                            <td className="col-expand cell-task" title={run.task}>
                              <span className="cell-ellipsis">{run.task}</span>
                            </td>
                            <td className="col-num mono tabular-nums col-nowrap">
                              {formatDuration(elapsedMs)}
                            </td>
                            <RunSpeedCell
                              outputTokens={normUsage.outputTokens}
                              generationMs={run.usage?.generationMs}
                              durationMs={run.status === 'running' ? undefined : run.durationMs}
                            />
                            <td className="col-num mono tabular-nums col-nowrap">
                              {runTok > 0 ? (
                                <span title={formatUsageTooltip(run.usage, run.runner)}>
                                  {formatTokens(runTok)}
                                  {runCacheShare ? (
                                    <span className="muted cell-xs"> ({runCacheShare})</span>
                                  ) : null}
                                </span>
                              ) : (
                                '—'
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {selectedRun ? (
                  <div className="run-detail">
                    <div className="run-detail-head">
                      <div className="action-row">
                        <SegmentedControl
                          value={runLogTab}
                          onValueChange={(next) => setRunLogTab(next as 'result' | 'log')}
                          options={[
                            { value: 'result', label: 'Result' },
                            { value: 'log', label: 'Log' },
                          ]}
                        />
                        {runLogTab === 'log' ? (
                          <Button ghost onClick={() => void loadFullRunLog(selectedRun.id)}>
                            Full log
                          </Button>
                        ) : null}
                      </div>
                      <div className="run-detail-meta">
                        <span className="run-detail-path mono muted" title={selectedRun.cwd}>
                          {formatDisplayPath(selectedRun.cwd)}
                        </span>
                        {selectedRun.worktreeBranch ? (
                          <span className="tag">{selectedRun.worktreeBranch}</span>
                        ) : null}
                        <IconButton
                          ghost
                          icon={X}
                          aria-label="Close run details"
                          onClick={() => setSelectedRunId(null)}
                        />
                      </div>
                    </div>
                    <pre className="run-detail-pre mono">
                      {runLogTab === 'log'
                        ? fullLogs[selectedRun.id] ?? (selectedRun.logTail || 'Waiting for output…')
                        : selectedRun.resultPreview ||
                          selectedRun.error ||
                          (selectedRun.status === 'running' ? 'Still running…' : 'No output.')}
                    </pre>
                  </div>
                ) : null}
              </>
            )}
          </div>
        ) : runsTab === 'history' ? (
          <div className="surface">
            {ledgerSummary.recent.length === 0 ? (
              <EmptyState compact title="No runs recorded yet" />
            ) : (
              <div className="table-wrap">
                <table className="data-table is-compact">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Role</th>
                      <th>Task</th>
                      <th>Target</th>
                      <th className="col-num">Tokens</th>
                      <th className="col-num">Speed</th>
                      <th className="col-num">Duration</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ledgerSummary.recent.map((row, idx) => {
                      const normUsage = normalizeRunUsage(row.usage, row.runner);
                      const tok = normUsage.totalTokens;
                      const cacheShare = formatCacheShare(
                        normUsage.cacheReadTokens,
                        normUsage.inputTokens,
                      );
                      return (
                        <tr key={`${row.ts}-${idx}`}>
                          <td
                            className="mono muted tabular-nums col-nowrap cell-xs"
                            title={new Date(row.ts).toLocaleString()}
                          >
                            {formatShortTime(row.ts)}
                          </td>
                          <td className="mono col-nowrap">{row.role}</td>
                          <td className="col-expand cell-task">
                            {row.task ? (
                              <span className="cell-ellipsis" title={row.task}>
                                {row.task}
                              </span>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                          <td className="mono col-nowrap cell-xs">
                            {formatShortModel(row.runner, row.model, row.variant)}
                          </td>
                          <td className="col-num mono tabular-nums col-nowrap">
                            {tok > 0 ? (
                              <span title={formatUsageTooltip(row.usage, row.runner)}>
                                {formatTokens(tok)}
                                {cacheShare ? (
                                  <span className="muted cell-xs"> ({cacheShare})</span>
                                ) : null}
                              </span>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                          <RunSpeedCell
                            outputTokens={normUsage.outputTokens}
                            generationMs={row.usage?.generationMs}
                            durationMs={row.durationMs}
                          />
                          <td className="col-num mono tabular-nums col-nowrap">
                            {formatDuration(row.durationMs)}
                          </td>
                          <td className="col-nowrap">
                            {row.ok ? (
                              <StatusText tone="good">
                                {row.fallbackUsed ? 'Fallback' : 'OK'}
                              </StatusText>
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
        ) : modelRows.length === 0 && roleRows.length === 0 && runnerRows.length === 0 ? (
          <div className="surface">
            <EmptyState compact title="No usage breakdown yet" />
          </div>
        ) : (
          <div className="breakdown-grid">
            {modelRows.length > 0 ? (
              <div className="surface col-span-full">
                <div className="table-wrap">
                  <table className="data-table is-compact">
                    <caption className="section-title px-3 py-2 text-start">By Model</caption>
                    <thead>
                      <tr>
                        <th>Model</th>
                        <th className="col-num">Runs</th>
                        <th className="col-num">OK</th>
                        <th className="col-num">Speed</th>
                        <th className="col-num">Tokens</th>
                        <th className="col-num">Cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {modelRows.map((m) => {
                        const speed = formatOutputSpeed(m.avgOutputTokPerSec);
                        const basis = m.speedSource === 'generation' ? 'model gen time' : 'wall time';
                        const count = `${m.speedRuns} ${m.speedRuns === 1 ? 'run' : 'runs'}`;
                        return (
                          <tr key={m.key}>
                            <td className="mono col-nowrap" title={m.key}>
                              {formatShortModel(m.runner, m.model, m.variant)}
                            </td>
                            <td className="col-num mono tabular-nums col-nowrap">{m.runs}</td>
                            <td className="col-num mono tabular-nums col-nowrap">
                              {m.runs > 0 ? `${Math.round((m.ok / m.runs) * 100)}%` : '—'}
                            </td>
                            <td
                              className="col-num mono tabular-nums col-nowrap"
                              title={speed ? `${count} (${basis})` : undefined}
                            >
                              {speed || '—'}
                            </td>
                            <td
                              className="col-num mono tabular-nums col-nowrap"
                              title={m.totalTokens > 0 ? formatStatsTooltip(m) : undefined}
                            >
                              {m.totalTokens > 0 ? formatTokens(m.totalTokens) : '—'}
                            </td>
                            <td className="col-num mono tabular-nums col-nowrap">
                              {m.costUsd > 0 ? `$${m.costUsd.toFixed(4)}` : '—'}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}

            {roleRows.length > 0 ? (
              <div className="surface">
                <div className="table-wrap">
                  <table className="data-table is-compact">
                    <thead>
                      <tr>
                        <th>Role</th>
                        <th className="col-num">Runs</th>
                        <th className="col-num">OK</th>
                        <th className="col-num">Tokens</th>
                        <th className="col-num">Avg</th>
                      </tr>
                    </thead>
                    <tbody>
                      {roleRows.map(([roleName, stats]) => (
                        <tr key={roleName}>
                          <td className="mono col-nowrap">{roleName}</td>
                          <td className="col-num mono tabular-nums col-nowrap">{stats.runs}</td>
                          <td className="col-num mono tabular-nums col-nowrap">{stats.ok}</td>
                          <td className="col-num mono tabular-nums col-nowrap">
                            {stats.totalTokens > 0 ? (
                              <span title={formatStatsTooltip(stats)}>
                                {formatTokens(stats.totalTokens)}
                              </span>
                            ) : (
                              <span className="muted">—</span>
                            )}
                          </td>
                          <td className="col-num mono tabular-nums col-nowrap">
                            {formatDuration(stats.avgDurationMs)}
                          </td>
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
                  <table className="data-table is-compact">
                    <thead>
                      <tr>
                        <th>Harness</th>
                        <th className="col-num">Runs</th>
                        <th className="col-num">In / Out</th>
                        <th className="col-num">Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {runnerRows.map(([runnerName, stats]) => (
                        <tr key={runnerName}>
                          <td className="mono col-nowrap">{runnerName}</td>
                          <td className="col-num mono tabular-nums col-nowrap">{stats.runs}</td>
                          <td
                            className="col-num mono muted tabular-nums col-nowrap cell-xs"
                            title={stats.totalTokens > 0 ? formatStatsTooltip(stats) : undefined}
                          >
                            {stats.totalTokens > 0
                              ? `${formatTokens(stats.inputTokens)} / ${formatTokens(stats.outputTokens)}`
                              : '—'}
                          </td>
                          <td
                            className="col-num mono tabular-nums col-nowrap cell-strong"
                            title={stats.totalTokens > 0 ? formatStatsTooltip(stats) : undefined}
                          >
                            {stats.totalTokens > 0 ? formatTokens(stats.totalTokens) : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </section>

      <Section
        title="Worktrees"
        meta={worktrees.length > 0 ? worktrees.length : undefined}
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
        <div className="worktree-policy-bar">
          <div className="worktree-policy-checks">
            <Checkbox
              checked={worktreePolicy.alwaysCleanupDirectory}
              onCheckedChange={(checked) =>
                updateWorktreePolicy((w) => ({ ...w, alwaysCleanupDirectory: checked }))
              }
            >
              Auto-delete directory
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

          <div className="inline-number-field">
            <label htmlFor="wt-stale-hours">Prune stale</label>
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
            <span className="muted">h</span>
          </div>
        </div>

        {worktrees.length === 0 ? (
          <EmptyState compact title="No active worktrees" />
        ) : (
          <div className="table-wrap">
            <table className="data-table is-compact">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Branch</th>
                  <th>Status</th>
                  <th className="col-num">Size</th>
                  <th className="col-num">Age</th>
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
                    <td className="col-num mono tabular-nums col-nowrap">
                      {formatBytes(wt.sizeBytes)}
                    </td>
                    <td className="col-num mono tabular-nums col-nowrap">
                      {formatAge(wt.ageMs)}
                    </td>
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
