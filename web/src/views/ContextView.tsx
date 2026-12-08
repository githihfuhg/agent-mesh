import React from 'react';
import { RefreshCw, Search, Server, Sparkles } from 'lucide-react';
import type { ContextSnapshot, InheritanceConfig, ProfilesConfig } from '../api/types';
import {
  Button,
  Checkbox,
  EmptyState,
  FormField,
  Panel,
  StateBand,
  StatusText,
  ViewHeader,
} from '../shared/ui/ui';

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

  return (
    <div className="view">
      <ViewHeader
        title="Context Inheritance"
        copy="Inherit host skills, workspace rules, and portable MCP servers across delegated CLI runners."
      >
        <Button primary icon={RefreshCw} loading={syncing} onClick={onSync}>
          Sync skills across CLIs
        </Button>
      </ViewHeader>

      {syncNotice ? <StateBand tone="good">{syncNotice}</StateBand> : null}

      <Panel
        title="Inheritance policy"
        actions={
          <Checkbox
            checked={inheritance.enabled}
            onCheckedChange={(checked) => updateInheritance((c) => ({ ...c, enabled: checked }))}
          >
            Enable host context inheritance
          </Checkbox>
        }
      >
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <Checkbox
            checked={inheritance.inlineMatchedSkills}
            disabled={!inheritance.enabled}
            onCheckedChange={(checked) =>
              updateInheritance((c) => ({ ...c, inlineMatchedSkills: checked }))
            }
          >
            Auto-inline UI & requested skills
          </Checkbox>
          <Checkbox
            checked={inheritance.includeSkillsIndex}
            disabled={!inheritance.enabled}
            onCheckedChange={(checked) =>
              updateInheritance((c) => ({ ...c, includeSkillsIndex: checked }))
            }
          >
            Inject compact skills index
          </Checkbox>
          <Checkbox
            checked={inheritance.includeProjectRules}
            disabled={!inheritance.enabled}
            onCheckedChange={(checked) =>
              updateInheritance((c) => ({ ...c, includeProjectRules: checked }))
            }
          >
            Include project rules (AGENTS.md / CLAUDE.md)
          </Checkbox>
          <Checkbox
            checked={inheritance.bridgeMcpToRunners}
            disabled={!inheritance.enabled}
            onCheckedChange={(checked) =>
              updateInheritance((c) => ({ ...c, bridgeMcpToRunners: checked }))
            }
          >
            Bridge portable MCP servers to worker CLIs
          </Checkbox>
        </div>

        <div className="fields-grid-2 pt-2">
          <FormField
            id="exclude-mcp"
            label="Excluded MCP servers"
            hintTooltip="Comma-separated server names to never bridge. agent-mesh is always excluded to prevent recursion."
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
            hintTooltip="Additional comma-separated directories containing <skill>/SKILL.md folders."
          >
            <input
              id="extra-skill-dirs"
              type="text"
              className="mono"
              placeholder="/path/to/custom/skills"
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
      </Panel>

      <Panel
        title={`Skills (${context.skills.length})`}
        subtitle="Discovered across workspace, Antigravity plugins, ~/.agents/skills, Codex, Claude, and OpenCode."
        actions={
          <div
            className="command"
            style={{ width: '240px', height: '32px', gridTemplateColumns: '16px minmax(0, 1fr)' }}
          >
            <Search size={14} className="muted" aria-hidden="true" />
            <input
              type="search"
              value={skillFilter}
              placeholder="Filter skills..."
              onChange={(e) => setSkillFilter(e.target.value)}
            />
          </div>
        }
      >
        {filteredSkills.length === 0 ? (
          <EmptyState icon={Sparkles} title="No matching skills">
            Add skills under ~/.agents/skills or click Sync skills across CLIs.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Skill</th>
                  <th>Source</th>
                  <th>Description</th>
                  <th>Location</th>
                </tr>
              </thead>
              <tbody>
                {filteredSkills.map((skill) => (
                  <tr key={`${skill.source}:${skill.name}`}>
                    <td data-label="Skill" className="mono" style={{ fontWeight: 600 }}>
                      {skill.name}
                    </td>
                    <td data-label="Source">
                      <span className="tag">{skill.source}</span>
                    </td>
                    <td data-label="Description">{skill.description || '—'}</td>
                    <td data-label="Location" className="mono muted wrap">
                      {skill.path}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel
        title={`MCP Servers (${context.mcpServers.length})`}
        subtitle="Secrets (env vars and headers) are redacted from previews and only forwarded to local child processes when bridged."
      >
        {context.mcpServers.length === 0 ? (
          <EmptyState icon={Server} title="No host MCP servers discovered">
            Configure MCP servers in Antigravity, OpenCode, Codex, or workspace .mcp.json.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Server</th>
                  <th>Source</th>
                  <th>Transport</th>
                  <th>Portability</th>
                  <th>Endpoint / Note</th>
                </tr>
              </thead>
              <tbody>
                {context.mcpServers.map((srv) => (
                  <tr key={`${srv.source}:${srv.name}`}>
                    <td
                      data-label="Server"
                      className="mono"
                      style={{ fontWeight: 600, whiteSpace: 'nowrap' }}
                    >
                      {srv.name}
                    </td>
                    <td data-label="Source">
                      <span className="tag">{srv.source}</span>
                    </td>
                    <td data-label="Transport" className="mono">
                      {srv.transport}
                    </td>
                    <td data-label="Portability">
                      {srv.excluded ? (
                        <StatusText tone="muted">Excluded</StatusText>
                      ) : srv.portable ? (
                        <StatusText tone="good">Portable</StatusText>
                      ) : (
                        <StatusText tone="warn">Host-only</StatusText>
                      )}
                    </td>
                    <td data-label="Endpoint">
                      <div className="grid gap-0.5">
                        <span className="mono wrap">{srv.endpointLabel || '—'}</span>
                        {srv.note ? <span className="muted">{srv.note}</span> : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
