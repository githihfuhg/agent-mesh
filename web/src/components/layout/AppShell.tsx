import React from 'react';
import {
  Activity,
  Boxes,
  GitBranch,
  Layers,
  LayoutDashboard,
  Menu,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sun,
  type LucideIcon,
} from 'lucide-react';
import {
  THEME_PREFERENCES,
  setThemePreference,
  useThemePreference,
  type ThemePreference,
} from '../../shared/theme';
import { cx } from '../../shared/lib/cn';
import { Button, IconButton } from '../../shared/ui/ui';

export type NavTab = 'overview' | 'roles' | 'router' | 'context' | 'quota';

export interface CommandItem {
  id: string;
  title: string;
  detail: string;
  route: string;
  onSelect: () => void;
}

const themes: Record<ThemePreference, { label: string; icon: LucideIcon }> = {
  system: { label: 'Theme: system', icon: Monitor },
  light: { label: 'Theme: light', icon: Sun },
  dark: { label: 'Theme: dark', icon: Moon },
};

export function AppShell({
  activeTab,
  onSelectTab,
  providersCountLabel,
  rolesCount,
  routerEnabled,
  contextCount,
  blocksCount,
  commandItems,
  busy,
  dirty,
  saving,
  saveError,
  onRefresh,
  onSave,
  onDiscard,
  children,
}: {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  providersCountLabel: string;
  rolesCount: number;
  routerEnabled: boolean;
  contextCount: number;
  blocksCount: number;
  commandItems: CommandItem[];
  busy: boolean;
  dirty: boolean;
  saving: boolean;
  saveError: string | null;
  onRefresh: () => void;
  onSave: () => void;
  onDiscard: () => void;
  children: React.ReactNode;
}) {
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const [query, setQuery] = React.useState('');
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [activeIndex, setActiveIndex] = React.useState(0);

  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const commandWrapRef = React.useRef<HTMLDivElement>(null);

  const theme = useThemePreference();
  const nextTheme =
    THEME_PREFERENCES[(THEME_PREFERENCES.indexOf(theme) + 1) % THEME_PREFERENCES.length] ?? 'system';

  const navItems: Array<{
    id: NavTab;
    label: string;
    icon: LucideIcon;
    badge?: string | number;
    badgeWarn?: boolean;
  }> = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard, badge: providersCountLabel },
    { id: 'roles', label: 'Roles', icon: Layers, badge: rolesCount },
    { id: 'router', label: 'Router', icon: GitBranch, badge: routerEnabled ? 'On' : 'Off' },
    { id: 'context', label: 'Context', icon: Boxes, badge: contextCount > 0 ? contextCount : undefined },
    {
      id: 'quota',
      label: 'Quota & Ledger',
      icon: Activity,
      badge: blocksCount > 0 ? blocksCount : undefined,
      badgeWarn: blocksCount > 0,
    },
  ];

  const filteredCommands = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commandItems.slice(0, 8);
    return commandItems
      .filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          item.detail.toLowerCase().includes(q) ||
          item.route.toLowerCase().includes(q),
      )
      .slice(0, 10);
  }, [commandItems, query]);

  React.useEffect(() => {
    setActiveIndex(0);
  }, [query, searchOpen]);

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
        searchInputRef.current?.focus();
      } else if (e.key === 'Escape' && searchOpen) {
        setSearchOpen(false);
        searchInputRef.current?.blur();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [searchOpen]);

  React.useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (commandWrapRef.current && !commandWrapRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    return () => document.removeEventListener('mousedown', onPointerDown);
  }, []);

  const chooseCommand = (item: CommandItem) => {
    item.onSelect();
    setQuery('');
    setSearchOpen(false);
    setMobileMenuOpen(false);
  };

  return (
    <div className="app-shell">
      <div className="main" data-busy={busy ? 'true' : undefined}>
        <header className="topbar">
          <div className="brand-group">
            <IconButton
              className="desktop-navigation-toggle"
              icon={sidebarCollapsed ? PanelLeftOpen : PanelLeftClose}
              aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
              onClick={() => setSidebarCollapsed((c) => !c)}
            />
            <IconButton
              className="mobile-navigation-toggle"
              icon={Menu}
              aria-label="Toggle navigation"
              onClick={() => setMobileMenuOpen((o) => !o)}
            />
            <div className="brand">
              <div className="brand-mark" aria-hidden="true">
                AM
              </div>
              <span className="brand-title">agent-mesh</span>
            </div>
          </div>

          <div className="command-wrap" ref={commandWrapRef}>
            <div className={cx('command', searchOpen && 'is-open')}>
              <Search size={15} className="muted" aria-hidden="true" />
              <input
                ref={searchInputRef}
                id="globalSearch"
                type="search"
                value={query}
                placeholder="Jump to view, role, or provider..."
                onFocus={() => setSearchOpen(true)}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSearchOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveIndex((i) => Math.min(i + 1, Math.max(0, filteredCommands.length - 1)));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveIndex((i) => Math.max(i - 1, 0));
                  } else if (e.key === 'Enter' && filteredCommands[activeIndex]) {
                    e.preventDefault();
                    chooseCommand(filteredCommands[activeIndex]!);
                  }
                }}
              />
              <kbd className="mono muted" style={{ fontSize: '11px' }}>
                ⌘K
              </kbd>
            </div>

            {searchOpen ? (
              <div className="command-menu" role="listbox" aria-label="Quick jump">
                {filteredCommands.length === 0 ? (
                  <div className="command-empty">No matching navigation targets.</div>
                ) : (
                  filteredCommands.map((item, idx) => (
                    <button
                      key={item.id}
                      type="button"
                      className={cx('command-result', idx === activeIndex && 'is-active')}
                      onClick={() => chooseCommand(item)}
                    >
                      <span className="command-result-title">{item.title}</span>
                      <span className="command-result-route">{item.route}</span>
                      <span className="command-result-detail">{item.detail}</span>
                    </button>
                  ))
                )}
              </div>
            ) : null}
          </div>

          <div className="top-actions">
            <IconButton
              icon={themes[theme].icon}
              aria-label={themes[theme].label}
              title={themes[theme].label}
              onClick={() => setThemePreference(nextTheme)}
            />
            <IconButton
              icon={RefreshCw}
              loading={busy}
              aria-label="Refresh state"
              title="Refresh state"
              onClick={onRefresh}
            />
          </div>
        </header>

        <div className={cx('content', sidebarCollapsed && 'sidebar-collapsed')}>
          <aside className={cx('sidebar', mobileMenuOpen && 'mobile-open')}>
            <nav className="nav-section" aria-label="Primary navigation">
              {navItems.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="nav-button"
                    aria-current={activeTab === item.id ? 'page' : undefined}
                    onClick={() => {
                      onSelectTab(item.id);
                      setMobileMenuOpen(false);
                    }}
                  >
                    <Icon size={17} aria-hidden="true" />
                    <span className="nav-label truncate">{item.label}</span>
                    {item.badge !== undefined ? (
                      <span className={cx('pending-count', item.badgeWarn && 'warn')}>{item.badge}</span>
                    ) : null}
                  </button>
                );
              })}
            </nav>
          </aside>

          <main className="view-wrap">{children}</main>
        </div>

        {dirty ? (
          <div className="apply-dock-wrap">
            <div className="apply-dock" role="region" aria-label="Unsaved changes">
              <div className="min-w-0">
                <div style={{ fontWeight: 600, color: 'var(--fg-strong)' }}>Unsaved configuration changes</div>
                <div className="muted" style={{ fontSize: 'var(--text-xs)' }}>
                  {saveError ? <span style={{ color: 'var(--danger-text)' }}>{saveError}</span> : 'Save changes to update profiles.json'}
                </div>
              </div>
              <div className="action-row">
                <Button icon={RotateCcw} disabled={saving} onClick={onDiscard}>
                  Discard
                </Button>
                <Button primary icon={Save} loading={saving} onClick={onSave}>
                  Save changes
                </Button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
