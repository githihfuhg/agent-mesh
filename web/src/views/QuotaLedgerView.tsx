import React from 'react';
import { Activity, Check, CheckCircle2, Copy, RotateCcw } from 'lucide-react';
import type { LedgerSummary, QuotaEntry } from '../api/types';
import { Button, EmptyState, IconButton, Metric, Panel, StatusText, ViewHeader } from '../shared/ui/ui';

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
  quotaState,
  ledgerSummary,
  clearing,
  onClearQuota,
}: {
  quotaState: Record<string, QuotaEntry>;
  ledgerSummary: LedgerSummary;
  clearing: boolean;
  onClearQuota: (key?: string) => void;
}) {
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
