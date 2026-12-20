import React from 'react';
import { Check, Search, X } from 'lucide-react';
import { RUNNERS, type ModelLedgerStats, type ProviderStatus, type RunnerKind } from '../../api/types';
import { cx } from '../lib/cn';
import { formatOutputSpeed, lookupModelSpeed } from '../lib/format';
import { Button, DialogShell, StatusText } from './ui';

export function providerTone(status?: ProviderStatus): 'good' | 'warn' | 'danger' | 'muted' {
  if (!status) return 'muted';
  if (status.authStatus === 'ok') return 'good';
  if (status.authStatus === 'auth_error') return 'danger';
  if (status.authStatus === 'not_installed') return 'warn';
  return 'muted';
}

export function splitModelId(model: string): { prefix?: string; name: string } {
  const idx = model.lastIndexOf('/');
  if (idx <= 0 || idx === model.length - 1) return { name: model };
  return { prefix: model.slice(0, idx + 1), name: model.slice(idx + 1) };
}

export function providerLabel(status?: ProviderStatus): string {
  if (!status) return 'Unknown';
  if (status.authStatus === 'ok') return 'Ready';
  if (status.authStatus === 'auth_error') return 'Auth error';
  if (status.authStatus === 'not_installed') return 'Not installed';
  return 'Unknown';
}

export function ModelSpeedLabel({
  speed,
  badge,
}: {
  speed: NonNullable<ReturnType<typeof lookupModelSpeed>>;
  badge?: boolean;
}) {
  const label = formatOutputSpeed(speed.avgOutputTokPerSec);
  const time = speed.speedSource === 'generation' ? 'gen time' : 'wall time';
  const variants = speed.exactVariant ? '' : ', all variants';
  const count = `${speed.runs} ${speed.runs === 1 ? 'run' : 'runs'}`;
  return (
    <span
      className={cx('shrink-0 whitespace-nowrap tabular-nums', badge ? 'tag' : 'mono muted')}
      title={`Avg ${label} across ${count} (${time}${variants})`}
    >
      {label}
    </span>
  );
}

export function ModelPickerDialog({
  open,
  onOpenChange,
  providers,
  byModel,
  currentRunner,
  currentModel,
  onSelect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providers: ProviderStatus[];
  byModel?: Record<string, ModelLedgerStats>;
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
          All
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
              <span className="count-pill">{p?.models.length ?? 0}</span>
            </button>
          );
        })}
      </div>

      <div className="search-field" style={{ width: '100%' }}>
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          aria-label="Filter models"
          autoFocus
          value={query}
          placeholder="Filter models..."
          onChange={(e) => setQuery(e.target.value)}
        />
        {query ? (
          <button
            type="button"
            className="search-field-clear"
            aria-label="Clear filter"
            onClick={() => setQuery('')}
          >
            <X size={13} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="picker-list">
        {entries.length === 0 ? (
          <div className="muted" style={{ padding: '16px 12px', textAlign: 'center', fontSize: 'var(--text-xs)' }}>
            No matching models. Enter a custom model ID below.
          </div>
        ) : (
          entries.map((entry) => {
            const isSelected = entry.runner === currentRunner && entry.model === currentModel;
            const parts = splitModelId(entry.model);
            const speed = open && lookupModelSpeed(byModel, entry.runner, entry.model);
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
                <div className="flex items-center gap-2 min-w-0">
                  <span className="tag">{entry.runner}</span>
                  <span className="mono wrap">
                    {parts.prefix ? <span className="model-prefix">{parts.prefix}</span> : null}
                    <span className="model-id">{parts.name}</span>
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {speed ? <ModelSpeedLabel speed={speed} /> : null}
                  <StatusText tone={providerTone(entry.status)}>{providerLabel(entry.status)}</StatusText>
                  {isSelected ? <Check size={14} aria-hidden="true" /> : null}
                </div>
              </button>
            );
          })
        )}
      </div>

      <form
        className="flex flex-wrap items-end gap-2 pt-3 border-t border-[var(--border)]"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = customModel.trim();
          onSelect(targetCustomRunner, trimmed || undefined);
          onOpenChange(false);
        }}
      >
        <div className="field flex-1 min-w-[200px]">
          <label htmlFor="custom-model-input">Custom model ID ({targetCustomRunner})</label>
          <input
            id="custom-model-input"
            type="text"
            className="mono"
            value={customModel}
            placeholder="openai/gpt-5.4"
            onChange={(e) => setCustomModel(e.target.value)}
          />
        </div>
        <Button type="submit" primary>
          Apply
        </Button>
      </form>
    </DialogShell>
  );
}
