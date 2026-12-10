import React from 'react';
import { Check, Copy, Search, X } from 'lucide-react';
import type { ContextSnapshot, InheritanceConfig, ProfilesConfig } from '../api/types';
import { cx } from '../shared/lib/cn';
import {
  Button,
  Checkbox,
  EmptyState,
  FormField,
  IconButton,
  Section,
  StateBand,
  StatusText,
} from '../shared/ui/ui';

function formatDisplayPath(fullPath: string): string {
  return fullPath.replace(/^\/(?:Users|home)\/[^/]+/, '~');
}

export function ContextView({
  config,
  context,
  syncing,
  syncNotice,
  onSync,
  onUpdateConfig,
}: {
  config: ProfilesConfig;
  context: ContextSnapshot;
  syncing: boolean;
  syncNotice: string | null;
  onSync: () => void;
  onUpdateConfig: (updater: (prev: ProfilesConfig) => ProfilesConfig) => void;
}) {
  const [skillFilter, setSkillFilter] = React.useState('');
  const [expandedSkills, setExpandedSkills] = React.useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null);
  const inheritance = config.inheritance;

  const updateInheritance = (updater: (prev: InheritanceConfig) => InheritanceConfig) => {
    onUpdateConfig((prev) => ({
      ...prev,
      inheritance: updater(prev.inheritance),
    }));
  };

  const filteredSkills = React.useMemo(() => {
    const q = skillFilter.trim().toLowerCase();
    if (!q) return context.skills;
    return context.skills.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.source.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q),
    );
  }, [context.skills, skillFilter]);

  const copyPath = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1500);
    } catch {
      // Clipboard unavailable.
    }
  };

  const toggleExpand = (key: string) => {
    setExpandedSkills((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="view">
      {syncNotice ? <StateBand tone="good">{syncNotice}</StateBand> : null}

      <Section
        title="Inheritance"
        padded
        actions={
          <>
            <Checkbox
              checked={inheritance.enabled}
              onCheckedChange={(checked) => updateInheritance((c) => ({ ...c, enabled: checked }))}
            >
              Enabled
            </Checkbox>
            <Button primary loading={syncing} onClick={onSync}>
              Sync skills
            </Button>
          </>
        }
      >
        <div className="flex flex-wrap gap-x-6 gap-y-1">
          <Checkbox
            checked={inheritance.inlineMatchedSkills}
            disabled={!inheritance.enabled}
            onCheckedChange={(checked) =>
              updateInheritance((c) => ({ ...c, inlineMatchedSkills: checked }))
            }
          >
            Inline matched skills
          </Checkbox>
          <Checkbox
            checked={inheritance.includeSkillsIndex}
            disabled={!inheritance.enabled}
            onCheckedChange={(checked) =>
              updateInheritance((c) => ({ ...c, includeSkillsIndex: checked }))
            }
          >
            Skills index
          </Checkbox>
          <Checkbox
            checked={inheritance.includeProjectRules}
            disabled={!inheritance.enabled}
            onCheckedChange={(checked) =>
              updateInheritance((c) => ({ ...c, includeProjectRules: checked }))
            }
          >
            Project rules
          </Checkbox>
          <Checkbox
            checked={inheritance.bridgeMcpToRunners}
            disabled={!inheritance.enabled}
            onCheckedChange={(checked) =>
              updateInheritance((c) => ({ ...c, bridgeMcpToRunners: checked }))
            }
          >
            Bridge MCP servers
          </Checkbox>
        </div>

        <div className="fields-grid-2 pt-3 surface-divider">
          <FormField
            id="exclude-mcp"
            label="Excluded MCP servers"
            hintTooltip="Comma-separated server names to skip. agent-mesh is always excluded."
          >
            <input
              id="exclude-mcp"
              type="text"
              className="mono"
              value={inheritance.excludeMcpServers.join(', ')}
              onChange={(e) => {
                const list = Array.from(
                  new Set([
                    'agent-mesh',
                    ...e.target.value
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean),
                  ]),
                );
                updateInheritance((c) => ({ ...c, excludeMcpServers: list }));
              }}
            />
          </FormField>

          <FormField
            id="extra-skill-dirs"
            label="Extra skill directories"
            hintTooltip="Comma-separated folders containing <skill>/SKILL.md."
          >
            <input
              id="extra-skill-dirs"
              type="text"
              className="mono"
              placeholder="/path/to/skills"
              value={inheritance.extraSkillDirs.join(', ')}
              onChange={(e) => {
                const dirs = e.target.value
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean);
                updateInheritance((c) => ({ ...c, extraSkillDirs: dirs }));
              }}
            />
          </FormField>
        </div>
      </Section>

      <Section
        title="Skills"
        meta={skillFilter.trim() ? `${filteredSkills.length} / ${context.skills.length}` : context.skills.length}
        actions={
          <div className="search-field">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="Filter skills"
              value={skillFilter}
              placeholder="Filter skills..."
              onChange={(e) => setSkillFilter(e.target.value)}
            />
            {skillFilter ? (
              <button
                type="button"
                className="search-field-clear"
                aria-label="Clear filter"
                onClick={() => setSkillFilter('')}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        }
      >
        {filteredSkills.length === 0 ? (
          <EmptyState title="No skills found">
            Add skills under ~/.agents/skills or run Sync skills.
          </EmptyState>
        ) : (
          <div className="skill-list">
            {filteredSkills.map((skill) => {
              const key = `${skill.source}:${skill.name}`;
              const expanded = Boolean(expandedSkills[key]);
              const isLong = skill.description.length > 160;
              return (
                <div key={key} className="skill-row">
                  <div className="skill-main">
                    <div className="skill-header">
                      <span className="skill-name">{skill.name}</span>
                      <span className="tag">{skill.source}</span>
                    </div>

                    {skill.description ? (
                      <p className={cx('skill-desc', isLong && !expanded && 'is-clamped')}>
                        {skill.description}
                      </p>
                    ) : null}

                    <div className="skill-footer">
                      <span className="skill-path" title={skill.path}>
                        {formatDisplayPath(skill.path)}
                      </span>
                      {isLong ? (
                        <button
                          type="button"
                          className="skill-toggle"
                          aria-expanded={expanded}
                          onClick={() => toggleExpand(key)}
                        >
                          {expanded ? 'Less' : 'More'}
                        </button>
                      ) : null}
                    </div>
                  </div>

                  <IconButton
                    ghost
                    icon={copiedKey === key ? Check : Copy}
                    aria-label={`Copy path for ${skill.name}`}
                    title="Copy path"
                    onClick={() => copyPath(key, skill.path)}
                  />
                </div>
              );
            })}
          </div>
        )}
      </Section>

      <Section title="MCP servers" meta={context.mcpServers.length}>
        {context.mcpServers.length === 0 ? (
          <EmptyState title="No MCP servers found">
            Configure servers in Antigravity, OpenCode, Codex, or .mcp.json.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Server</th>
                  <th>Source</th>
                  <th>Transport</th>
                  <th>Status</th>
                  <th>Endpoint</th>
                </tr>
              </thead>
              <tbody>
                {context.mcpServers.map((srv) => (
                  <tr key={`${srv.source}:${srv.name}`}>
                    <td
                      className="mono col-nowrap"
                      style={{ color: 'var(--fg-strong)', fontWeight: 500 }}
                    >
                      {srv.name}
                    </td>
                    <td className="col-nowrap">
                      <span className="tag">{srv.source}</span>
                    </td>
                    <td className="mono col-nowrap">{srv.transport}</td>
                    <td className="col-nowrap">
                      {srv.excluded ? (
                        <StatusText tone="muted">Excluded</StatusText>
                      ) : srv.portable ? (
                        <StatusText tone="good">Portable</StatusText>
                      ) : (
                        <StatusText tone="warn">Host-only</StatusText>
                      )}
                    </td>
                    <td className="col-expand">
                      <div className="grid gap-0.5">
                        <span className="mono wrap">{srv.endpointLabel || '—'}</span>
                        {srv.note ? (
                          <span className="muted" style={{ fontSize: 'var(--text-xs)' }}>
                            {srv.note}
                          </span>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
    </div>
  );
}
