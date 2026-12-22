import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { chatTitlesPath } from "./paths.ts";
import type { ChatTitleEntry, ChatTitleSource, ChatTitlesMap } from "./types.ts";

export type ChatHarnessKind = "antigravity" | "claude" | "codex" | "opencode";

export const MAX_CHAT_TITLE_LEN = 64;
export const MAX_STORED_CHAT_TITLES = 300;
export const DEFAULT_HOST_SYNC_TTL_MS = 20_000;
const DEFAULT_ANTIGRAVITY_TIMEOUT_MS = 900;
const MAX_INDIVIDUAL_GET_CONVERSATIONS = 5;
const MAX_CODEX_HISTORY_BYTES = 2 * 1024 * 1024;
const SAFE_SESSION_FILENAME_RE = /^[a-zA-Z0-9._-]{1,128}$/;

const SOURCE_PRIORITY: Record<ChatTitleSource, number> = {
  prompt: 1,
  judge: 2,
  host: 3,
  manual: 4,
};

export interface ChatTitleStoreOptions {
  titlesPath?: string;
  now?: string;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface AntigravityFetchOptions {
  conversations?: unknown[];
  env?: Record<string, string | undefined>;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}

export interface SyncHostChatTitlesOptions extends AntigravityFetchOptions {
  titlesPath?: string;
  homeDir?: string;
  ttlMs?: number;
  nowMs?: number;
  force?: boolean;
  /** Disable network/filesystem host discovery (useful in isolated tests). */
  disableHostDiscovery?: boolean;
}

interface HostSyncCacheEntry {
  syncedAtMs: number;
  checkedIds: Set<string>;
}

const hostSyncCache = new Map<string, HostSyncCacheEntry>();

export function resetHostTitleSyncCache(): void {
  hostSyncCache.clear();
}

function normalizeChatId(chatId?: string | null): string | undefined {
  if (typeof chatId !== "string") return undefined;
  const trimmed = chatId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeChatTitle(
  raw: string | undefined | null,
  maxLen = MAX_CHAT_TITLE_LEN,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  let cleaned = raw
    // Strip common prompt wrapper XML tags if a raw prompt slips in.
    .replace(/<\/?(?:USER_REQUEST|user_message|system|context)[^>]*>/gi, " ")
    // Collapse whitespace & control characters.
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Strip matching outer quotes first, then leading markdown heading / bullet prefixes.
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'")) ||
    (cleaned.startsWith("`") && cleaned.endsWith("`"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  cleaned = cleaned.replace(/^(?:#{1,6}\s+|[-*•]\s+)/, "").trim();

  if (!cleaned) return undefined;
  if (cleaned.length <= maxLen) return cleaned;

  const slice = cleaned.slice(0, Math.max(8, maxLen - 1));
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(maxLen * 0.55) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[\s.,;:!?-]+$/, "")}…`;
}

export function extractPromptSnippetTitle(prompt: string | undefined | null): string | undefined {
  if (typeof prompt !== "string") return undefined;
  const firstLine =
    prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("```") && !line.startsWith("<")) ??
    prompt;
  return normalizeChatTitle(firstLine, 52);
}

function isValidSource(val: unknown): val is ChatTitleSource {
  return val === "manual" || val === "host" || val === "judge" || val === "prompt";
}

function isValidHarness(val: unknown): val is ChatHarnessKind {
  return val === "antigravity" || val === "claude" || val === "codex" || val === "opencode";
}

export function loadChatTitles(titlesPath?: string): ChatTitlesMap {
  const path = titlesPath ?? chatTitlesPath();
  if (!existsSync(path)) return {};
  try {
    const raw = readFileSync(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: ChatTitlesMap = {};
    for (const [rawId, val] of Object.entries(parsed as Record<string, unknown>)) {
      const id = normalizeChatId(rawId);
      if (!id || !val || typeof val !== "object" || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      const title = normalizeChatTitle(typeof rec.title === "string" ? rec.title : undefined);
      const source = isValidSource(rec.source) ? rec.source : "prompt";
      if (!title) continue;
      const updatedAt =
        typeof rec.updatedAt === "string" && rec.updatedAt.trim()
          ? rec.updatedAt
          : new Date(0).toISOString();
      result[id] = {
        title,
        source,
        updatedAt,
        ...(isValidHarness(rec.harness) ? { harness: rec.harness } : {}),
      };
    }
    return result;
  } catch {
    return {};
  }
}

function pruneTitlesMap(map: ChatTitlesMap): ChatTitlesMap {
  const entries = Object.entries(map);
  if (entries.length <= MAX_STORED_CHAT_TITLES) return map;

  // Always preserve manual titles first, then keep most recently updated entries.
  entries.sort((a, b) => {
    const aManual = a[1].source === "manual" ? 1 : 0;
    const bManual = b[1].source === "manual" ? 1 : 0;
    if (aManual !== bManual) return bManual - aManual;
    return (Date.parse(b[1].updatedAt) || 0) - (Date.parse(a[1].updatedAt) || 0);
  });

  const next: ChatTitlesMap = {};
  for (const [id, entry] of entries.slice(0, MAX_STORED_CHAT_TITLES)) {
    next[id] = entry;
  }
  return next;
}

export function saveChatTitles(map: ChatTitlesMap, titlesPath?: string): void {
  const path = titlesPath ?? chatTitlesPath();
  const pruned = pruneTitlesMap(map);
  const tmpPath = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(pruned, null, 2)}\n`, "utf8");
    renameSync(tmpPath, path);
  } catch {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
  }
}

export function shouldUpdateChatTitle(
  existing: ChatTitleEntry | undefined,
  nextTitle: string,
  nextSource: ChatTitleSource,
): boolean {
  if (!existing) return true;
  if (nextSource === "manual") {
    return existing.source !== "manual" || existing.title !== nextTitle;
  }
  if (existing.source === "manual") return false;
  if (nextSource === "host") {
    // Always accept host updates (e.g. user renamed the chat in IDE sidebar).
    return existing.source !== "host" || existing.title !== nextTitle;
  }
  if (nextSource === "judge") {
    // Upgrade a raw prompt snippet to a concise judge title, but keep the opening
    // topic once a judge or host title is already established.
    return SOURCE_PRIORITY[existing.source] < SOURCE_PRIORITY.judge;
  }
  // nextSource === "prompt": only populate when no entry exists yet.
  return false;
}

export function upsertChatTitle(
  map: ChatTitlesMap,
  chatId: string | undefined | null,
  rawTitle: string | undefined | null,
  source: ChatTitleSource,
  opts?: { now?: string; harness?: ChatHarnessKind },
): ChatTitleEntry | null {
  const id = normalizeChatId(chatId);
  if (!id) return null;
  const title =
    source === "prompt" ? extractPromptSnippetTitle(rawTitle) : normalizeChatTitle(rawTitle);
  if (!title) return null;

  const existing = map[id];
  if (!shouldUpdateChatTitle(existing, title, source)) {
    return null;
  }

  const entry: ChatTitleEntry = {
    title,
    source,
    updatedAt: opts?.now ?? new Date().toISOString(),
    ...(opts?.harness ? { harness: opts.harness } : existing?.harness ? { harness: existing.harness } : {}),
  };
  map[id] = entry;
  return entry;
}

export function recordChatTitle(
  chatId: string | undefined | null,
  rawTitle: string | undefined | null,
  source: ChatTitleSource,
  opts?: ChatTitleStoreOptions & { harness?: ChatHarnessKind },
): ChatTitleEntry | null {
  const id = normalizeChatId(chatId);
  if (!id) return null;
  const path = opts?.titlesPath ?? chatTitlesPath();
  const current = loadChatTitles(path);
  const existing = current[id];
  const updated = upsertChatTitle(current, id, rawTitle, source, {
    now: opts?.now,
    harness: opts?.harness,
  });
  if (!updated) {
    return existing ?? null;
  }
  saveChatTitles(current, path);
  return updated;
}

export function setManualChatTitle(
  chatId: string | undefined | null,
  rawTitle: string | undefined | null,
  opts?: ChatTitleStoreOptions,
): ChatTitleEntry | null {
  return recordChatTitle(chatId, rawTitle, "manual", opts);
}

export function clearManualChatTitle(
  chatId: string | undefined | null,
  opts?: { titlesPath?: string },
): boolean {
  const id = normalizeChatId(chatId);
  if (!id) return false;
  const path = opts?.titlesPath ?? chatTitlesPath();
  const current = loadChatTitles(path);
  if (!current[id]) return false;
  delete current[id];
  saveChatTitles(current, path);
  return true;
}

function extractAntigravityTitleFromConversation(conv: unknown): { id?: string; title?: string } {
  if (!conv || typeof conv !== "object" || Array.isArray(conv)) return {};
  const rec = conv as Record<string, unknown>;
  const id = typeof rec.id === "string" ? normalizeChatId(rec.id) : undefined;
  const annotations =
    rec.annotations && typeof rec.annotations === "object" && !Array.isArray(rec.annotations)
      ? (rec.annotations as Record<string, unknown>)
      : undefined;
  const state =
    rec.state && typeof rec.state === "object" && !Array.isArray(rec.state)
      ? (rec.state as Record<string, unknown>)
      : undefined;

  const annotationTitle =
    typeof annotations?.title === "string" ? normalizeChatTitle(annotations.title) : undefined;
  const stateSummary =
    typeof state?.summary === "string" ? normalizeChatTitle(state.summary) : undefined;
  return {
    ...(id ? { id } : {}),
    ...(annotationTitle || stateSummary ? { title: annotationTitle ?? stateSummary } : {}),
  };
}

function antigravityEndpoint(env: Record<string, string | undefined>): {
  address: string;
  csrfToken: string;
} | null {
  const address = env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!address || !csrfToken) return null;
  return { address, csrfToken };
}

async function postAntigravityConversationRpc(
  method: "GetConversation" | "ListConversations",
  body: Record<string, unknown>,
  opts?: AntigravityFetchOptions,
): Promise<unknown | null> {
  const env = opts?.env ?? process.env;
  const endpoint = antigravityEndpoint(env);
  if (!endpoint) return null;

  const fetchFn = opts?.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== "function") return null;

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_ANTIGRAVITY_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `http://${endpoint.address}/product.v1.ConversationService/${method}`;
    const response = await fetchFn(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": endpoint.csrfToken,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchAntigravityConversationTitle(
  chatId: string,
  opts?: AntigravityFetchOptions,
): Promise<string | null> {
  const id = normalizeChatId(chatId);
  if (!id) return null;
  const data = await postAntigravityConversationRpc("GetConversation", { conversationId: id }, opts);
  if (!data) return null;
  const conv =
    data && typeof data === "object" && "conversation" in (data as Record<string, unknown>)
      ? (data as Record<string, unknown>).conversation
      : data;
  const { title } = extractAntigravityTitleFromConversation(conv);
  return title ?? null;
}

export async function listAntigravityConversations(opts?: AntigravityFetchOptions): Promise<unknown[]> {
  const data = await postAntigravityConversationRpc(
    "ListConversations",
    { pageSize: 100, includeArchived: true },
    opts,
  );
  if (!data || typeof data !== "object" || Array.isArray(data)) return [];
  const conversations = (data as Record<string, unknown>).conversations;
  return Array.isArray(conversations) ? conversations : [];
}

export async function fetchAntigravityConversationTitles(
  opts?: AntigravityFetchOptions,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const conversations = opts?.conversations ?? await listAntigravityConversations(opts);
  for (const conv of conversations) {
    const { id, title } = extractAntigravityTitleFromConversation(conv);
    if (id && title) {
      out.set(id, title);
    }
  }
  return out;
}

export function readClaudeSessionTitles(
  targetChatIds: Set<string>,
  opts?: { homeDir?: string },
): Map<string, string> {
  const out = new Map<string, string>();
  if (targetChatIds.size === 0) return out;
  const home = opts?.homeDir ?? homedir();
  const projectsDir = join(home, ".claude", "projects");
  if (!existsSync(projectsDir)) return out;

  try {
    const dirs = readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue;
      const indexPath = join(projectsDir, entry.name, "sessions-index.json");
      if (!existsSync(indexPath)) continue;
      try {
        const raw = readFileSync(indexPath, "utf8");
        const parsed = JSON.parse(raw) as unknown;
        const entries =
          parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).entries)
            ? ((parsed as Record<string, unknown>).entries as unknown[])
            : Array.isArray(parsed)
              ? parsed
              : [];
        for (const item of entries) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const id = normalizeChatId(
            typeof rec.sessionId === "string"
              ? rec.sessionId
              : typeof rec.id === "string"
                ? rec.id
                : undefined,
          );
          if (!id || !targetChatIds.has(id)) continue;
          const title =
            normalizeChatTitle(typeof rec.customTitle === "string" ? rec.customTitle : undefined) ??
            normalizeChatTitle(typeof rec.summary === "string" ? rec.summary : undefined) ??
            extractPromptSnippetTitle(
              typeof rec.firstPrompt === "string" ? rec.firstPrompt : undefined,
            );
          if (title) out.set(id, title);
        }
      } catch {
        // Skip malformed index file.
      }
      if (out.size >= targetChatIds.size) break;
    }
  } catch {
    // Ignore unreadable directory.
  }

  return out;
}

export function readOpenCodeSessionTitles(
  targetChatIds: Set<string>,
  opts?: { homeDir?: string },
): Map<string, string> {
  const out = new Map<string, string>();
  if (targetChatIds.size === 0) return out;
  const home = opts?.homeDir ?? homedir();
  const sessionRoot = join(home, ".local", "share", "opencode", "storage", "session");
  if (!existsSync(sessionRoot)) return out;

  const safeIds = [...targetChatIds].filter((id) => SAFE_SESSION_FILENAME_RE.test(id));
  if (safeIds.length === 0) return out;

  try {
    const buckets = readdirSync(sessionRoot, { withFileTypes: true });
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue;
      const bucketDir = join(sessionRoot, bucket.name);
      for (const id of safeIds) {
        if (out.has(id)) continue;
        const filePath = join(bucketDir, `${id}.json`);
        if (!existsSync(filePath)) continue;
        try {
          const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
          const rec = parsed as Record<string, unknown>;
          const title = normalizeChatTitle(typeof rec.title === "string" ? rec.title : undefined);
          if (title) out.set(id, title);
        } catch {
          // Skip malformed session file.
        }
      }
      if (out.size >= safeIds.length) break;
    }
  } catch {
    // Ignore unreadable directory.
  }

  return out;
}

export function readCodexSessionTitles(
  targetChatIds: Set<string>,
  opts?: { homeDir?: string },
): Map<string, string> {
  const out = new Map<string, string>();
  if (targetChatIds.size === 0) return out;
  const home = opts?.homeDir ?? homedir();
  const historyPath = join(home, ".codex", "history.jsonl");
  if (!existsSync(historyPath)) return out;

  try {
    const stat = statSync(historyPath);
    // Keep scanning bounded even on very large history files.
    if (stat.size > MAX_CODEX_HISTORY_BYTES) return out;
    const raw = readFileSync(historyPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const rec = parsed as Record<string, unknown>;
        const id = normalizeChatId(
          typeof rec.session_id === "string"
            ? rec.session_id
            : typeof rec.sessionId === "string"
              ? rec.sessionId
              : undefined,
        );
        if (!id || !targetChatIds.has(id) || out.has(id)) continue;
        const title = extractPromptSnippetTitle(typeof rec.text === "string" ? rec.text : undefined);
        if (title) out.set(id, title);
      } catch {
        // Ignore malformed JSONL line.
      }
      if (out.size >= targetChatIds.size) break;
    }
  } catch {
    // Ignore unreadable file.
  }

  return out;
}

export async function syncHostChatTitles(
  chatIds: Array<string | null | undefined>,
  opts?: SyncHostChatTitlesOptions,
): Promise<{ titles: ChatTitlesMap; updated: number }> {
  const path = opts?.titlesPath ?? chatTitlesPath();
  const titles = loadChatTitles(path);
  if (opts?.disableHostDiscovery) {
    return { titles, updated: 0 };
  }

  const normalizedIds = Array.from(
    new Set(chatIds.map((id) => normalizeChatId(id)).filter((id): id is string => Boolean(id))),
  );
  if (normalizedIds.length === 0) {
    return { titles, updated: 0 };
  }

  const env = opts?.env ?? process.env;
  const nowMs = opts?.nowMs ?? Date.now();
  const ttlMs = opts?.ttlMs ?? DEFAULT_HOST_SYNC_TTL_MS;
  const cacheKey = `${path}\0${env.ANTIGRAVITY_LS_ADDRESS ?? ""}\0${opts?.homeDir ?? ""}`;
  const cached = hostSyncCache.get(cacheKey);
  const hasUncheckedId = cached
    ? normalizedIds.some((id) => !cached.checkedIds.has(id))
    : true;

  if (!opts?.force && cached && nowMs - cached.syncedAtMs < ttlMs && !hasUncheckedId) {
    return { titles, updated: 0 };
  }

  // Only attempt to update chats that aren't pinned by a manual title.
  const mutableIds = normalizedIds.filter((id) => titles[id]?.source !== "manual");
  if (mutableIds.length === 0) {
    hostSyncCache.set(cacheKey, {
      syncedAtMs: nowMs,
      checkedIds: new Set(normalizedIds),
    });
    return { titles, updated: 0 };
  }

  const nowIso = new Date(nowMs).toISOString();
  const discovered = new Map<string, { title: string; harness: ChatHarnessKind }>();

  const applyHostTitle = (id: string, title: string, harness: ChatHarnessKind) => {
    const normalized = normalizeChatTitle(title);
    if (!normalized) return;
    if (!shouldUpdateChatTitle(titles[id], normalized, "host")) return;
    discovered.set(id, { title: normalized, harness });
    titles[id] = {
      title: normalized,
      source: "host",
      updatedAt: nowIso,
      harness,
    };
  };

  // 1. Antigravity ConversationService (single batch call + bounded GetConversation for misses).
  if (antigravityEndpoint(env)) {
    const listed = await fetchAntigravityConversationTitles({
      conversations: opts?.conversations,
      env,
      fetchFn: opts?.fetchFn,
      timeoutMs: opts?.timeoutMs,
    });
    const missingFromList: string[] = [];
    for (const id of mutableIds) {
      const found = listed.get(id);
      if (found) {
        applyHostTitle(id, found, "antigravity");
      } else if (titles[id]?.source !== "host") {
        missingFromList.push(id);
      }
    }
    if (missingFromList.length > 0 && missingFromList.length <= MAX_INDIVIDUAL_GET_CONVERSATIONS) {
      const lookups = await Promise.all(
        missingFromList.map(async (id) => ({
          id,
          title: await fetchAntigravityConversationTitle(id, {
            env,
            fetchFn: opts?.fetchFn,
            timeoutMs: opts?.timeoutMs,
          }),
        })),
      );
      for (const item of lookups) {
        if (item.title) applyHostTitle(item.id, item.title, "antigravity");
      }
    }
  }

  // 2. Local filesystem session indexes (Claude Code, OpenCode, Codex) for remaining chats.
  const remainingForDisk = new Set(
    mutableIds.filter((id) => titles[id]?.source !== "host"),
  );

  if (remainingForDisk.size > 0) {
    const claudeTitles = readClaudeSessionTitles(remainingForDisk, { homeDir: opts?.homeDir });
    for (const [id, title] of claudeTitles) {
      applyHostTitle(id, title, "claude");
      remainingForDisk.delete(id);
    }
  }

  if (remainingForDisk.size > 0) {
    const opencodeTitles = readOpenCodeSessionTitles(remainingForDisk, { homeDir: opts?.homeDir });
    for (const [id, title] of opencodeTitles) {
      applyHostTitle(id, title, "opencode");
      remainingForDisk.delete(id);
    }
  }

  if (remainingForDisk.size > 0) {
    const codexTitles = readCodexSessionTitles(remainingForDisk, { homeDir: opts?.homeDir });
    for (const [id, title] of codexTitles) {
      applyHostTitle(id, title, "codex");
      remainingForDisk.delete(id);
    }
  }

  let updated = 0;
  let mergedTitles = titles;
  if (discovered.size > 0) {
    // Reload latest persisted titles before merging so concurrent manual renames
    // or overlapping syncs are never overwritten by a stale pre-RPC snapshot.
    const latest = loadChatTitles(path);
    for (const [id, entry] of discovered) {
      if (upsertChatTitle(latest, id, entry.title, "host", { now: nowIso, harness: entry.harness })) {
        updated++;
      }
    }
    if (updated > 0) {
      saveChatTitles(latest, path);
    }
    mergedTitles = latest;
  } else {
    mergedTitles = loadChatTitles(path);
  }

  hostSyncCache.set(cacheKey, {
    syncedAtMs: nowMs,
    checkedIds: new Set(normalizedIds),
  });

  return { titles: mergedTitles, updated };
}
