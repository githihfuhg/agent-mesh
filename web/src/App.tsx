import React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  applyPresetApi,
  cleanWorktrees,
  clearQuota,
  deletePresetApi,
  fetchHarnessUsage,
  fetchState,
  rescanProviders,
  saveConfig,
  savePresetApi,
  syncContext,
} from './api/client';
import type { ProfilesConfig } from './api/types';
import { AppShell, type NavTab } from './components/layout/AppShell';
import { SavePresetDialog } from './components/SavePresetDialog';
import { Button, DialogShell, EmptyState, StateBand } from './shared/ui/ui';
import { ActivityView } from './views/ActivityView';
import { ContextView } from './views/ContextView';
import { OverviewView } from './views/OverviewView';
import { QuotaView } from './views/QuotaView';
import { RolesView } from './views/RolesView';
import { RouterView } from './views/RouterView';

function hasPresetFieldsChanged(saved: ProfilesConfig, draft: ProfilesConfig): boolean {
  return (
    saved.defaultTimeoutMs !== draft.defaultTimeoutMs ||
    JSON.stringify(saved.roles) !== JSON.stringify(draft.roles) ||
    JSON.stringify(saved.router) !== JSON.stringify(draft.router)
  );
}

function suggestCustomPresetId(baseId: string, existingIds: string[]): string {
  const candidate = `${baseId}-custom`.slice(0, 64);
  if (!existingIds.includes(candidate)) return candidate;
  for (let i = 2; i < 100; i++) {
    const suffix = `-custom-${i}`;
    const next = `${baseId.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
    if (!existingIds.includes(next)) return next;
  }
  return candidate;
}

export function App() {
  const queryClient = useQueryClient();
  const [activeTab, setActiveTab] = React.useState<NavTab>('providers');
  const [selectedRole, setSelectedRole] = React.useState<string>('coder_routine');
  const [draftConfig, setDraftConfig] = React.useState<ProfilesConfig | null>(null);
  const [rescanning, setRescanning] = React.useState(false);
  const [applyingPreset, setApplyingPreset] = React.useState<string | null>(null);
  const [savingPreset, setSavingPreset] = React.useState(false);
  const [deletingPreset, setDeletingPreset] = React.useState<string | null>(null);
  const [savePresetOpen, setSavePresetOpen] = React.useState(false);
  const [savePresetDefaults, setSavePresetDefaults] = React.useState<
    { id?: string; name?: string; description?: string } | undefined
  >(undefined);
  const [savePromptOpen, setSavePromptOpen] = React.useState(false);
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
    refetchOnWindowFocus: true,
  });

  const usageQuery = useQuery({
    queryKey: ['harness-usage'],
    queryFn: () => fetchHarnessUsage(false),
    enabled: activeTab === 'quota',
    staleTime: 60_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });

  const [refreshingUsage, setRefreshingUsage] = React.useState(false);

  const handleRefreshUsage = async () => {
    setRefreshingUsage(true);
    try {
      const fresh = await fetchHarnessUsage(true);
      queryClient.setQueryData(['harness-usage'], fresh);
    } finally {
      setRefreshingUsage(false);
    }
  };

  const savedJson = stateQuery.data ? JSON.stringify(stateQuery.data.config) : '';
  const draftJson = draftConfig ? JSON.stringify(draftConfig) : '';
  const dirty = Boolean(draftConfig && savedJson && draftJson !== savedJson);
  const previousSaved = React.useRef(savedJson);

  React.useEffect(() => {
    const pristine = !draftConfig || draftJson === previousSaved.current;
    previousSaved.current = savedJson;
    if (stateQuery.data && pristine && draftJson !== savedJson) {
      setDraftConfig(structuredClone(stateQuery.data.config));
      const firstRole = Object.keys(stateQuery.data.config.roles)[0];
      if (firstRole && !stateQuery.data.config.roles[selectedRole]) {
        setSelectedRole(firstRole);
      }
    }
  }, [stateQuery.data, draftConfig, draftJson, savedJson, selectedRole]);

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
      setSyncNotice(`Synced ${res.synced.length} skill link(s), ${res.skipped.length} unchanged.`);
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

  const handleApplyPreset = async (presetId: string) => {
    setApplyingPreset(presetId);
    setSaveError(null);
    setNotice(null);
    try {
      const res = await applyPresetApi(presetId);
      setDraftConfig(structuredClone(res.config));
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev
          ? {
              ...prev,
              config: res.config,
              presets: res.presets,
              profilesSource: 'user',
            }
          : prev,
      );
      setNotice(`Switched preset to "${res.preset.name}" (${res.savedTo})`);
      setTimeout(() => setNotice(null), 4000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplyingPreset(null);
    }
  };

  const handleSavePreset = async (payload: { id: string; name: string; description: string }) => {
    setSavingPreset(true);
    setSaveError(null);
    setNotice(null);
    try {
      const res = await savePresetApi({
        ...payload,
        ...(effectiveConfig ? { config: effectiveConfig } : {}),
      });
      setDraftConfig(structuredClone(res.config));
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev
          ? {
              ...prev,
              config: res.config,
              presets: res.presets,
              profilesSource: 'user',
            }
          : prev,
      );
      setNotice(`Saved preset "${res.preset.name}" (${res.savedTo})`);
      setTimeout(() => setNotice(null), 4000);
    } finally {
      setSavingPreset(false);
    }
  };

  const handleDeletePreset = async (presetId: string) => {
    setDeletingPreset(presetId);
    setSaveError(null);
    setNotice(null);
    try {
      const res = await deletePresetApi(presetId);
      setDraftConfig(structuredClone(res.config));
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev
          ? {
              ...prev,
              config: res.config,
              presets: res.presets,
            }
          : prev,
      );
      setNotice(
        res.resetToBuiltin
          ? `Reset "${res.deleted}" to built-in preset`
          : `Deleted preset "${res.deleted}"`,
      );
      setTimeout(() => setNotice(null), 4000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingPreset(null);
    }
  };

  const persistProfileOnly = async (configToSave: ProfilesConfig) => {
    setSaving(true);
    setSaveError(null);
    setNotice(null);
    try {
      const res = await saveConfig(configToSave);
      setDraftConfig(structuredClone(res.config));
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev
          ? {
              ...prev,
              config: res.config,
              ...(res.presets ? { presets: res.presets } : {}),
              profilesSource: 'user',
            }
          : prev,
      );
      setNotice(`Saved to ${res.savedTo}`);
      setTimeout(() => setNotice(null), 4000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const activePresetObj = React.useMemo(() => {
    const list = stateQuery.data?.presets ?? [];
    const activeId = draftConfig?.activePreset ?? stateQuery.data?.config.activePreset;
    return (activeId ? list.find((p) => p.id === activeId) : undefined) ?? list.find((p) => p.active) ?? null;
  }, [stateQuery.data, draftConfig]);

  const handleSave = async () => {
    if (!draftConfig) return;
    if (
      activePresetObj &&
      stateQuery.data &&
      hasPresetFieldsChanged(stateQuery.data.config, draftConfig)
    ) {
      setSaveError(null);
      setSavePromptOpen(true);
      return;
    }
    await persistProfileOnly(draftConfig);
  };

  const handleConfirmUpdateActivePreset = async () => {
    if (!draftConfig || !activePresetObj) return;
    setSaving(true);
    setSaveError(null);
    setNotice(null);
    try {
      const res = await savePresetApi({
        id: activePresetObj.id,
        name: activePresetObj.name,
        description: activePresetObj.description,
        config: draftConfig,
      });
      setDraftConfig(structuredClone(res.config));
      queryClient.setQueryData(['mesh-state'], (prev: typeof stateQuery.data) =>
        prev
          ? {
              ...prev,
              config: res.config,
              presets: res.presets,
              profilesSource: 'user',
            }
          : prev,
      );
      setSavePromptOpen(false);
      setNotice(`Updated preset "${res.preset.name}" (${res.savedTo})`);
      setTimeout(() => setNotice(null), 4000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleOpenCreateNewPresetFromSave = () => {
    setSavePromptOpen(false);
    if (activePresetObj) {
      setSavePresetDefaults({
        id: suggestCustomPresetId(
          activePresetObj.id,
          presets.map((p) => p.id),
        ),
        name: `${activePresetObj.name} (Custom)`,
        description: activePresetObj.description,
      });
    } else {
      setSavePresetDefaults(undefined);
    }
    setSavePresetOpen(true);
  };

  const handleDiscard = () => {
    if (!stateQuery.data) return;
    setDraftConfig(structuredClone(stateQuery.data.config));
    setSaveError(null);
  };

  const effectiveConfig = draftConfig ?? stateQuery.data?.config;
  const presets = stateQuery.data?.presets ?? [];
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
    totalReasoningTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    byRole: {},
    byRunner: {},
    byModel: {},
    recent: [],
  };

  React.useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' });
  }, [activeTab]);

  const authErrorCount = providers.filter((p) => p.authStatus === 'auth_error').length;
  const now = Date.now();
  const activeBlocksCount = Object.values(quotaState).filter(
    (q) => q.authError || q.cooldownUntil > now,
  ).length;

  const updateConfig = (updater: (prev: ProfilesConfig) => ProfilesConfig) => {
    if (!effectiveConfig) return;
    setDraftConfig((prev) => updater(prev ?? structuredClone(effectiveConfig)));
  };

  return (
    <AppShell
      activeTab={activeTab}
      onSelectTab={setActiveTab}
      authErrorCount={authErrorCount}
      activeBlocksCount={activeBlocksCount}
      busy={
        stateQuery.isFetching ||
        rescanning ||
        applyingPreset !== null ||
        savingPreset ||
        deletingPreset !== null ||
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
        <div style={{ marginBottom: '16px' }}>
          <StateBand tone="good">{notice}</StateBand>
        </div>
      ) : null}

      {stateQuery.isError ? (
        <div className="surface">
          <EmptyState
            title="Could not load agent-mesh state"
            actions={
              <Button primary onClick={handleRefresh}>
                Retry
              </Button>
            }
          >
            {stateQuery.error instanceof Error ? stateQuery.error.message : 'Request failed.'}
          </EmptyState>
        </div>
      ) : !effectiveConfig ? (
        <div className="muted">Loading…</div>
      ) : activeTab === 'providers' ? (
        <OverviewView
          providers={providers}
          presets={presets}
          applyingPreset={applyingPreset}
          deletingPreset={deletingPreset}
          config={effectiveConfig}
          quotaState={quotaState}
          profilesSource={stateQuery.data?.profilesSource ?? 'user'}
          userProfilesPath={stateQuery.data?.userProfilesPath ?? ''}
          rescanning={rescanning}
          onRescan={handleRescan}
          onApplyPreset={handleApplyPreset}
          onDeletePreset={handleDeletePreset}
          onOpenSavePreset={() => {
            setSavePresetDefaults(undefined);
            setSavePresetOpen(true);
          }}
          onClearQuota={handleClearQuota}
          onUpdateConfig={updateConfig}
          onOpenRole={(roleName) => {
            setSelectedRole(roleName);
            setActiveTab('roles');
          }}
        />
      ) : activeTab === 'roles' ? (
        <RolesView
          config={effectiveConfig}
          ledgerSummary={ledgerSummary}
          providers={providers}
          selectedRole={selectedRole}
          onSelectRole={setSelectedRole}
          onUpdateConfig={updateConfig}
        />
      ) : activeTab === 'router' ? (
        <RouterView
          config={effectiveConfig}
          providers={providers}
          presets={presets}
          applyingPreset={applyingPreset}
          onApplyPreset={handleApplyPreset}
          onOpenSavePreset={() => {
            setSavePresetDefaults(undefined);
            setSavePresetOpen(true);
          }}
          onUpdateConfig={updateConfig}
        />
      ) : activeTab === 'context' ? (
        <ContextView
          config={effectiveConfig}
          context={context}
          syncing={syncingContext}
          syncNotice={syncNotice}
          onSync={handleSyncContext}
          onUpdateConfig={updateConfig}
        />
      ) : activeTab === 'quota' ? (
        <QuotaView
          quotaState={quotaState}
          harnessQuotas={usageQuery.data?.harnesses ?? []}
          quotaBudget={usageQuery.data?.quotaBudget}
          loadingQuotas={usageQuery.isLoading || refreshingUsage}
          clearing={clearing}
          onRefreshQuotas={handleRefreshUsage}
          onClearQuota={handleClearQuota}
        />
      ) : (
        <ActivityView
          config={effectiveConfig}
          ledgerSummary={ledgerSummary}
          worktrees={worktrees}
          cleaningWorktrees={cleaningWorktrees}
          onCleanWorktrees={handleCleanWorktrees}
          onUpdateConfig={updateConfig}
        />
      )}

      <DialogShell
        open={savePromptOpen && activePresetObj !== null}
        onOpenChange={setSavePromptOpen}
        title={activePresetObj ? `Save changes to ${activePresetObj.id}?` : 'Save changes'}
        description={activePresetObj?.name}
        footer={
          <>
            <Button ghost disabled={saving} onClick={() => setSavePromptOpen(false)}>
              Cancel
            </Button>
            <Button disabled={saving} onClick={handleOpenCreateNewPresetFromSave}>
              Save as new preset…
            </Button>
            <Button primary loading={saving} onClick={handleConfirmUpdateActivePreset}>
              {activePresetObj ? `Update ${activePresetObj.id}` : 'Update preset'}
            </Button>
          </>
        }
      >
        <div className="grid gap-3">
          {saveError ? <StateBand tone="danger">{saveError}</StateBand> : null}
          <p className="muted" style={{ margin: 0 }}>
            {activePresetObj?.source === 'builtin' ? (
              <>
                Updating saves your customized version of <code className="mono">{activePresetObj.id}</code> in{' '}
                <code className="mono">~/.agent-mesh/presets/</code> (you can reset it back to built-in anytime) and
                applies it to your active profile.
              </>
            ) : (
              <>
                Updating writes your edits into <code className="mono">{activePresetObj?.id}.json</code> in{' '}
                <code className="mono">~/.agent-mesh/presets/</code> and applies them to your active profile.
              </>
            )}
          </p>
        </div>
      </DialogShell>

      <SavePresetDialog
        open={savePresetOpen}
        onOpenChange={(open) => {
          setSavePresetOpen(open);
          if (!open) setSavePresetDefaults(undefined);
        }}
        existingIds={presets.map((p) => p.id)}
        saving={savingPreset}
        initialValues={savePresetDefaults}
        onSubmit={handleSavePreset}
      />
    </AppShell>
  );
}
