import React from 'react';
import { Check, Copy, RefreshCw, RotateCcw } from 'lucide-react';
import type { HarnessQuotaSnapshot, QuotaBudgetSnapshot, QuotaEntry } from '../api/types';
import { cx } from '../shared/lib/cn';
import { formatRemaining, formatResetShort, formatTokens } from '../shared/lib/format';
import { Button, EmptyState, IconButton, Section, StatusText } from '../shared/ui/ui';

export function QuotaView({
  quotaState,
  harnessQuotas,
  quotaBudget,
  loadingQuotas,
  clearing,
  onRefreshQuotas,
  onClearQuota,
}: {
  quotaState: Record<string, QuotaEntry>;
  harnessQuotas: HarnessQuotaSnapshot[];
  quotaBudget?: QuotaBudgetSnapshot;
  loadingQuotas: boolean;
  clearing: boolean;
  onRefreshQuotas: () => void;
  onClearQuota: (key?: string) => void;
}) {
  const poolBudgets = quotaBudget ? Object.values(quotaBudget.pools) : [];
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);

  const now = Date.now();
  const quotaEntries = Object.values(quotaState).filter(
    (e) => e.authError || e.cooldownUntil > now || e.failures > 0,
  );

  const activeHarnesses = harnessQuotas.filter(
    (h) => h.buckets.length > 0 || Boolean(h.usageWindow),
  );
  const inactiveHarnesses = harnessQuotas.filter(
    (h) => h.buckets.length === 0 && !h.usageWindow,
  );
  const okCount = harnessQuotas.filter((h) => h.status === 'ok').length;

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
      <section className="section-block">
        <div className="section-head">
          <div className="section-heading">
            <h2 className="section-title">Harness quota</h2>
            {harnessQuotas.length > 0 ? (
              <span className="section-meta">
                {okCount}/{harnessQuotas.length}
              </span>
            ) : null}
          </div>
          <div className="action-row">
            <Button ghost icon={RefreshCw} loading={loadingQuotas} onClick={onRefreshQuotas}>
              Refresh
            </Button>
          </div>
        </div>

        {loadingQuotas && harnessQuotas.length === 0 ? (
          <div className="surface">
            <div className="empty-state is-compact">
              <p className="empty-state-copy">Loading harness quota…</p>
            </div>
          </div>
        ) : harnessQuotas.length === 0 ? (
          <div className="surface">
            <EmptyState compact title="No harness quota data" />
          </div>
        ) : (
          <div className="quota-sections">
            {activeHarnesses.length > 0 ? (
              <div className="quota-grid">
                {activeHarnesses.map((h) => (
                  <article key={h.runner} className="quota-card">
                    <div className="quota-card-head">
                      <div className="quota-card-title">
                        <span className="quota-card-name">{h.runner}</span>
                        {h.plan ? <span className="tag">{h.plan}</span> : null}
                      </div>
                      {h.status === 'error' ? (
                        <StatusText tone="danger">Error</StatusText>
                      ) : h.usageWindow?.label && h.buckets.length === 0 ? (
                        <span className="quota-card-window">{h.usageWindow.label}</span>
                      ) : null}
                    </div>

                    {h.buckets.length > 0 ? (
                      <div className="quota-bucket-list">
                        {h.buckets.map((b) => {
                          const pct = Math.max(0, Math.min(100, b.remainingPct));
                          const fillTone =
                            pct <= 10 ? 'is-danger' : pct <= 25 ? 'is-warn' : undefined;
                          const resetLabel = formatResetShort(b.resetAt);
                          const label =
                            b.group !== h.runner && b.group.toLowerCase() !== h.runner
                              ? `${b.group} (${b.label})`
                              : b.label;
                          return (
                            <div key={b.id} className="quota-bucket">
                              <div className="quota-bucket-head">
                                <span className="quota-bucket-label">{label}</span>
                                <span className="quota-bucket-meta">
                                  {resetLabel ? (
                                    <span className="quota-bucket-reset" title={b.resetAt}>
                                      {resetLabel}
                                    </span>
                                  ) : null}
                                  <span className="quota-bucket-pct mono tabular-nums">
                                    {Math.round(pct)}%
                                  </span>
                                </span>
                              </div>
                              <div className="quota-bar" aria-hidden="true">
                                <div
                                  className={cx('quota-bar-fill', fillTone)}
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : null}

                    {h.usageWindow ? (
                      <div
                        className={cx(
                          'quota-usage-foot',
                          h.buckets.length > 0 && 'has-divider',
                        )}
                      >
                        <span className="quota-usage-total mono tabular-nums">
                          {formatTokens(h.usageWindow.totalTokens)} tokens
                          {h.buckets.length > 0 && h.usageWindow.label ? (
                            <span className="quota-usage-window"> ({h.usageWindow.label})</span>
                          ) : null}
                        </span>
                        <span className="quota-usage-io mono muted tabular-nums">
                          {formatTokens(h.usageWindow.inputTokens)} in /{' '}
                          {formatTokens(h.usageWindow.outputTokens)} out
                          {h.usageWindow.reasoningTokens > 0
                            ? ` / ${formatTokens(h.usageWindow.reasoningTokens)} reasoning`
                            : ''}
                          {h.usageWindow.cacheReadTokens > 0
                            ? ` / ${formatTokens(h.usageWindow.cacheReadTokens)} cache`
                            : ''}
                          {h.usageWindow.cacheWriteTokens && h.usageWindow.cacheWriteTokens > 0
                            ? ` / ${formatTokens(h.usageWindow.cacheWriteTokens)} cache write`
                            : ''}
                        </span>
                      </div>
                    ) : null}
                  </article>
                ))}
              </div>
            ) : null}

            {inactiveHarnesses.length > 0 ? (
              <div className="surface">
                <div className="quota-inactive-list">
                  {inactiveHarnesses.map((h) => (
                    <div key={h.runner} className="quota-inactive-row">
                      <span className="quota-inactive-name">{h.runner}</span>
                      <span className="quota-inactive-status">
                        {h.status === 'error' ? (
                          <StatusText tone="danger">Error</StatusText>
                        ) : h.status === 'not_installed' ? (
                          <span className="muted">Not installed</span>
                        ) : (
                          <span className="muted">Unavailable</span>
                        )}
                      </span>
                      <span className="quota-inactive-detail muted">{h.detail}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        )}
      </section>

      {poolBudgets.length > 0 ? (
        <Section title="Concurrency & burn-rate budget" meta={poolBudgets.length}>
          <div className="surface">
            <table className="table">
              <thead>
                <tr>
                  <th>Pool</th>
                  <th>Remaining</th>
                  <th>Burn rate</th>
                  <th>Reset / TTE</th>
                  <th>Slots</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {poolBudgets.map((p) => {
                  const tone =
                    p.state === 'auth_error' || p.state === 'exhausted' || p.state === 'cooldown'
                      ? 'danger'
                      : p.state === 'throttled'
                        ? 'warn'
                        : p.state === 'unknown'
                          ? 'muted'
                          : 'good';
                  return (
                    <tr key={p.poolId}>
                      <td className="mono">{p.poolId}</td>
                      <td className="mono tabular-nums">
                        {p.remainingPct !== null ? `${p.remainingPct.toFixed(1)}% (${p.window})` : '—'}
                      </td>
                      <td className="mono tabular-nums">
                        {p.burnRatePctPerHour !== null
                          ? `${p.burnRatePctPerHour}%/h${p.burnPressure !== null ? ` (${p.burnPressure}x)` : ''}`
                          : '—'}
                      </td>
                      <td className="mono tabular-nums muted">
                        {p.resetAt ? formatResetShort(p.resetAt) : '—'}
                        {p.timeToExhaustionHours !== null ? ` · TTE ${p.timeToExhaustionHours}h` : ''}
                      </td>
                      <td className="mono tabular-nums">
                        {p.activeSlots}/{p.allowedConcurrency} (max {p.maxConcurrency})
                      </td>
                      <td>
                        <StatusText tone={tone}>{p.state}</StatusText>
                        {p.reason ? <span className="muted"> · {p.reason}</span> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Section>
      ) : null}

      <Section
        title="Cooldowns and locks"
        meta={quotaEntries.length > 0 ? quotaEntries.length : undefined}
        actions={
          quotaEntries.length > 0 ? (
            <Button loading={clearing} onClick={() => onClearQuota()}>
              Clear all
            </Button>
          ) : null
        }
      >
        {quotaEntries.length === 0 ? (
          <EmptyState compact title="No active cooldowns or locks" />
        ) : (
          <div className="table-wrap">
            <table className="data-table is-compact">
              <thead>
                <tr>
                  <th>Target</th>
                  <th>State</th>
                  <th className="col-num">Failures</th>
                  <th>Remaining</th>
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
                          <span className="muted">Recovered</span>
                        )}
                      </td>
                      <td className="col-num mono tabular-nums col-nowrap">{entry.failures}</td>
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
                          <span className="mono tabular-nums">
                            {formatRemaining(entry.cooldownUntil, now)}
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td className="muted wrap">{entry.lastError || '—'}</td>
                      <td className="col-nowrap">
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
    </div>
  );
}
