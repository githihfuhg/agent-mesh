import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  cleanWorktrees,
  clearQuota,
  fetchState,
  rescanProviders,
  saveConfig,
  syncContext,
} from './api/client';
import type { ProfilesConfig } from './api/types';
import { AppShell, type CommandItem, type NavTab } from './components/layout/AppShell';
import { EmptyState, StateBand, Button } from './shared/ui/ui';
import { ContextView } from './views/ContextView';
import { OverviewView } from './views/OverviewView';
import { QuotaLedgerView } from './views/QuotaLedgerView';
import { RolesView } from './views/RolesView';
import { RouterView } from './views/RouterView';
import { AlertTriangle, RefreshCw } from 'lucide-react';

export function App() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = React.useState<NavTab>('overview');
  const [selectedRole, setSelectedRole] = React.useState<string>('coder_routine');
  const [draftConfig, setDraftConfig] = React.useState<ProfilesConfig | null>(null);
  const [rescanning, setRescanning] = React.useState(false);
  const [clearing, setClearing] = React.useState(false);
  const [syncingContext, setSyncingContext] = React.useState(false);
  const [syncNotice, setSyncNotice] = React.useState<string | null>(null);
  const [cleaningWorktrees, setCleaningWorktrees] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const stateQuery = useQuery({
    queryKey: ['mesh-state'],
    queryFn: fetchState,
    refetchOnWindowFocus: false,
  });

  const savedJson = stateQuery.data ? JSON.stringify(stateQuery.data.config) : '';
  const draftJson = draftConfig ? JSON.stringify(draftConfig) : '';
  const dirty = Boolean(draftConfig && savedJson && draftJson !== savedJson);

  React.useEffect(() => {
    if (stateQuery.data && !draftConfig) {
      setDraftConfig(structuredClone(stateQuery.data.config));
      const firstRole = Object.keys(stateQuery.data.config.roles)[0];
      if (firstRole && !stateQuery.data.config.roles[selectedRole]) {
        setSelectedRole(firstRole);
      }
    }
  }, [stateQuery.data, draftConfig, selectedRole]);

  const handleRefresh = async () => {
    setNotice(null);
    const fresh = await stateQuery.refetch();
    if (fresh.data && !dirty) {
      setDraftConfig(structuredClone(fresh.data.config));
    }
  };

  const handleRescan = async () => {
    setRescanning(true);
    try {
      const { providers } = await rescanProviders();
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev ? { ...prev, providers } : prev,
      );
    } finally {
      setRescanning(false);
    }
  };

  const handleClearQuota = async (key?: string) => {
    setClearing(true);
    try {
      const { quotaState } = await clearQuota(key);
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev ? { ...prev, quotaState } : prev,
      );
    } finally {
      setClearing(false);
    }
  };

  const handleSyncContext = async () => {
    setSyncingContext(true);
    setSyncNotice(null);
    try {
      const res = await syncContext();
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev ? { ...prev, context: res.context } : prev,
      );
      setSyncNotice(
        `Synced ${res.synced.length} skill link(s) across OpenCode & Codex (${res.skipped.length} preserved).`,
      );
      setTimeout(() => setSyncNotice(null), 5000);
    } finally {
      setSyncingContext(false);
    }
  };

  const handleCleanWorktrees = async (opts?: { worktreePath?: string; deleteBranches?: boolean }) => {
    setCleaningWorktrees(true);
    try {
      const res = await cleanWorktrees(opts);
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev ? { ...prev, worktrees: res.worktrees } : prev,
      );
      setNotice(
        `Removed ${res.result.removedCount} worktree(s), freed ${(res.result.freedBytes / 1024).toFixed(1)} KB.`,
      );
      setTimeout(() => setNotice(null), 4000);
    } finally {
      setCleaningWorktrees(false);
    }
  };

  const handleSave = async () => {
    if (!draftConfig) return;
    setSaving(true);
    setSaveError(null);
    setNotice(null);
    try {
      const res = await saveConfig(draftConfig);
      setDraftConfig(structuredClone(res.config));
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev ? { ...prev, config: res.config, profilesSource: 'user' } : prev,
      );
      setNotice(`Saved configuration to ${res.savedTo}`);
      setTimeout(() => setNotice(null), 4000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDiscard = () => {
    if (!stateQuery.data) return;
    setDraftConfig(structuredClone(stateQuery.data.config));
    setSaveError(null);
  };

  const effectiveConfig = draftConfig ?? stateQuery.data?.config;
  const providers = stateQuery.data?.providers ?? [];
  const quotaState = stateQuery.data?.quotaState ?? {};
  const context = stateQuery.data?.context ?? { skills: [], mcpServers: [], projectRules: [] };
  const worktrees = stateQuery.data?.worktrees ?? [];
  const ledgerSummary = stateQuery.data?.ledgerSummary ?? {
    totalRuns: 0,
    successCount: 0,
    failCount: 0,
    rateLimitedCount: 0,
    authErrorCount: 0,
    fallbackCount: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCostUsd: 0,
    byRole: {},
    recent: [],
  };

  React.useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [activeTab]);

  const commandItems = React.useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [
      {
        id: 'nav-overview',
        title: 'Overview & Providers',
        detail: 'Local CLI status, discovered models, and config source',
        route: 'Overview',
        onSelect: () => setActiveTab('overview'),
      },
      {
        id: 'nav-roles',
        title: 'Roles & Chains',
        detail: 'Reorder fallback chains and toggle role flags',
        route: 'Roles',
        onSelect: () => setActiveTab('roles'),
      },
      {
        id: 'nav-router',
        title: 'Complexity Router',
        detail: 'Judge model, UI / Design route, guardrails, and 1–5 tier score map',
        route: 'Router',
        onSelect: () => setActiveTab('router'),
      },
      {
        id: 'nav-context',
        title: 'Context Inheritance',
        detail: 'Inherited skills, workspace rules, and portable MCP bridging',
        route: 'Context',
        onSelect: () => setActiveTab('context'),
      },
      {
        id: 'nav-quota',
        title: 'Quota & Ledger',
        detail: 'Active locks, cooldowns, worktree cleanup, and execution history',
        route: 'Quota',
        onSelect: () => setActiveTab('quota'),
      },
    ];
    if (effectiveConfig) {
      for (const [roleName, role] of Object.entries(effectiveConfig.roles)) {
        items.push({
          id: `role-${roleName}`,
          title: `Role: ${roleName}`,
          detail: role.description,
          route: `Roles → ${roleName}`,
          onSelect: () => {
            setSelectedRole(roleName);
            setActiveTab('roles');
          },
        });
      }
    }
    for (const p of providers) {
      items.push({
        id: `provider-${p.runner}`,
        title: `Provider: ${p.runner}`,
        detail: `${p.models.length} models • ${p.authDetail}`,
        route: 'Overview',
        onSelect: () => setActiveTab('overview'),
      });
    }
    return items;
  }, [effectiveConfig, providers]);

  const readyCount = providers.filter((p) => p.authStatus === 'ok').length;
  const now = Date.now();
  const activeBlocksCount = Object.values(quotaState).filter(
    (q) => q.authError || q.cooldownUntil > now,
  ).length;

  return (
    <AppShell
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      providersCountLabel={`${readyCount}/${providers.length}`}
      rolesCount={effectiveConfig ? Object.keys(effectiveConfig.roles).length : 0}
      routerEnabled={Boolean(effectiveConfig?.router.enabled)}
      contextCount={context.skills.length}
      blocksCount={activeBlocksCount + worktrees.length}
      commandItems={commandItems}
      busy={
        stateQuery.isFetching ||
        rescanning ||
        saving ||
        clearing ||
        syncingContext ||
        cleaningWorktrees
      }
      dirty={dirty}
      saving={saving}
      saveError={saveError}
      onRefresh={handleRefresh}
      onSave={handleSave}
      onDiscard={handleDiscard}
    >
      {notice ? (
        <div style={{ marginBottom: '12px' }}>
          <StateBand tone="good">{notice}</StateBand>
        </div>
      ) : null}

      {stateQuery.isError ? (
        <EmptyState
          icon={AlertTriangle}
          title="Unable to load agent-mesh state"
          actions={
            <Button primary icon={RefreshCw} onClick={handleRefresh}>
              Retry
            </Button>
          }
        >
          {stateQuery.error instanceof Error ? stateQuery.error.message : 'Request failed'}
        </EmptyState>
      ) : !effectiveConfig ? (
        <div className="panel">
          <div className="panel-body">
            <span className="muted">Loading state…</span>
          </div>
        </div>
      ) : activeTab === 'overview' ? (
        <OverviewView
          providers={providers}
          config={effectiveConfig}
          quotaState={quotaState}
          profilesSource={stateQuery.data?.profilesSource ?? 'user'}
          userProfilesPath={stateQuery.data?.userProfilesPath ?? ''}
          rescanning={rescanning}
          onRescan={handleRescan}
          onClearQuota={handleClearQuota}
          onOpenRole={(roleName) => {
            setSelectedRole(roleName);
            setActiveTab('roles');
          }}
        />
      ) : activeTab === 'roles' ? (
        <RolesView
          config={effectiveConfig}
          providers={providers}
          selectedRole={selectedRole}
          onSelectRole={setSelectedRole}
          onUpdateConfig={(updater) =>
            setDraftConfig((prev) => updater(prev ?? structuredClone(effectiveConfig)))
          }
        />
      ) : activeTab === 'router' ? (
        <RouterView
          config={effectiveConfig}
          providers={providers}
          onUpdateConfig={(updater) =>
            setDraftConfig((prev) => updater(prev ?? structuredClone(effectiveConfig)))
          }
        />
      ) : activeTab === 'context' ? (
        <ContextView
          config={effectiveConfig}
          context={context}
          syncing={syncingContext}
          syncNotice={syncNotice}
          onSync={handleSyncContext}
          onUpdateConfig={(updater) =>
            setDraftConfig((prev) => updater(prev ?? structuredClone(effectiveConfig)))
          }
        />
      ) : (
        <QuotaLedgerView
          config={effectiveConfig}
          quotaState={quotaState}
          ledgerSummary={ledgerSummary}
          worktrees={worktrees}
          clearing={clearing}
          cleaningWorktrees={cleaningWorktrees}
          onClearQuota={handleClearQuota}
          onCleanWorktrees={handleCleanWorktrees}
          onUpdateConfig={(updater) =>
            setDraftConfig((prev) => updater(prev ?? structuredClone(effectiveConfig)))
          }
        />
      )}
    </AppShell>
  );
}
