import React from 'react';
import { Monitor, Moon, RefreshCw, Sun, type LucideIcon } from 'lucide-react';
import {
  THEME_PREFERENCES,
  setThemePreference,
  useThemePreference,
  type ThemePreference,
} from '../../shared/theme';
import { Button, IconButton } from '../../shared/ui/ui';

export type NavTab = 'providers' | 'roles' | 'router' | 'context' | 'quota' | 'activity';

const themes: Record<ThemePreference, { label: string; icon: LucideIcon }> = {
  system: { label: 'Theme: system', icon: Monitor },
  light: { label: 'Theme: light', icon: Sun },
  dark: { label: 'Theme: dark', icon: Moon },
};

export function AppShell({
  activeTab,
  onSelectTab,
  authErrorCount,
  activeBlocksCount,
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
  authErrorCount: number;
  activeBlocksCount: number;
  busy: boolean;
  dirty: boolean;
  saving: boolean;
  saveError: string | null;
  onRefresh: () => void;
  onSave: () => void;
  onDiscard: () => void;
  children: React.ReactNode;
}) {
  const theme = useThemePreference();
  const nextTheme =
    THEME_PREFERENCES[(THEME_PREFERENCES.indexOf(theme) + 1) % THEME_PREFERENCES.length] ?? 'system';

  const navItems: Array<{
    id: NavTab;
    label: string;
    alertCount?: number;
    alertTone?: 'danger' | 'warn';
  }> = [
    {
      id: 'providers',
      label: 'Providers',
      alertCount: authErrorCount > 0 ? authErrorCount : undefined,
      alertTone: 'danger',
    },
    { id: 'roles', label: 'Roles' },
    { id: 'router', label: 'Router' },
    { id: 'context', label: 'Context' },
    {
      id: 'quota',
      label: 'Quota',
      alertCount: activeBlocksCount > 0 ? activeBlocksCount : undefined,
      alertTone: 'warn',
    },
    { id: 'activity', label: 'Activity' },
  ];

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-left">
            <span className="brand-title">agent-mesh</span>
            <nav className="nav-tabs" aria-label="Primary">
              {navItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="nav-tab"
                  aria-current={activeTab === item.id ? 'page' : undefined}
                  onClick={() => onSelectTab(item.id)}
                >
                  <span>{item.label}</span>
                  {item.alertCount !== undefined ? (
                    <span className={`count-pill ${item.alertTone ?? ''}`}>{item.alertCount}</span>
                  ) : null}
                </button>
              ))}
            </nav>
          </div>

          <div className="topbar-right">
            {dirty ? (
              <div className="save-inline" role="region" aria-label="Unsaved changes">
                <Button ghost disabled={saving} onClick={onDiscard}>
                  Discard
                </Button>
                <Button primary loading={saving} onClick={onSave}>
                  Save
                </Button>
              </div>
            ) : null}

            <div className="action-row">
              <IconButton
                ghost
                icon={themes[theme].icon}
                aria-label={themes[theme].label}
                title={themes[theme].label}
                onClick={() => setThemePreference(nextTheme)}
              />
              <IconButton
                ghost
                icon={RefreshCw}
                loading={busy}
                aria-label="Refresh"
                title="Refresh"
                onClick={onRefresh}
              />
            </div>
          </div>
        </div>

        {saveError ? (
          <div className="save-error-bar" role="alert">
            <div className="save-error-inner">{saveError}</div>
          </div>
        ) : null}
      </header>

      <main className="view-wrap">{children}</main>
    </div>
  );
}
