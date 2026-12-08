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
import { Layers, Plus, Trash2 } from 'lucide-react';
import type { ProfilesConfig, ProviderStatus, RoleConfig, RunnerTarget } from '../api/types';
import { SortableChainRow } from '../components/TargetEditorRow';
import {
  Button,
  Checkbox,
  DialogShell,
  EmptyState,
  FormField,
  Panel,
  SegmentedControl,
  StateBand,
  ViewHeader,
} from '../shared/ui/ui';

export function RolesView({
  config,
  providers,
  selectedRole,
  onSelectRole,
  onUpdateConfig,
}: {
  config: ProfilesConfig;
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
    onUpdateConfig((prev) => ({
      ...prev,
      roles: {
        ...prev.roles,
        [cleaned]: {
          description: newRoleDesc.trim() || 'Custom delegation role',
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
    <div className="view">
      <ViewHeader
        title="Roles & Chains"
        copy="Configure delegation roles, constraints, and ordered fallback model chains."
      >
        <Button
          icon={Plus}
          onClick={() => {
            setNewRoleError('');
            setNewRoleOpen(true);
          }}
        >
          New role
        </Button>
      </ViewHeader>

      {roleNames.length > 0 ? (
        <SegmentedControl
          size="md"
          value={activeRoleName}
          options={roleNames.map((name) => ({ value: name, label: name }))}
          onValueChange={onSelectRole}
        />
      ) : null}

      {!role ? (
        <EmptyState
          icon={Layers}
          title="No roles configured"
          actions={
            <Button primary icon={Plus} onClick={() => setNewRoleOpen(true)}>
              Create role
            </Button>
          }
        >
          Create a role to define provider fallback chains.
        </EmptyState>
      ) : (
        <>
          <Panel
            title={`Role: ${activeRoleName}`}
            actions={
              <Button
                danger
                icon={Trash2}
                disabled={roleNames.length <= 1}
                onClick={() => setDeleteDialogOpen(true)}
              >
                Delete role
              </Button>
            }
          >
            <div className="fields-grid-2">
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

              <FormField
                id="default-timeout"
                label="Default timeout (ms)"
                hintTooltip="Applies globally across all roles unless a specific target overrides timeoutMs."
              >
                <input
                  id="default-timeout"
                  type="number"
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
              </FormField>
            </div>

            <div className="flex flex-wrap gap-6 pt-1">
              <Checkbox
                checked={Boolean(role.readOnly)}
                onCheckedChange={(checked) =>
                  updateActiveRole((r) => ({ ...r, readOnly: checked }))
                }
              >
                Read-only workspace permissions
              </Checkbox>

              <Checkbox
                checked={Boolean(role.neverDowngrade)}
                onCheckedChange={(checked) =>
                  updateActiveRole((r) => ({ ...r, neverDowngrade: checked }))
                }
              >
                Never downgrade to lighter tiers (checker policy)
              </Checkbox>
            </div>
          </Panel>

          <Panel
            title="Fallback chain"
            subtitle="Targets execute top to bottom. Drag rows or use arrow buttons to set priority."
            actions={
              <Button primary icon={Plus} onClick={addFallbackTarget}>
                Add target
              </Button>
            }
          >
            {role.chain.length === 0 ? (
              <EmptyState
                icon={Layers}
                title="Empty fallback chain"
                actions={
                  <Button primary icon={Plus} onClick={addFallbackTarget}>
                    Add first target
                  </Button>
                }
              >
                Add at least one provider target for this role.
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
          </Panel>
        </>
      )}

      <DialogShell
        open={newRoleOpen}
        onOpenChange={setNewRoleOpen}
        title="Create new role"
        description="Define a custom role name and description. You can configure its fallback chain afterwards."
        footer={
          <>
            <Button ghost onClick={() => setNewRoleOpen(false)}>
              Cancel
            </Button>
            <Button primary type="submit" form="create-role-form">
              Create role
            </Button>
          </>
        }
      >
        <form id="create-role-form" className="grid gap-3" onSubmit={handleCreateRole}>
          {newRoleError ? <StateBand tone="danger">{newRoleError}</StateBand> : null}
          <FormField id="new-role-name" label="Role identifier">
            <input
              id="new-role-name"
              type="text"
              autoFocus
              className="mono"
              placeholder="e.g. security_audit"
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
              placeholder="What tasks should be routed to this role?"
              value={newRoleDesc}
              onChange={(e) => setNewRoleDesc(e.target.value)}
            />
          </FormField>
        </form>
      </DialogShell>

      <DialogShell
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        title={`Delete role "${activeRoleName}"?`}
        description="This removes the role and its fallback chain from your draft configuration."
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
              Delete role
            </Button>
          </>
        }
      >
        <p className="muted" style={{ margin: 0 }}>
          Existing MCP calls targeting <code className="mono">{activeRoleName}</code> will no longer find this custom chain once changes are saved.
        </p>
      </DialogShell>
    </div>
  );
}
