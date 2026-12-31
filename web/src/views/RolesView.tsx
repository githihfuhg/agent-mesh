import React from 'react';
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import type {
  LedgerSummary,
  ProfilesConfig,
  ProviderStatus,
  RoleConfig,
  RunnerTarget,
} from '../api/types';
import { SortableChainRow } from '../components/TargetEditorRow';
import {
  Button,
  Checkbox,
  DialogShell,
  EmptyState,
  FormField,
  InfoTip,
  Section,
  StateBand,
} from '../shared/ui/ui';

export function RolesView({
  config,
  ledgerSummary,
  providers,
  selectedRole,
  onSelectRole,
  onUpdateConfig,
}: {
  config: ProfilesConfig;
  ledgerSummary?: LedgerSummary;
  providers: ProviderStatus[];
  selectedRole: string;
  onSelectRole: (name: string) => void;
  onUpdateConfig: (updater: (prev: ProfilesConfig) => ProfilesConfig) => void;
}) {
  const roleNames = React.useMemo(() => Object.keys(config.roles), [config.roles]);
  const activeRoleName = config.roles[selectedRole] ? selectedRole : roleNames[0] ?? '';
  const role: RoleConfig | undefined = config.roles[activeRoleName];

  const [newRoleOpen, setNewRoleOpen] = React.useState(false);
  const [newRoleName, setNewRoleName] = React.useState('');
  const [newRoleDesc, setNewRoleDesc] = React.useState('');
  const [newRoleError, setNewRoleError] = React.useState('');
  const [deleteDialogOpen, setDeleteDialogOpen] = React.useState(false);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const updateActiveRole = (updater: (prev: RoleConfig) => RoleConfig) => {
    if (!activeRoleName) return;
    onUpdateConfig((prev) => {
      const current = prev.roles[activeRoleName];
      if (!current) return prev;
      return {
        ...prev,
        roles: {
          ...prev.roles,
          [activeRoleName]: updater(current),
        },
      };
    });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id || !role) return;
    const oldIndex = Number(String(active.id).replace('target-', ''));
    const newIndex = Number(String(over.id).replace('target-', ''));
    if (Number.isNaN(oldIndex) || Number.isNaN(newIndex)) return;
    updateActiveRole((r) => ({
      ...r,
      chain: arrayMove(r.chain, oldIndex, newIndex),
    }));
  };

  const addFallbackTarget = () => {
    const readyProvider = providers.find((p) => p.authStatus === 'ok') ?? providers[0];
    const nextTarget: RunnerTarget = {
      runner: readyProvider?.runner ?? 'opencode',
      model: readyProvider?.models[0],
      variant: 'medium',
    };
    updateActiveRole((r) => ({
      ...r,
      chain: [...r.chain, nextTarget],
    }));
  };

  const handleCreateRole = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newRoleName.trim().toLowerCase().replace(/\s+/g, '_');
    if (!/^[a-z0-9_-]{2,40}$/.test(cleaned)) {
      setNewRoleError('Use 2–40 lowercase letters, numbers, underscores, or hyphens.');
      return;
    }
    if (config.roles[cleaned]) {
      setNewRoleError(`Role "${cleaned}" already exists.`);
      return;
    }
    const defaultProvider = providers.find((p) => p.authStatus === 'ok') ?? providers[0];
    const specialistDefaults: Partial<RoleConfig> =
      cleaned === 'architect' || cleaned === 'security'
        ? {
            readOnly: true,
            neverDowngrade: true,
            bypassSameModelSkip: true,
            maxConcurrency: 1,
            ...(cleaned === 'security' ? { fallbackOnRefusal: true } : {}),
          }
        : {};
    onUpdateConfig((prev) => ({
      ...prev,
      roles: {
        ...prev.roles,
        [cleaned]: {
          description: newRoleDesc.trim() || 'Custom role',
          ...specialistDefaults,
          chain: [
            {
              runner: defaultProvider?.runner ?? 'opencode',
              model: defaultProvider?.models[0],
              variant: 'medium',
            },
          ],
        },
      },
    }));
    onSelectRole(cleaned);
    setNewRoleOpen(false);
    setNewRoleName('');
    setNewRoleDesc('');
    setNewRoleError('');
  };

  return (
    <div className="roles-layout">
      <div className="section-block">
        <div className="section-head">
          <div className="section-heading">
            <h2 className="section-title">Roles</h2>
            <span className="section-meta">{roleNames.length}</span>
          </div>
          <Button
            ghost
            onClick={() => {
              setNewRoleError('');
              setNewRoleOpen(true);
            }}
          >
            + New
          </Button>
        </div>

        <nav className="role-list" aria-label="Configured roles">
          {roleNames.map((name) => {
            const item = config.roles[name];
            return (
              <button
                key={name}
                type="button"
                className="role-item"
                aria-current={name === activeRoleName ? 'true' : undefined}
                onClick={() => onSelectRole(name)}
              >
                <span className="role-item-name">{name}</span>
                <span className="role-item-count">{item?.chain.length ?? 0}</span>
              </button>
            );
          })}
        </nav>
      </div>

      <div className="view">
        {!role ? (
          <div className="surface">
            <EmptyState
              title="No roles configured"
              actions={
                <Button primary onClick={() => setNewRoleOpen(true)}>
                  Create role
                </Button>
              }
            >
              Create a role to configure a model fallback chain.
            </EmptyState>
          </div>
        ) : (
          <>
            <Section
              title={<span className="mono">{activeRoleName}</span>}
              padded
              actions={
                <Button
                  ghost
                  danger
                  disabled={roleNames.length <= 1}
                  onClick={() => setDeleteDialogOpen(true)}
                >
                  Delete
                </Button>
              }
            >
              <FormField id="role-desc" label="Description">
                <input
                  id="role-desc"
                  type="text"
                  value={role.description}
                  onChange={(e) =>
                    updateActiveRole((r) => ({
                      ...r,
                      description: e.target.value,
                    }))
                  }
                />
              </FormField>

              <div className="flex flex-wrap gap-x-6 gap-y-2">
                <Checkbox
                  checked={Boolean(role.readOnly)}
                  onCheckedChange={(checked) =>
                    updateActiveRole((r) => ({ ...r, readOnly: checked }))
                  }
                >
                  Read-only
                </Checkbox>

                <Checkbox
                  checked={Boolean(role.neverDowngrade)}
                  onCheckedChange={(checked) =>
                    updateActiveRole((r) => ({ ...r, neverDowngrade: checked }))
                  }
                >
                  Never downgrade
                </Checkbox>

                <span className="inline-flex items-center gap-1">
                  <Checkbox
                    checked={Boolean(role.bypassSameModelSkip)}
                    onCheckedChange={(checked) =>
                      updateActiveRole((r) => ({ ...r, bypassSameModelSkip: checked }))
                    }
                  >
                    Bypass same-model skip
                  </Checkbox>
                  <InfoTip label="About Bypass same-model skip">
                    Always delegate via MCP instead of skipping to a native same-model host subagent
                    (OpenCode native @mesh-* routing still applies when the primary runner is
                    opencode).
                  </InfoTip>
                </span>

                <span className="inline-flex items-center gap-1">
                  <Checkbox
                    checked={Boolean(role.fallbackOnRefusal)}
                    onCheckedChange={(checked) =>
                      updateActiveRole((r) => ({ ...r, fallbackOnRefusal: checked }))
                    }
                  >
                    Fallback on refusal
                  </Checkbox>
                  <InfoTip label="About Fallback on refusal">
                    Advance to the next model in the chain if the primary refuses an authorized
                    defensive audit.
                  </InfoTip>
                </span>
              </div>

              <FormField
                id="role-system-preamble"
                label="System preamble (optional)"
                hintTooltip="Injected only into this role's subagent prompt (zero tokens in the main chat). Leave blank to restore the built-in default preamble for specialist roles (architect/security) or omit extra instructions."
              >
                <textarea
                  id="role-system-preamble"
                  rows={3}
                  placeholder="Optional instructions injected only into this role's subagent prompt (leave blank to restore built-in architect/security defaults or omit)…"
                  value={role.systemPreamble ?? ''}
                  onChange={(e) => {
                    const nextValue = e.target.value;
                    updateActiveRole((r) => {
                      if (nextValue.trim().length === 0) {
                        const { systemPreamble: _removed, ...rest } = r;
                        return rest;
                      }
                      return { ...r, systemPreamble: nextValue };
                    });
                  }}
                />
              </FormField>
            </Section>

            <Section
              title="Fallback chain"
              meta={role.chain.length}
              actions={
                <Button primary onClick={addFallbackTarget}>
                  Add target
                </Button>
              }
            >
              {role.chain.length === 0 ? (
                <EmptyState
                  title="Empty chain"
                  actions={
                    <Button primary onClick={addFallbackTarget}>
                      Add target
                    </Button>
                  }
                >
                  Add at least one target for this role.
                </EmptyState>
              ) : (
                <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                  <SortableContext
                    items={role.chain.map((_, idx) => `target-${idx}`)}
                    strategy={verticalListSortingStrategy}
                  >
                    <div className="chain-list">
                      {role.chain.map((target, idx) => (
                        <SortableChainRow
                          key={`target-${idx}`}
                          id={`target-${idx}`}
                          index={idx}
                          total={role.chain.length}
                          target={target}
                          byModel={ledgerSummary?.byModel}
                          providers={providers}
                          onChange={(nextTarget) =>
                            updateActiveRole((r) => ({
                              ...r,
                              chain: r.chain.map((item, i) => (i === idx ? nextTarget : item)),
                            }))
                          }
                          onMoveUp={() =>
                            updateActiveRole((r) => ({
                              ...r,
                              chain: idx > 0 ? arrayMove(r.chain, idx, idx - 1) : r.chain,
                            }))
                          }
                          onMoveDown={() =>
                            updateActiveRole((r) => ({
                              ...r,
                              chain:
                                idx < r.chain.length - 1 ? arrayMove(r.chain, idx, idx + 1) : r.chain,
                            }))
                          }
                          onRemove={() =>
                            updateActiveRole((r) => ({
                              ...r,
                              chain: r.chain.filter((_, i) => i !== idx),
                            }))
                          }
                        />
                      ))}
                    </div>
                  </SortableContext>
                </DndContext>
              )}
            </Section>
          </>
        )}
      </div>

      <DialogShell
        open={newRoleOpen}
        onOpenChange={setNewRoleOpen}
        title="New role"
        footer={
          <>
            <Button ghost onClick={() => setNewRoleOpen(false)}>
              Cancel
            </Button>
            <Button primary type="submit" form="create-role-form">
              Create
            </Button>
          </>
        }
      >
        <form id="create-role-form" className="grid gap-3" onSubmit={handleCreateRole}>
          {newRoleError ? <StateBand tone="danger">{newRoleError}</StateBand> : null}
          <FormField id="new-role-name" label="Name">
            <input
              id="new-role-name"
              type="text"
              autoFocus
              className="mono"
              placeholder="security_audit"
              value={newRoleName}
              onChange={(e) => {
                setNewRoleName(e.target.value);
                setNewRoleError('');
              }}
            />
          </FormField>
          <FormField id="new-role-desc" label="Description">
            <input
              id="new-role-desc"
              type="text"
              value={newRoleDesc}
              onChange={(e) => setNewRoleDesc(e.target.value)}
            />
          </FormField>
        </form>
      </DialogShell>

      <DialogShell
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        title={`Delete ${activeRoleName}?`}
        footer={
          <>
            <Button ghost onClick={() => setDeleteDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              danger
              onClick={() => {
                onUpdateConfig((prev) => {
                  const nextRoles = { ...prev.roles };
                  delete nextRoles[activeRoleName];
                  return { ...prev, roles: nextRoles };
                });
                const remaining = roleNames.filter((n) => n !== activeRoleName);
                onSelectRole(remaining[0] ?? '');
                setDeleteDialogOpen(false);
              }}
            >
              Delete
            </Button>
          </>
        }
      >
        <p className="muted" style={{ margin: 0 }}>
          Calls targeting <code className="mono">{activeRoleName}</code> will stop resolving after you save.
        </p>
      </DialogShell>
    </div>
  );
}
