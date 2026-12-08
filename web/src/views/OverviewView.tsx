import React from 'react';
import { Copy, Check, Eye, RefreshCw, ShieldAlert } from 'lucide-react';
import type { ProfilesConfig, ProviderStatus, QuotaEntry } from '../api/types';
import { providerLabel, providerTone } from '../shared/ui/model-picker';
import {
  Button,
  DialogShell,
  IconButton,
  Metric,
  Panel,
  StateBand,
  StatusText,
  ViewHeader,
} from '../shared/ui/ui';

export function OverviewView({
  providers,
  config,
  quotaState,
  profilesSource,
  userProfilesPath,
  rescanning,
  onRescan,
  onClearQuota,
  onOpenRole,
}: {
  providers: ProviderStatus[];
  config: ProfilesConfig;
  quotaState: Record<string, QuotaEntry>;
  profilesSource: string;
  userProfilesPath: string;
  rescanning: boolean;
  onRescan: () => void;
  onClearQuota: (key?: string) => void;
  onOpenRole: (roleName: string) => void;
}) {
  const [inspectProvider, setInspectProvider] = React.useState<ProviderStatus | null>(null);
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);

  const readyCount = providers.filter((p) => p.authStatus === 'ok').length;
  const totalModels = providers.reduce((sum, p) => sum + p.models.length, 0);
  const rolesCount = Object.keys(config.roles).length;
  const now = Date.now();
  const activeBlocks = Object.values(quotaState).filter(
    (q) => q.authError || q.cooldownUntil > now,
  );
  const authIssueProviders = providers.filter((p) => p.authStatus === 'auth_error');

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
      <ViewHeader
        title="Overview"
        copy="Local CLI provider availability, discovered models, and active configuration."
      >
        <Button icon={RefreshCw} loading={rescanning} onClick={onRescan}>
          Re-scan providers
        </Button>
      </ViewHeader>

      <div className="mini-grid cols-4">
        <Metric label="Ready providers" value={`${readyCount} / ${providers.length}`} note="Installed & authenticated" />
        <Metric label="Discovered models" value={totalModels} note="Across all local CLIs" />
        <Metric label="Configured roles" value={rolesCount} note={config.router.enabled ? 'Judge router active' : 'Static chains only'} />
        <Metric label="Active blocks" value={activeBlocks.length} note={activeBlocks.length > 0 ? 'Requires attention' : 'All clear'} />
      </div>

      {authIssueProviders.map((p) => (
        <StateBand key={p.runner} tone="danger" icon={ShieldAlert} label={p.runner}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              Authentication failed for <strong>{p.runner}</strong>: {p.authDetail}
            </span>
            {p.fixCommand ? (
              <div className="action-row">
                <code className="tag">{p.fixCommand}</code>
                <IconButton
                  icon={copiedKey === `band:${p.runner}` ? Check : Copy}
                  aria-label="Copy fix command"
                  onClick={() => copyCommand(`band:${p.runner}`, p.fixCommand!)}
                />
              </div>
            ) : null}
          </div>
        </StateBand>
      ))}

      {activeBlocks.some((b) => b.authError) ? (
        <StateBand tone="warn" label="Quota lock">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>One or more targets are paused due to recorded authentication failures.</span>
            <Button onClick={() => onClearQuota()}>Clear locks</Button>
          </div>
        </StateBand>
      ) : null}

      <Panel
        title="Providers"
        subtitle="Automatic discovery of local coding CLIs and configured model catalogs."
        actions={
          <Button icon={RefreshCw} loading={rescanning} onClick={onRescan}>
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
                <th>Details / Fix command</th>
                <th className="table-actions-head">Actions</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((p) => (
                <tr key={p.runner}>
                  <td data-label="Provider">
                    <div className="grid gap-0.5">
                      <strong style={{ color: 'var(--fg-strong)' }}>{p.runner}</strong>
                      {p.binaryPath ? <span className="mono muted">{p.binaryPath}</span> : null}
                    </div>
                  </td>
                  <td data-label="Status">
                    <StatusText tone={providerTone(p)}>{providerLabel(p)}</StatusText>
                  </td>
                  <td data-label="Models">
                    <span className="mono">{p.models.length}</span>
                  </td>
                  <td data-label="Details">
                    <div className="grid gap-1">
                      <span>{p.authDetail}</span>
                      {p.fixCommand ? (
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <code className="tag">{p.fixCommand}</code>
                          <IconButton
                            icon={copiedKey === p.runner ? Check : Copy}
                            aria-label={`Copy ${p.runner} command`}
                            title="Copy command"
                            onClick={() => copyCommand(p.runner, p.fixCommand!)}
                          />
                        </div>
                      ) : null}
                    </div>
                  </td>
                  <td data-label="Actions">
                    <div className="table-actions">
                      <IconButton
                        icon={Eye}
                        aria-label={`View ${p.runner} models`}
                        title="View discovered models"
                        disabled={p.models.length === 0}
                        onClick={() => setInspectProvider(p)}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>

      <Panel title="Role summary" subtitle="Quick overview of configured delegation chains.">
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>Role</th>
                <th>Description</th>
                <th>Flags</th>
                <th>Primary target</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(config.roles).map(([name, role]) => {
                const head = role.chain[0];
                return (
                  <tr key={name}>
                    <td data-label="Role">
                      <button
                        type="button"
                        className="mono"
                        style={{ color: 'var(--info)', background: 'transparent', border: 0, padding: 0, fontWeight: 600 }}
                        onClick={() => onOpenRole(name)}
                      >
                        {name}
                      </button>
                    </td>
                    <td data-label="Description">{role.description}</td>
                    <td data-label="Flags">
                      <div className="flex flex-wrap gap-1.5">
                        {role.readOnly ? <span className="tag">readOnly</span> : null}
                        {role.neverDowngrade ? <span className="tag">neverDowngrade</span> : null}
                        {!role.readOnly && !role.neverDowngrade ? <span className="muted">—</span> : null}
                      </div>
                    </td>
                    <td data-label="Primary">
                      {head ? (
                        <span className="mono">
                          {head.runner} / {head.model ?? 'default'} ({head.variant ?? 'auto'})
                        </span>
                      ) : (
                        <span className="muted">Empty chain</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <dl>
          <div className="config-row">
            <dt>Active profile source</dt>
            <dd className="mono">{profilesSource}</dd>
          </div>
          <div className="config-row">
            <dt>Configuration file</dt>
            <dd className="mono wrap">{userProfilesPath}</dd>
          </div>
        </dl>
      </Panel>

      <DialogShell
        open={inspectProvider !== null}
        onOpenChange={(open) => {
          if (!open) setInspectProvider(null);
        }}
        title={inspectProvider ? `${inspectProvider.runner} models (${inspectProvider.models.length})` : ''}
        description={inspectProvider?.authDetail}
      >
        {inspectProvider ? (
          <div className="picker-list">
            {inspectProvider.models.map((m) => (
              <div key={m} className="picker-item">
                <span className="mono wrap">{m}</span>
              </div>
            ))}
          </div>
        ) : null}
      </DialogShell>
    </div>
  );
}
