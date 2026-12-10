import React from 'react';
import { Check, Copy, Plus, Trash2 } from 'lucide-react';
import type { PresetSummary, ProfilesConfig, ProviderStatus, QuotaEntry } from '../api/types';
import { providerLabel, providerTone } from '../shared/ui/model-picker';
import { Button, DialogShell, IconButton, Section, StateBand, StatusText } from '../shared/ui/ui';

export function OverviewView({
  providers,
  presets,
  applyingPreset,
  deletingPreset,
  config,
  quotaState,
  profilesSource,
  userProfilesPath,
  rescanning,
  onRescan,
  onApplyPreset,
  onDeletePreset,
  onOpenSavePreset,
  onClearQuota,
  onUpdateConfig,
  onOpenRole,
}: {
  providers: ProviderStatus[];
  presets: PresetSummary[];
  applyingPreset: string | null;
  deletingPreset: string | null;
  config: ProfilesConfig;
  quotaState: Record<string, QuotaEntry>;
  profilesSource: string;
  userProfilesPath: string;
  rescanning: boolean;
  onRescan: () => void;
  onApplyPreset: (presetId: string) => void;
  onDeletePreset: (presetId: string) => void;
  onOpenSavePreset: () => void;
  onClearQuota: (key?: string) => void;
  onUpdateConfig: (updater: (prev: ProfilesConfig) => ProfilesConfig) => void;
  onOpenRole: (roleName: string) => void;
}) {
  const [inspectProvider, setInspectProvider] = React.useState<ProviderStatus | null>(null);
  const [confirmDeletePreset, setConfirmDeletePreset] = React.useState<PresetSummary | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);

  const readyCount = providers.filter((p) => p.authStatus === 'ok').length;
  const now = Date.now();
  const activeBlocks = Object.values(quotaState).filter(
    (q) => q.authError || q.cooldownUntil > now,
  );
  const authIssueProviders = providers.filter((p) => p.authStatus === 'auth_error');
  const roleEntries = Object.entries(config.roles);

  const copyCommand = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1500);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <div className="view">
      {authIssueProviders.map((p) => (
        <StateBand key={p.runner} tone="danger">
          <span>
            <strong>{p.runner}</strong>: {p.authDetail}
          </span>
          {p.fixCommand ? (
            <div className="action-row">
              <code className="tag">{p.fixCommand}</code>
              <IconButton
                ghost
                icon={copiedKey === `band:${p.runner}` ? Check : Copy}
                aria-label={`Copy ${p.runner} fix command`}
                onClick={() => copyCommand(`band:${p.runner}`, p.fixCommand!)}
              />
            </div>
          ) : null}
        </StateBand>
      ))}

      {activeBlocks.some((b) => b.authError) ? (
        <StateBand tone="warn">
          <span>One or more targets are paused after authentication failures.</span>
          <Button onClick={() => onClearQuota()}>Clear locks</Button>
        </StateBand>
      ) : null}

      <Section
        title="Providers"
        meta={`${readyCount}/${providers.length} ready`}
        actions={
          <Button loading={rescanning} onClick={onRescan}>
            Re-scan
          </Button>
        }
      >
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Provider</th>
                <th>Status</th>
                <th>Models</th>
                <th>Auth</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((p) => (
                <tr key={p.runner}>
                  <td className="col-nowrap">
                    <div className="grid gap-0.5">
                      <span style={{ color: 'var(--fg-strong)', fontWeight: 500 }}>{p.runner}</span>
                      {p.binaryPath ? (
                        <span
                          className="mono muted"
                          style={{ fontSize: 'var(--text-xs)' }}
                          title={p.binaryPath}
                        >
                          {p.binaryPath.replace(/^\/(?:Users|home)\/[^/]+/, '~')}
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className="col-nowrap">
                    <StatusText tone={providerTone(p)}>{providerLabel(p)}</StatusText>
                  </td>
                  <td className="col-nowrap">
                    <button
                      type="button"
                      className="link-btn mono tabular-nums"
                      disabled={p.models.length === 0}
                      onClick={() => setInspectProvider(p)}
                    >
                      {p.models.length}
                    </button>
                  </td>
                  <td className="col-expand">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="muted">{p.authDetail}</span>
                      {p.fixCommand ? (
                        <div className="flex items-center gap-1">
                          <code className="tag">{p.fixCommand}</code>
                          <IconButton
                            ghost
                            icon={copiedKey === p.runner ? Check : Copy}
                            aria-label={`Copy ${p.runner} command`}
                            title="Copy command"
                            onClick={() => copyCommand(p.runner, p.fixCommand!)}
                          />
                        </div>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section
        title="Presets"
        meta={config.activePreset ? `active: ${config.activePreset}` : `${presets.length} available`}
        actions={
          <Button icon={Plus} onClick={onOpenSavePreset}>
            Save preset
          </Button>
        }
      >
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Preset</th>
                <th>Score 2 / 3 / 4 / 5</th>
                <th>UI &amp; Review</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {presets.map((preset) => {
                const isActive = preset.active || config.activePreset === preset.id;
                return (
                  <tr key={preset.id}>
                    <td className="col-nowrap">
                      <div className="grid gap-0.5">
                        <div className="flex items-center gap-1.5">
                          <span style={{ color: 'var(--fg-strong)', fontWeight: 500 }}>
                            {preset.name}
                          </span>
                          {isActive ? <span className="tag">active</span> : null}
                        </div>
                        <span className="mono muted" style={{ fontSize: 'var(--text-xs)' }}>
                          {preset.id} ({preset.source})
                        </span>
                      </div>
                    </td>
                    <td className="col-expand">
                      <div className="grid gap-0.5 mono" style={{ fontSize: 'var(--text-xs)' }}>
                        <span>
                          S2: {preset.scoreHeads['2']} · S3: {preset.scoreHeads['3']}
                        </span>
                        <span className="muted">
                          S4: {preset.scoreHeads['4']} · S5: {preset.scoreHeads['5']}
                        </span>
                      </div>
                    </td>
                    <td className="col-nowrap">
                      <div className="grid gap-0.5 mono" style={{ fontSize: 'var(--text-xs)' }}>
                        <span>UI: {preset.uiTarget ?? '—'}</span>
                        <span className="muted">Check: {preset.roleHeads.checker ?? '—'}</span>
                      </div>
                    </td>
                    <td className="col-nowrap" style={{ textAlign: 'right' }}>
                      <div className="action-row" style={{ justifyContent: 'flex-end' }}>
                        <Button
                          primary={!isActive}
                          disabled={isActive || applyingPreset !== null}
                          loading={applyingPreset === preset.id}
                          onClick={() => onApplyPreset(preset.id)}
                        >
                          {isActive ? 'Active' : 'Use'}
                        </Button>
                        {preset.source === 'user' ? (
                          <IconButton
                            ghost
                            danger
                            icon={Trash2}
                            aria-label={`Delete preset ${preset.id}`}
                            title="Delete custom preset"
                            disabled={deletingPreset !== null}
                            onClick={() => setConfirmDeletePreset(preset)}
                          />
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="Roles" meta={roleEntries.length}>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Role</th>
                <th>Primary target</th>
                <th>Flags</th>
              </tr>
            </thead>
            <tbody>
              {roleEntries.map(([name, role]) => {
                const head = role.chain[0];
                return (
                  <tr key={name}>
                    <td className="col-nowrap">
                      <button
                        type="button"
                        className="link-btn mono"
                        onClick={() => onOpenRole(name)}
                      >
                        {name}
                      </button>
                    </td>
                    <td className="col-expand">
                      {head ? (
                        <span className="mono">
                          {head.runner} / {head.model ?? 'default'}
                          {head.variant ? ` (${head.variant})` : ''}
                        </span>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td className="col-nowrap">
                      <div className="flex flex-wrap gap-1.5">
                        {role.readOnly ? <span className="tag">readOnly</span> : null}
                        {role.neverDowngrade ? <span className="tag">neverDowngrade</span> : null}
                        {!role.readOnly && !role.neverDowngrade ? <span className="muted">—</span> : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="Configuration">
        <dl className="kv-list">
          <div className="config-row">
            <dt>Source</dt>
            <dd className="mono">{profilesSource}</dd>
          </div>
          <div className="config-row">
            <dt>File</dt>
            <dd className="mono wrap">{userProfilesPath}</dd>
          </div>
          <div className="config-row">
            <dt>
              <label htmlFor="default-timeout">Default timeout (ms)</label>
            </dt>
            <dd>
              <input
                id="default-timeout"
                type="number"
                className="mono"
                style={{ maxWidth: '140px' }}
                min={5000}
                step={5000}
                value={config.defaultTimeoutMs}
                onChange={(e) => {
                  const parsed = Number(e.target.value);
                  if (!Number.isFinite(parsed)) return;
                  onUpdateConfig((prev) => ({
                    ...prev,
                    defaultTimeoutMs: Math.max(5000, Math.round(parsed)),
                  }));
                }}
              />
            </dd>
          </div>
        </dl>
      </Section>

      <DialogShell
        open={confirmDeletePreset !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmDeletePreset(null);
        }}
        title={confirmDeletePreset ? `Delete ${confirmDeletePreset.id}?` : ''}
        footer={
          <>
            <Button ghost onClick={() => setConfirmDeletePreset(null)}>
              Cancel
            </Button>
            <Button
              danger
              loading={Boolean(confirmDeletePreset && deletingPreset === confirmDeletePreset.id)}
              onClick={() => {
                if (!confirmDeletePreset) return;
                onDeletePreset(confirmDeletePreset.id);
                setConfirmDeletePreset(null);
              }}
            >
              Delete
            </Button>
          </>
        }
      >
        <p className="muted" style={{ margin: 0 }}>
          Removes <code className="mono">{confirmDeletePreset?.id}.json</code> from{' '}
          <code className="mono">~/.agent-mesh/presets/</code>. Your current active configuration stays intact.
        </p>
      </DialogShell>

      <DialogShell
        open={inspectProvider !== null}
        onOpenChange={(open) => {
          if (!open) setInspectProvider(null);
        }}
        title={inspectProvider ? `${inspectProvider.runner} (${inspectProvider.models.length})` : ''}
        description={inspectProvider?.authDetail}
      >
        {inspectProvider ? (
          <div className="picker-list">
            {inspectProvider.models.map((m) => (
              <div key={m} className="picker-item" style={{ cursor: 'default' }}>
                <span className="mono wrap">{m}</span>
              </div>
            ))}
          </div>
        ) : null}
      </DialogShell>
    </div>
  );
}
