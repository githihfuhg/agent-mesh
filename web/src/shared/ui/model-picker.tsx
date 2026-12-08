import React from 'react';
import { Check, Search, X } from 'lucide-react';
import { RUNNERS, type ProviderStatus, type RunnerKind } from '../../api/types';
import { cx } from '../lib/cn';
import { Button, DialogShell, StatusText } from './ui';

export function providerTone(status?: ProviderStatus): 'good' | 'warn' | 'danger' | 'muted' {
  if (!status) return 'muted';
  if (status.authStatus === 'ok') return 'good';
  if (status.authStatus === 'auth_error') return 'danger';
  if (status.authStatus === 'not_installed') return 'warn';
  return 'muted';
}

export function providerLabel(status?: ProviderStatus): string {
  if (!status) return 'Unknown';
  if (status.authStatus === 'ok') return 'Ready';
  if (status.authStatus === 'auth_error') return 'Auth error';
  if (status.authStatus === 'not_installed') return 'Not installed';
  return 'Unknown';
}

export function ModelPickerDialog({
  open,
  onOpenChange,
  providers,
  currentRunner,
  currentModel,
  onSelect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providers: ProviderStatus[];
  currentRunner: RunnerKind;
  currentModel?: string;
  onSelect: (runner: RunnerKind, model: string | undefined) => void;
}) {
  const [selectedRunner, setSelectedRunner] = React.useState<'all' | RunnerKind>(currentRunner);
  const [query, setQuery] = React.useState('');
  const [customModel, setCustomModel] = React.useState('');

  React.useEffect(() => {
    if (open) {
      setSelectedRunner(currentRunner);
      setQuery('');
      setCustomModel(currentModel ?? '');
    }
  }, [open, currentRunner, currentModel]);

  const byRunner = React.useMemo(() => {
    const map = new Map<RunnerKind, ProviderStatus>();
    for (const p of providers) map.set(p.runner, p);
    return map;
  }, [providers]);

  const entries = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    const list: Array<{ runner: RunnerKind; model: string; status?: ProviderStatus }> = [];
    for (const r of RUNNERS) {
      if (selectedRunner !== 'all' && r !== selectedRunner) continue;
      const p = byRunner.get(r);
      for (const m of p?.models ?? []) {
        if (!q || m.toLowerCase().includes(q) || r.toLowerCase().includes(q)) {
          list.push({ runner: r, model: m, status: p });
        }
      }
    }
    return list;
  }, [byRunner, query, selectedRunner]);

  const targetCustomRunner: RunnerKind = selectedRunner === 'all' ? currentRunner : selectedRunner;

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title="Select model"
      description="Choose a discovered model from any provider or enter an explicit model ID."
      footer={
        <>
          <Button
            onClick={() => {
              onSelect(targetCustomRunner, undefined);
              onOpenChange(false);
            }}
          >
            Use runner default
          </Button>
          <Button ghost onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
        </>
      }
    >
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          className={cx('button', selectedRunner === 'all' && 'primary')}
          onClick={() => setSelectedRunner('all')}
        >
          All providers
        </button>
        {RUNNERS.map((r) => {
          const p = byRunner.get(r);
          return (
            <button
              key={r}
              type="button"
              className={cx('button', selectedRunner === r && 'primary')}
              onClick={() => setSelectedRunner(r)}
            >
              <span>{r}</span>
              <span className="pending-count">{p?.models.length ?? 0}</span>
            </button>
          );
        })}
      </div>

      <div className="flex items-center gap-2">
        <div className="command flex-1">
          <Search size={15} className="muted" aria-hidden="true" />
          <input
            type="search"
            autoFocus
            value={query}
            placeholder="Filter models by name or provider prefix..."
            onChange={(e) => setQuery(e.target.value)}
          />
          {query ? (
            <button
              type="button"
              className="info-tip-trigger"
              aria-label="Clear filter"
              onClick={() => setQuery('')}
            >
              <X size={13} />
            </button>
          ) : null}
        </div>
      </div>

      <div className="picker-list">
        {entries.length === 0 ? (
          <div className="muted" style={{ padding: '16px 8px', textAlign: 'center' }}>
            No discovered models match this filter. You can enter a custom model ID below.
          </div>
        ) : (
          entries.map((entry) => {
            const isSelected = entry.runner === currentRunner && entry.model === currentModel;
            return (
              <button
                key={`${entry.runner}:${entry.model}`}
                type="button"
                className={cx('picker-item', isSelected && 'is-selected')}
                onClick={() => {
                  onSelect(entry.runner, entry.model);
                  onOpenChange(false);
                }}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <span className="tag">{entry.runner}</span>
                  <span className="mono wrap">{entry.model}</span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <StatusText tone={providerTone(entry.status)}>{providerLabel(entry.status)}</StatusText>
                  {isSelected ? <Check size={15} aria-hidden="true" /> : null}
                </div>
              </button>
            );
          })
        )}
      </div>

      <form
        className="flex flex-wrap items-end gap-2 pt-2 border-t border-[var(--border)]"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = customModel.trim();
          onSelect(targetCustomRunner, trimmed || undefined);
          onOpenChange(false);
        }}
      >
        <div className="field flex-1 min-w-[220px]">
          <label htmlFor="custom-model-input">Custom model ID ({targetCustomRunner})</label>
          <input
            id="custom-model-input"
            type="text"
            className="mono"
            value={customModel}
            placeholder="e.g. openai/gpt-5.4 or sonnet"
            onChange={(e) => setCustomModel(e.target.value)}
          />
        </div>
        <Button type="submit" primary>
          Apply model ID
        </Button>
      </form>
    </DialogShell>
  );
}
