import type {
  ContextSyncResponse,
  ProfilesConfig,
  ProviderStatus,
  QuotaEntry,
  RouterTestResponse,
  StateResponse,
  WorktreesCleanResponse,
} from './types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(text || `HTTP ${res.status}`);
  }
  if (!res.ok) {
    const errObj = parsed as { error?: string } | null;
    throw new Error(errObj?.error || `HTTP ${res.status}`);
  }
  return parsed as T;
}

export function fetchState(): Promise<StateResponse> {
  return requestJson<StateResponse>('/api/state');
}

export function rescanProviders(): Promise<{ providers: ProviderStatus[] }> {
  return requestJson<{ providers: ProviderStatus[] }>('/api/providers/rescan', {
    method: 'POST',
  });
}

export function saveConfig(config: ProfilesConfig): Promise<{ ok: boolean; savedTo: string; config: ProfilesConfig }> {
  return requestJson('/api/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
}

export function clearQuota(key?: string): Promise<{ ok: boolean; quotaState: Record<string, QuotaEntry> }> {
  return requestJson('/api/quota/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(key ? { key } : {}),
  });
}

export function testRouter(task: string, role: string): Promise<RouterTestResponse> {
  return requestJson('/api/router/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ task, role }),
  });
}

export function syncContext(): Promise<ContextSyncResponse> {
  return requestJson('/api/context/sync', {
    method: 'POST',
  });
}

export function cleanWorktrees(opts?: {
  worktreePath?: string;
  deleteBranches?: boolean;
}): Promise<WorktreesCleanResponse> {
  return requestJson('/api/worktrees/clean', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(opts ?? {}),
  });
}
