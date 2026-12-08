import { useSyncExternalStore } from 'react';

export const THEME_PREFERENCES = ['system', 'light', 'dark'] as const;
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

const storageKey = 'agent-mesh-theme';
const listeners = new Set<() => void>();
let activePreference: ThemePreference = 'system';

function isThemePreference(value: unknown): value is ThemePreference {
  return THEME_PREFERENCES.some((preference) => preference === value);
}

function applyPreference(preference: ThemePreference): void {
  if (preference === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = preference;
}

export function initTheme(): void {
  try {
    const saved = localStorage.getItem(storageKey);
    if (isThemePreference(saved)) activePreference = saved;
  } catch {
    // Ignore storage unavailability.
  }
  applyPreference(activePreference);
}

export function setThemePreference(preference: ThemePreference): void {
  activePreference = preference;
  applyPreference(preference);
  try {
    localStorage.setItem(storageKey, preference);
  } catch {
    // Ignore storage unavailability.
  }
  for (const notify of listeners) notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribe, () => activePreference);
}
