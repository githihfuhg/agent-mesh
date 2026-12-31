import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { resolveAttachments } from "../attachments.ts";
import { localNativeRuns, mergeMonitorRows, nativeRows, type NativeChild } from "../native-monitor.ts";
import {
  clearManualChatTitle,
  listAntigravityConversations,
  loadChatTitles,
  setManualChatTitle,
  syncHostChatTitles,
  type SyncHostChatTitlesOptions,
} from "../chat-titles.ts";
import {
  loadProfiles,
  resolveInheritanceConfig,
  resolveRouterConfig,
  resolveWorktreeConfig,
  RunnerKindSchema,
  VariantLevelSchema,
} from "../config.ts";
import { captureContextSnapshot } from "../context.ts";
import { chatTitlesPath, repoRoot } from "../paths.ts";
import { applyPreset, deleteUserPreset, listPresets, saveUserPreset } from "../presets.ts";
import { discoverProviders } from "../providers.ts";
import { isCoolingDown, loadQuotaState } from "../quota.ts";
import { readQuotaBudget, refreshQuotaBudget, startQuotaMonitorPoller } from "../quota-monitor.ts";
import { computeOutputSpeed, formatOutputSpeed, roundOutputSpeed } from "../speed.ts";
import { executeWithFallback, type RunTargetFn } from "../runners/index.ts";
import {
  findLiveRun,
  chatRunsFilePath,
  formatChatLabel,
  generateRunId,
  listLiveRuns,
  readScopedRunLog,
  summarizeChats,
  updateLiveRun,
  type LiveRunsStoreOptions,
} from "../runs.ts";
import type { ChatSummary, ChatTitlesMap, LiveRunRecord, ProfilesConfig, ProviderStatus } from "../types.ts";
import {
  createIsolatedWorktree,
  finalizeIsolatedWorktree,
  listManagedWorktrees,
  pruneManagedWorktrees,
  removeIsolatedWorktree,
} from "../worktree.ts";
import {
  DEFAULT_MCP_START_WAIT_MS,
  DEFAULT_MCP_WAIT_WINDOW_MS,
  MAX_MCP_WAIT_WINDOW_MS,
  McpJobRegistry,
  type ManagedMcpJob,
  type McpToolResponse,
} from "./jobs.ts";

const overrideRoleSchema = z.boolean().optional().describe(
  "For checker, architect, security, and other neverDowngrade roles, set true only if the user explicitly requested overriding the saved target for this call.",
);

function isProtectedRole(targetRole: string, config: ProfilesConfig): boolean {
  return (
    targetRole === "checker" ||
    targetRole === "architect" ||
    targetRole === "security" ||
    Boolean(config.roles[targetRole]?.neverDowngrade)
  );
}

let providerCache: { at: number; providers: ProviderStatus[] } | null = null;
const PROVIDER_CACHE_TTL_MS = 60_000;

async function getCachedProviders(refresh: boolean): Promise<{
  providers: ProviderStatus[];
  cached: boolean;
}> {
  const now = Date.now();
  if (!refresh && providerCache && now - providerCache.at < PROVIDER_CACHE_TTL_MS) {
    return { providers: providerCache.providers, cached: true };
  }
  const providers = await discoverProviders();
  providerCache = { at: now, providers };
  return { providers, cached: false };
}

const NESTED_AGENT_MESH_DISABLED_MESSAGE =
  "Nested agent-mesh delegation is disabled inside an agent-mesh worker subagent. Execute this task directly using local tools.";

function nestedSubagentDelegationResponse(): McpToolResponse {
  return {
    isError: true,
    content: [{ type: "text", text: NESTED_AGENT_MESH_DISABLED_MESSAGE }],
  };
}

export function buildResearchPrompt(query: string, paths?: string[]): string {
  const scope =
    paths && paths.length > 0 ? `\nFocus paths:\n${paths.map((p) => `- ${p}`).join("\n")}` : "";
  return [
    "You are a read-only codebase research subagent.",
    "Do NOT edit, create, or delete any files.",
    "Return only concise, factual findings with exact `path:line` citations and short code identifiers.",
    "Skip filler, preamble, and general advice.",
    scope,
    `\nResearch query:\n${query}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function errorResponse(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export const SUBAGENTS_APP_URI = "ui://agent-mesh/subagents.html";
export const GLOBAL_APP_URI = "ui://agent-mesh/global.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

const MONITOR_PANE_META = {
  "openai/ui": { entrypoints: [{ type: "thread" }] },
  ui: { resourceUri: SUBAGENTS_APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [{ type: "aux_pane", title: "Agent Mesh" }],
  },
};

const GLOBAL_MONITOR_META = {
  "openai/ui": { entrypoints: [{ type: "global" }] },
  ui: {
    resourceUri: GLOBAL_APP_URI,
    visibility: ["app"],
  },
  "com.google.antigravity/ui": {
    entrypoints: [{ type: "global", title: "Agent Mesh" }],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

function normalizeChatId(chatId?: string): string | undefined {
  const trimmed = chatId?.trim();
  return trimmed ? trimmed : undefined;
}

export function extractChatIdFromExtra(extra: unknown): string | undefined {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return undefined;
  const meta = (extra as Record<string, unknown>)._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const m = meta as Record<string, unknown>;
  const candidates = [
    m.conversationId,
    m["com.google.antigravity/conversationId"],
    m.chatId,
    m.threadId,
    m["openai/threadId"],
    m["openai/conversationId"],
    m.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string") {
      const normalized = normalizeChatId(candidate);
      if (normalized) return normalized;
    }
  }
  return undefined;
}

export function loadSubagentsAppHtml(): string {
  const override = process.env.AGENT_MESH_APP_HTML?.trim();
  const candidates = [
    ...(override ? [override] : []),
    join(repoRoot(), "dist", "mcp-app", "subagents.html"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px">Agent Mesh UI bundle not built yet. Run <code>bun run build:mcp-app</code>.</body></html>`;
}

function readPresetsSummary(profilesPath?: string): {
  activePreset: string | null;
  presets: Array<{ id: string; name: string; active: boolean }>;
} {
  let activePreset: string | null = null;
  let presets: Array<{ id: string; name: string; active: boolean }> = [];
  try {
    const { config } = loadProfiles(profilesPath);
    activePreset = config.activePreset ?? null;
    presets = listPresets({ activePreset: config.activePreset }).map((p) => ({
      id: p.id,
      name: p.name,
      active: p.active,
    }));
  } catch {
    // Fallback if profiles unreadable.
  }
  return { activePreset, presets };
}

function resolveTitlesPath(
  explicitTitlesPath?: string,
  runsStore?: LiveRunsStoreOptions,
): string {
  if (explicitTitlesPath) return explicitTitlesPath;
  if (runsStore?.runsPath) return join(dirname(runsStore.runsPath), "chat-titles.json");
  if (runsStore?.chatsDir) return join(dirname(runsStore.chatsDir), "chat-titles.json");
  return chatTitlesPath();
}

// Only explicit host parent links establish ownership. Never infer it from cwd or title.
export function antigravityRuns(conversations: unknown[], scope?: string) {
  const children: NativeChild[] = [];
  for (const raw of conversations) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    const state = c.state as Record<string, unknown> | undefined;
    const annotations = c.annotations as Record<string, unknown> | undefined;
    const parent = c.parentConversationId ?? state?.parentConversationId;
    if (typeof c.id !== "string" || !c.id || typeof parent !== "string" || !parent) continue;
    const status = String(state?.status ?? c.status).toLowerCase();
    const started = Date.parse(String(c.createTime ?? c.createdAt));
    const updated = Date.parse(String(c.updateTime ?? c.updatedAt));
    if (!Number.isFinite(started)) continue;
    children.push({
      id: c.id, parent, role: "agent", task: String(annotations?.title ?? state?.summary ?? "Subagent"),
      started, updated: Number.isFinite(updated) ? updated : started,
      status: status === "running" ? "running" : status === "completed" ? "ok" :
        status === "failed" ? "failed" : "unknown",
    });
  }
  return nativeRows("antigravity", children, scope);
}

const ANTIGRAVITY_CONVERSATIONS_CACHE_TTL_MS = 15_000;
const ANTIGRAVITY_CONVERSATIONS_COLD_TIMEOUT_MS = 150;
const LOCAL_NATIVE_RUNS_CACHE_TTL_MS = 4_000;
const DEFAULT_TITLE_SYNC_TIMEOUT_MS = 150;
const MCP_ACTIVITY_FRESH_MS = 30_000;

interface MonitorSnapshotRuntime {
  getAntigravityConversations: (opts?: SyncHostChatTitlesOptions) => Promise<unknown[]>;
  getLocalNativeRuns: (scope: string | undefined, homeDir?: string) => LiveRunRecord[];
  syncTitles: (
    chatIds: Array<string | null | undefined>,
    opts?: SyncHostChatTitlesOptions,
  ) => Promise<ChatTitlesMap>;
}

async function monitorData(
  mesh: LiveRunRecord[],
  scope: string | undefined,
  store?: LiveRunsStoreOptions,
  opts?: SyncHostChatTitlesOptions,
  runtime?: MonitorSnapshotRuntime,
) {
  if (opts?.disableHostDiscovery || (store && !opts?.homeDir)) return { runs: mesh, opts };
  const conversations = runtime
    ? await runtime.getAntigravityConversations(opts)
    : await listAntigravityConversations(opts);
  const native = runtime
    ? runtime.getLocalNativeRuns(scope, opts?.homeDir)
    : localNativeRuns(scope, opts?.homeDir);
  return {
    runs: mergeMonitorRows(mesh, native, antigravityRuns(conversations, scope)),
    opts: { ...opts, conversations },
  };
}

async function buildChatMonitorSnapshot(
  chatId: string | undefined,
  focusedRunId?: string,
  runsStore?: LiveRunsStoreOptions,
  profilesPath?: string,
  titlesSyncOpts?: SyncHostChatTitlesOptions,
  includeNative = true,
  runtime?: MonitorSnapshotRuntime,
) {
  const { activePreset, presets } = readPresetsSummary(profilesPath);
  const normalizedChatId = normalizeChatId(chatId);
  if (!normalizedChatId) {
    return {
      scope: "chat" as const,
      chatId: null,
      needsChatId: true,
      runs: [] as LiveRunRecord[],
      activePreset,
      presets,
    };
  }
  const mesh = listLiveRuns({ ...runsStore, scope: "chat", chatId: normalizedChatId });
  const { runs, opts } = includeNative
    ? await monitorData(mesh, normalizedChatId, runsStore, titlesSyncOpts, runtime)
    : { runs: mesh, opts: titlesSyncOpts };
  const titles = runtime
    ? await runtime.syncTitles([normalizedChatId], opts)
    : (await syncHostChatTitles([normalizedChatId], opts)).titles;
  const titleEntry = titles[normalizedChatId];
  const latestCwd = runs[0]?.cwd;
  const chatLabel = formatChatLabel(normalizedChatId, latestCwd, titleEntry?.title);
  const verifiedFocusedRunId =
    focusedRunId && runs.some((r) => r.id === focusedRunId)
      ? focusedRunId
      : undefined;
  const quotaBudget = readQuotaBudget();
  return {
    scope: "chat" as const,
    chatId: normalizedChatId,
    ...(titleEntry ? { chatTitle: titleEntry.title } : {}),
    chatLabel,
    needsChatId: false,
    runs,
    activePreset,
    presets,
    ...(quotaBudget ? { quotaBudgets: Object.values(quotaBudget.pools) } : {}),
    ...(verifiedFocusedRunId ? { focusedRunId: verifiedFocusedRunId } : {}),
  };
}

async function buildGlobalMonitorSnapshot(
  selectedChatId?: string,
  focusedRunId?: string,
  runsStore?: LiveRunsStoreOptions,
  profilesPath?: string,
  titlesSyncOpts?: SyncHostChatTitlesOptions,
  runtime?: MonitorSnapshotRuntime,
) {
  const { activePreset, presets } = readPresetsSummary(profilesPath);
  const mesh = listLiveRuns({ ...runsStore, scope: "global", chatId: undefined });
  const { runs: allRuns, opts } = await monitorData(mesh, undefined, runsStore, titlesSyncOpts, runtime);
  const chatIds = allRuns.map((r) => r.chatId);
  const titles = runtime
    ? await runtime.syncTitles(chatIds, opts)
    : (await syncHostChatTitles(chatIds, opts)).titles;
  const chats: ChatSummary[] = summarizeChats(allRuns, titles);
  const normalizedSelected = normalizeChatId(selectedChatId) ?? null;
  const runs =
    normalizedSelected === "__unassigned__"
      ? allRuns.filter((r) => !normalizeChatId(r.chatId))
      : normalizedSelected
        ? allRuns.filter((r) => normalizeChatId(r.chatId) === normalizedSelected)
        : allRuns;
  const verifiedFocusedRunId =
    focusedRunId && runs.some((r) => r.id === focusedRunId)
      ? focusedRunId
      : undefined;
  const quotaBudget = readQuotaBudget();
  return {
    scope: "global" as const,
    runs,
    chats,
    selectedChatId: normalizedSelected,
    activePreset,
    presets,
    ...(quotaBudget ? { quotaBudgets: Object.values(quotaBudget.pools) } : {}),
    ...(verifiedFocusedRunId ? { focusedRunId: verifiedFocusedRunId } : {}),
  };
}

function parseChangedFilesFromDiffStat(diffStat: string | undefined, cwd: string): string[] {
  if (!diffStat) return [];
  const files: string[] = [];
  for (const line of diffStat.split(/\r?\n/)) {
    const m = /^\s*([^|]+?)\s*\|\s*\d+/.exec(line);
    if (m?.[1]) {
      const rel = m[1].trim();
      if (rel && !rel.includes("=>")) {
        files.push(rel.startsWith("/") ? rel : join(cwd, rel));
      }
    }
  }
  return files.slice(0, 20);
}

function sendProgressNotificationBestEffort(
  extra: unknown,
  elapsedMs: number,
  role: string,
  runId: string,
): void {
  if (!extra || typeof extra !== "object") return;
  const rec = extra as {
    _meta?: Record<string, unknown>;
    sendNotification?: (notification: unknown) => Promise<void>;
  };
  const progressToken = rec._meta?.progressToken;
  if (
    (typeof progressToken !== "string" && typeof progressToken !== "number") ||
    typeof rec.sendNotification !== "function"
  ) {
    return;
  }
  void rec
    .sendNotification({
      method: "notifications/progress",
      params: {
        progressToken,
        progress: Math.round(elapsedMs / 1000),
        message: `agent-mesh ${role} (${runId}) running (${Math.round(elapsedMs / 1000)}s)`,
      },
    })
    .catch(() => undefined);
}

function buildRunningJobResponse(
  job: ManagedMcpJob,
  elapsedMs: number,
  runsStore?: LiveRunsStoreOptions,
): McpToolResponse {
  const totalElapsedMs = Math.max(elapsedMs, Date.now() - job.startedAtMs);
  const scopedOpts: LiveRunsStoreOptions & { scope: "chat" | "global" } = job.chatId
    ? { ...runsStore, scope: "chat", chatId: job.chatId }
    : { ...runsStore, scope: "global", chatId: undefined };
  const live = findLiveRun(job.runId, scopedOpts);
  const waitArgsHint = job.chatId
    ? `{ runId: "${job.runId}", chatId: "${job.chatId}" }`
    : `{ runId: "${job.runId}" }`;
  const summary = {
    status: "running" as const,
    runId: job.runId,
    ...(job.chatId ? { chatId: job.chatId } : {}),
    op: job.op,
    role: job.role,
    ...(live?.runner ? { runner: live.runner } : {}),
    ...(live?.model ? { model: live.model } : {}),
    ...(live?.variant ? { variant: live.variant } : {}),
    ...(live?.attempt ? { attempt: live.attempt } : {}),
    ...(live?.fallbackUsed !== undefined ? { fallbackUsed: live.fallbackUsed } : {}),
    ...(live?.worktreeBranch ? { worktreeBranch: live.worktreeBranch } : {}),
    elapsedMs: totalElapsedMs,
    ...(live?.logTail ? { logTail: live.logTail.slice(-1500) } : {}),
    nextAction: `Subagent is still running in the background. Call mesh_wait(${waitArgsHint}) (or batch multiple runs with mesh_wait({ runIds: [...], chatId })) to continue waiting for completion without restarting it.`,
  };

  return {
    content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }],
    structuredContent: {
      status: "running",
      runId: job.runId,
      ...(job.chatId ? { chatId: job.chatId } : {}),
      ok: true,
      role: job.role,
      ...(live?.runner ? { runner: live.runner } : {}),
      ...(live?.model ? { model: live.model } : {}),
      elapsedMs: totalElapsedMs,
    },
  };
}

export function createAgentMeshServer(opts?: {
  runsStore?: LiveRunsStoreOptions;
  profilesPath?: string;
  titlesPath?: string;
  chatTitlesSync?: Omit<SyncHostChatTitlesOptions, "titlesPath">;
  titleSyncTimeoutMs?: number;
  waitWindowMs?: number;
  runTargetFn?: RunTargetFn;
  quotaPath?: string;
  ledgerFilePath?: string;
}): McpServer {
  const runsStore = opts?.runsStore;
  const profilesPath = opts?.profilesPath;
  const waitWindowMs = opts?.waitWindowMs ?? DEFAULT_MCP_WAIT_WINDOW_MS;
  const startWaitWindowMs = opts?.waitWindowMs ?? DEFAULT_MCP_START_WAIT_MS;
  const maxWaitWindowMs = Math.max(MAX_MCP_WAIT_WINDOW_MS, waitWindowMs);
  const runTargetFn = opts?.runTargetFn;
  const quotaPath = opts?.quotaPath;
  const ledgerFilePath = opts?.ledgerFilePath;
  const jobRegistry = new McpJobRegistry();
  const titlesPath = resolveTitlesPath(opts?.titlesPath, runsStore);
  const activityDir = join(dirname(titlesPath), "mcp-activity");
  let mcpActivitySeq = 0;
  const mcpActivityByChatId = new Map<
    string,
    { seq: number; at: number; monitorAt?: number; cwd?: string }
  >();
  const monitorActivityFilePath = (chatId: string): string =>
    chatRunsFilePath(chatId, activityDir).replace(/\.json$/, ".monitor.json");
  const recordChatMcpActivity = (
    chatId: string | undefined,
    cwd?: string,
    activityOpts?: { monitor?: boolean },
  ): void => {
    const normalized = normalizeChatId(chatId);
    if (!normalized || normalized === "__unassigned__") return;
    mcpActivitySeq += 1;
    const now = Date.now();
    const prev = mcpActivityByChatId.get(normalized);
    const activityPath = chatRunsFilePath(normalized, activityDir);
    const monitorAt = activityOpts?.monitor ? now : prev?.monitorAt;
    const activity = {
      seq: mcpActivitySeq,
      at: now,
      ...(monitorAt !== undefined ? { monitorAt } : {}),
      cwd: cwd?.trim() || prev?.cwd,
    };
    mcpActivityByChatId.set(normalized, activity);
    // A monitor can be connected to another stdio server even before a run starts.
    // Persist general activity (<hash>.json) and explicit mesh_monitor (<hash>.monitor.json)
    // in separate files so non-monitor calls in one process can never clobber monitorAt
    // written by another process.
    try {
      mkdirSync(activityDir, { recursive: true });
      const tmpSuffix = `.${process.pid}.${mcpActivitySeq}.tmp`;
      if (activityOpts?.monitor) {
        const monPath = monitorActivityFilePath(normalized);
        const monTmp = monPath + tmpSuffix;
        writeFileSync(
          monTmp,
          JSON.stringify({ chatId: normalized, monitorAt: now }),
          { mode: 0o600 },
        );
        renameSync(monTmp, monPath);
      }
      const actTmp = activityPath + tmpSuffix;
      writeFileSync(
        actTmp,
        JSON.stringify({
          chatId: normalized,
          at: activity.at,
        }),
        { mode: 0o600 },
      );
      renameSync(actTmp, activityPath);
    } catch {
      // Read-only state directories still support same-process binding.
    }
  };
  const mergeRecentActivity = () => {
    const now = Date.now();
    try {
      for (const name of readdirSync(activityDir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(activityDir, name), "utf8")) as {
            chatId?: unknown;
            at?: unknown;
            monitorAt?: unknown;
          };
          if (typeof parsed.chatId !== "string" || !parsed.chatId) continue;
          const validAt =
            typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : undefined;
          const validMonitorAt =
            typeof parsed.monitorAt === "number" && Number.isFinite(parsed.monitorAt)
              ? parsed.monitorAt
              : undefined;
          const freshAt =
            validAt !== undefined && validAt > 0 && now - validAt <= MCP_ACTIVITY_FRESH_MS
              ? validAt
              : undefined;
          const freshMonitorAt =
            validMonitorAt !== undefined &&
            validMonitorAt > 0 &&
            now - validMonitorAt <= MCP_ACTIVITY_FRESH_MS
              ? validMonitorAt
              : undefined;
          if (freshAt === undefined && freshMonitorAt === undefined) {
            continue;
          }
          const prev = mcpActivityByChatId.get(parsed.chatId);
          const nextAt = Math.max(prev?.at ?? 0, freshAt ?? 0, freshMonitorAt ?? 0);
          const nextMonitorAt =
            prev?.monitorAt !== undefined || freshMonitorAt !== undefined
              ? Math.max(prev?.monitorAt ?? 0, freshMonitorAt ?? 0)
              : undefined;
          const atAdvanced = !prev || nextAt > prev.at;
          const monitorAdvanced =
            nextMonitorAt !== undefined &&
            (prev?.monitorAt === undefined || nextMonitorAt > prev.monitorAt);
          if (atAdvanced || monitorAdvanced) {
            mcpActivityByChatId.set(parsed.chatId, {
              at: nextAt,
              ...(nextMonitorAt !== undefined ? { monitorAt: nextMonitorAt } : {}),
              seq: ++mcpActivitySeq,
              cwd: prev?.cwd,
            });
          }
        } catch {
          // Skip unreadable entries.
        }
      }
    } catch {
      // No shared activity yet.
    }
  };
  const titlesSyncOpts: SyncHostChatTitlesOptions = {
    ...opts?.chatTitlesSync,
    titlesPath,
  };
  const bypassAgConvCache = Boolean(opts?.chatTitlesSync?.fetchFn || opts?.chatTitlesSync?.env);
  let agConvCache: { at: number; conversations: unknown[] } | null = null;
  let agConvInFlight: Promise<unknown[]> | null = null;
  const bypassLocalNativeCache = Boolean(opts?.runsStore);
  const localNativeCache = new Map<string, { at: number; runs: LiveRunRecord[] }>();
  const titleSyncInFlight = new Map<string, Promise<{ titles: ChatTitlesMap; updated: number }>>();
  const effectiveTitleSyncTimeoutMs =
    opts?.titleSyncTimeoutMs !== undefined
      ? opts.titleSyncTimeoutMs
      : opts?.chatTitlesSync
        ? undefined
        : DEFAULT_TITLE_SYNC_TIMEOUT_MS;

  const monitorRuntime: MonitorSnapshotRuntime = {
    getAntigravityConversations: async (syncOpts) => {
      if (syncOpts?.conversations) return syncOpts.conversations;
      if (bypassAgConvCache) return listAntigravityConversations(syncOpts);
      const now = Date.now();
      if (agConvCache && now - agConvCache.at < ANTIGRAVITY_CONVERSATIONS_CACHE_TTL_MS) {
        return agConvCache.conversations;
      }
      if (!agConvInFlight) {
        agConvInFlight = listAntigravityConversations(syncOpts)
          .then((conversations) => {
            agConvCache = { at: Date.now(), conversations };
            return conversations;
          })
          .catch(() => agConvCache?.conversations ?? [])
          .finally(() => {
            agConvInFlight = null;
          });
      }
      if (agConvCache) {
        return agConvCache.conversations;
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          agConvInFlight,
          new Promise<unknown[]>((resolve) => {
            timer = setTimeout(() => resolve([]), ANTIGRAVITY_CONVERSATIONS_COLD_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    getLocalNativeRuns: (scope, homeDir) => {
      if (bypassLocalNativeCache) {
        return localNativeRuns(scope, homeDir);
      }
      const now = Date.now();
      const cacheKey = `${scope ? `chat:${scope}` : "global"}\0${homeDir ?? ""}`;
      const cached = localNativeCache.get(cacheKey);
      if (cached && now - cached.at < LOCAL_NATIVE_RUNS_CACHE_TTL_MS) {
        return cached.runs;
      }
      const runs = localNativeRuns(scope, homeDir);
      if (localNativeCache.size >= 50) {
        for (const [k, v] of localNativeCache) {
          if (now - v.at >= LOCAL_NATIVE_RUNS_CACHE_TTL_MS) {
            localNativeCache.delete(k);
          }
        }
        if (localNativeCache.size >= 50) {
          const oldestKey = localNativeCache.keys().next().value;
          if (oldestKey !== undefined) localNativeCache.delete(oldestKey);
        }
      }
      localNativeCache.set(cacheKey, { at: now, runs });
      return runs;
    },
    syncTitles: async (chatIds, syncOpts) => {
      const targetTitlesPath = syncOpts?.titlesPath ?? titlesPath;
      if (effectiveTitleSyncTimeoutMs === undefined) {
        return (await syncHostChatTitles(chatIds, syncOpts)).titles;
      }
      const normalizedIds = Array.from(
        new Set(
          chatIds
            .map((id) => normalizeChatId(id ?? undefined))
            .filter((id): id is string => Boolean(id)),
        ),
      ).sort();
      if (normalizedIds.length === 0) {
        return loadChatTitles(targetTitlesPath);
      }
      const dedupKey = `${JSON.stringify(normalizedIds)}|${syncOpts?.force ? "1" : "0"}`;
      let inFlight = titleSyncInFlight.get(dedupKey);
      if (!inFlight) {
        inFlight = syncHostChatTitles(normalizedIds, syncOpts)
          .catch(() => ({
            titles: loadChatTitles(targetTitlesPath),
            updated: 0,
          }))
          .finally(() => {
            titleSyncInFlight.delete(dedupKey);
          });
        titleSyncInFlight.set(dedupKey, inFlight);
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        const outcome = await Promise.race([
          inFlight.then((r) => ({ timedOut: false as const, titles: r.titles })),
          new Promise<{ timedOut: true }>((resolve) => {
            timer = setTimeout(
              () => resolve({ timedOut: true }),
              Math.max(0, effectiveTitleSyncTimeoutMs),
            );
          }),
        ]);
        if (!outcome.timedOut) {
          return outcome.titles;
        }
        return loadChatTitles(targetTitlesPath);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
  const presetOpts = profilesPath ? { profilesPath } : undefined;
  const server = new McpServer({
    name: "agent-mesh",
    version: "0.3.0",
  });

  function registerMonitor(name: string, uri: string, scope: "chat" | "global") {
    server.registerResource(
      name,
      uri,
      {
        title: "Agent Mesh Subagents",
        description: "Live subagent execution monitor, streaming logs, and preset switcher.",
        mimeType: MCP_APP_MIME_TYPE,
        _meta: {
          ui: { prefersBorder: false },
        },
      },
      async () => ({
        contents: [
          {
            uri,
            mimeType: MCP_APP_MIME_TYPE,
            text: loadSubagentsAppHtml().replace("<body>", `<body data-monitor-scope="${scope}">`),
          },
        ],
      }),
    );
  }
  registerMonitor("agent_mesh_subagents_app", SUBAGENTS_APP_URI, "chat");
  registerMonitor("agent_mesh_global_app", GLOBAL_APP_URI, "global");

  server.registerTool(
    "mesh_list_models",
    {
      description:
        "List configured agent-mesh roles, complexity + UI router config, inheritance policy, discovered skills & MCP portability, worktrees, active cooldowns/auth errors, and discovered providers/models.",
      inputSchema: {
        refresh: z.boolean().optional().describe("Bypass 60s provider discovery cache."),
        chatId: z.string().optional().describe("Current conversation ID for monitor binding."),
        cwd: z.string().optional().describe("Optional working directory for workspace skill/MCP inspection."),
      },
    },
    async ({ refresh, cwd, chatId }, extra) => {
      recordChatMcpActivity(extractChatIdFromExtra(extra) ?? normalizeChatId(chatId), cwd);
      try {
        const { config, source } = loadProfiles(profilesPath);
        const quota = loadQuotaState();
        const now = Date.now();
        const activeCooldowns = Object.values(quota).filter((entry) => isCoolingDown(entry, now));
        const authErrors = Object.values(quota).filter((entry) => entry.authError);
        const { providers, cached } = await getCachedProviders(Boolean(refresh));
        const inheritance = resolveInheritanceConfig(config);
        const worktreePolicy = resolveWorktreeConfig(config);
        const context = captureContextSnapshot({ cwd, inheritance });
        const worktrees = listManagedWorktrees();
        const quotaBudget = refresh
          ? await refreshQuotaBudget({ force: true, config })
          : readQuotaBudget();

        const payload = {
          profilesSource: source,
          activePreset: config.activePreset ?? null,
          presets: listPresets({ activePreset: config.activePreset }),
          defaultTimeoutMs: config.defaultTimeoutMs,
          roles: config.roles,
          router: resolveRouterConfig(config),
          inheritance,
          worktreePolicy,
          quotaBudgets: quotaBudget ? Object.values(quotaBudget.pools) : [],
          context: {
            skillCount: context.skills.length,
            skills: context.skills.map((s) => ({
              name: s.name,
              source: s.source,
              description: s.description,
            })),
            mcpServers: context.mcpServers,
            projectRules: context.projectRules.map((r) => r.label),
          },
          worktrees: {
            count: worktrees.length,
            entries: worktrees,
          },
          activeCooldowns,
          authErrors,
          cached,
          providers: providers.map((p) => ({
            runner: p.runner,
            installed: p.installed,
            authenticated: p.authenticated,
            authStatus: p.authStatus,
            authDetail: p.authDetail,
            ...(p.fixCommand ? { fixCommand: p.fixCommand } : {}),
            modelCount: p.models.length,
            models: p.models,
          })),
        };

        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_research",
    {
      title: "Research Subagent",
      description:
        "Run read-only codebase research using the configured research role (or an explicit OpenCode/Codex/Antigravity/Claude/Ollama model and variant) and return concise findings with file:line citations. Fast auto-detach (~1.5s, or set background: true for parallel launches) returns a runId immediately so parallel calls don't block other chats; poll with mesh_wait (supports single runId or batch runIds).",
      inputSchema: {
        query: z.string().min(1).describe("What to find or analyze in the repository."),
        cwd: z.string().min(1).describe("Absolute path to the working directory/repository."),
        paths: z.array(z.string()).optional().describe("Optional relative paths or files to prioritize."),
        role: z.string().optional().describe('Role name from profiles.json (default: "research").'),
        overrideRole: overrideRoleSchema,
        runner: RunnerKindSchema.optional().describe("Optional runner override (opencode | codex | antigravity | claude | ollama). Omit unless the user explicitly requested a specific runner so the live role config in profiles.json applies."),
        model: z.string().optional().describe("Optional model id override. Omit unless the user explicitly requested a specific model so live runtime changes in profiles.json always apply."),
        variant: VariantLevelSchema.optional().describe("Optional reasoning variant (low | medium | high | max). Omit unless the user explicitly requested a specific reasoning level."),
        skills: z.array(z.string()).optional().describe("Optional skill names to inline from host skills."),
        attachments: z
          .array(z.string().min(1))
          .optional()
          .describe("Optional absolute or cwd-relative paths to images (screenshots, mockups) or reference files (PDFs, logs, specs) to pass to the subagent."),
        background: z
          .boolean()
          .optional()
          .describe("Return immediately with runId while running in the background (recommended for parallel launches; poll with mesh_wait using runId or batch runIds). Non-background runs also fast auto-detach after ~1.5s."),
        inheritContext: z.boolean().optional().describe("Inherit host skills, project rules, and portable MCP servers (default: config inheritance.enabled)."),
        chatId: z.string().optional().describe("Optional conversation / chat ID to isolate this subagent run."),
      },
    },
    async (
      { query, cwd, paths, role, overrideRole, runner, model, variant, skills, attachments, background, inheritContext, chatId },
      extra,
    ) => {
      if (process.env.AGENT_MESH_SUBAGENT === "1") {
        return nestedSubagentDelegationResponse();
      }
      try {
        const { config } = loadProfiles(profilesPath);
        const targetRole = role ?? "research";
        const effectiveChatId = extractChatIdFromExtra(extra) ?? normalizeChatId(chatId);
        recordChatMcpActivity(effectiveChatId, cwd);
        const resolvedAttachments = resolveAttachments(attachments, cwd);
        const runId = generateRunId();

        const job = jobRegistry.start({
          runId,
          op: "research",
          role: targetRole,
          ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
          execute: async () => {
            const execResult = await executeWithFallback({
              op: "research",
              role: targetRole,
              prompt: buildResearchPrompt(query, paths),
              cwd,
              readOnly: true,
              skills,
              ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
              inheritContext,
              runId,
              ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
              ...(runsStore ? { runsStore } : {}),
              ...(runTargetFn ? { runTargetFn } : {}),
              ...(quotaPath ? { quotaPath } : {}),
              ...(ledgerFilePath ? { ledgerFilePath } : {}),
              override: !overrideRole && isProtectedRole(targetRole, config) ? undefined : {
                ...(runner ? { runner } : {}),
                ...(model ? { model } : {}),
                ...(variant ? { variant } : {}),
              },
              config,
            });

            const { result, fallbackUsed, attempts } = execResult;
            const resolvedRunId = execResult.runId ?? runId;
            const resolvedChatId = execResult.chatId ?? effectiveChatId;
            const speed = computeOutputSpeed(result.usage, result.durationMs);
            const outputTokPerSec = speed ? roundOutputSpeed(speed.tokensPerSec) : undefined;
            const meta = [
              `runner=${result.runner}`,
              result.model ? `model=${result.model}` : null,
              result.variant ? `variant=${result.variant}` : null,
              `durationMs=${result.durationMs}`,
              speed ? `speed=${formatOutputSpeed(speed)}` : null,
              `fallbackUsed=${fallbackUsed}`,
              `attempts=${attempts.length}`,
            ]
              .filter(Boolean)
              .join(" | ");

            if (!result.ok) {
              const authHint = result.authFixCommand ? `\nFix: ${result.authFixCommand}` : "";
              return {
                isError: true,
                content: [
                  {
                    type: "text" as const,
                    text: `[agent-mesh research failed] ${meta}\nError (${result.errorKind ?? "error"}): ${result.error ?? "unknown error"}${authHint}\n\n${result.output}`,
                  },
                ],
                structuredContent: {
                  status: "failed",
                  runId: resolvedRunId,
                  ...(resolvedChatId ? { chatId: resolvedChatId } : {}),
                  ok: false,
                  role: targetRole,
                  runner: result.runner,
                  ...(result.model ? { model: result.model } : {}),
                  durationMs: result.durationMs,
                  ...(outputTokPerSec !== undefined ? { outputTokPerSec } : {}),
                  error: result.error ?? "unknown error",
                },
              };
            }

            return {
              content: [
                {
                  type: "text" as const,
                  text: `[agent-mesh research] ${meta}\n\n${result.output}`,
                },
              ],
              structuredContent: {
                status: "done",
                runId: resolvedRunId,
                ...(resolvedChatId ? { chatId: resolvedChatId } : {}),
                ok: true,
                role: targetRole,
                runner: result.runner,
                ...(result.model ? { model: result.model } : {}),
                durationMs: result.durationMs,
                ...(outputTokPerSec !== undefined ? { outputTokPerSec } : {}),
                ...(result.usage ? { usage: result.usage } : {}),
              },
            };
          },
        });

        if (background) {
          return buildRunningJobResponse(job, 0, runsStore);
        }

        const waited = await jobRegistry.wait(runId, {
          waitMs: startWaitWindowMs,
          maxWaitMs: maxWaitWindowMs,
          signal: (extra as { signal?: AbortSignal } | undefined)?.signal,
          onProgressTick: (elapsedMs) =>
            sendProgressNotificationBestEffort(extra, elapsedMs, targetRole, runId),
        });
        if (waited?.done) {
          return waited.response;
        }
        return buildRunningJobResponse(job, waited?.elapsedMs ?? startWaitWindowMs, runsStore);
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_delegate",
    {
      title: "Delegate Subagent",
      description:
        "Delegate a coding, UI/design, architectural/plan review, defensive security audit, code review, verification, or manual QA/testing task to a configured role (e.g. coder_routine, ui_design, checker, architect, security, manual_tester, auto), with complexity + UI routing, image/file attachments, inherited host skills/MCP, fast auto-detach (~1.5s or background: true for parallel launches; poll via mesh_wait with runId or batch runIds), and automatic worktree cleanup.",
      inputSchema: {
        task: z.string().min(1).describe("Task specification, acceptance criteria, and test instructions."),
        cwd: z.string().min(1).describe("Absolute path to the target repository or working directory."),
        role: z
          .string()
          .optional()
          .describe('Role name from profiles.json (default: "coder_routine"; use "ui_design" for frontend/UI, "checker" for post-change code review/verification, "architect" for read-only pre-implementation design/plan/NFR review, "security" for read-only defensive InfoSec audit/threat model, "manual_tester" for Playwright / Chrome DevTools verification, test-environment setup, and routine manual QA, or "auto" for router classification).'),
        overrideRole: overrideRoleSchema,
        autoRoute: z
          .boolean()
          .optional()
          .describe("Use the configured complexity + UI judge to select model and variant automatically when no explicit model override is given."),
        runner: RunnerKindSchema.optional().describe("Optional runner override (opencode | codex | antigravity | claude | ollama). Omit unless the user explicitly requested a specific runner so the live role config in profiles.json applies."),
        model: z.string().optional().describe("Optional model id override. Omit unless the user explicitly requested a specific model so live runtime changes in profiles.json always apply."),
        variant: VariantLevelSchema.optional().describe("Optional reasoning variant (low | medium | high | max). Omit unless the user explicitly requested a specific reasoning level."),
        skills: z.array(z.string()).optional().describe("Optional host skill names to inline into the worker prompt."),
        attachments: z
          .array(z.string().min(1))
          .optional()
          .describe("Optional absolute or cwd-relative paths to images (screenshots, mockups) or reference files (PDFs, logs, specs) to pass to the subagent."),
        background: z
          .boolean()
          .optional()
          .describe("Return immediately with runId while running in the background (recommended for parallel launches; poll with mesh_wait using runId or batch runIds). Non-background runs also fast auto-detach after ~1.5s."),
        inheritContext: z.boolean().optional().describe("Inherit host skills, project rules, and portable MCP servers (default: config inheritance.enabled)."),
        worktree: z
          .boolean()
          .optional()
          .describe("Run inside an isolated git worktree branch under ~/.agent-mesh/worktrees; commits changes to the branch and removes the worktree directory automatically on finish."),
        keepWorktree: z
          .boolean()
          .optional()
          .describe("Keep the checked-out worktree directory on disk after finishing (overrides alwaysCleanupDirectory)."),
        chatId: z.string().optional().describe("Optional conversation / chat ID to isolate this subagent run."),
      },
    },
    async (
      {
        task,
        cwd,
        role,
        autoRoute,
        overrideRole,
        runner,
        model,
        variant,
        skills,
        attachments,
        background,
        inheritContext,
        worktree,
        keepWorktree,
        chatId,
      },
      extra,
    ) => {
      if (process.env.AGENT_MESH_SUBAGENT === "1") {
        return nestedSubagentDelegationResponse();
      }
      let wtInfo: Awaited<ReturnType<typeof createIsolatedWorktree>> | null = null;
      const requestStartedAt = Date.now();
      try {
        const { config } = loadProfiles(profilesPath);
        const worktreePolicy = resolveWorktreeConfig(config);
        const targetRole = role ?? "coder_routine";
        const effectiveChatId = extractChatIdFromExtra(extra) ?? normalizeChatId(chatId);
        recordChatMcpActivity(effectiveChatId, cwd);
        // Resolve attachments against the ORIGINAL cwd BEFORE creating an isolated worktree.
        const resolvedAttachments = resolveAttachments(attachments, cwd);
        let execCwd = cwd;

        if (worktree) {
          wtInfo = await createIsolatedWorktree(cwd, task.slice(0, 48), {
            autoPruneStaleHours: worktreePolicy.autoPruneStaleHours,
          });
          execCwd = wtInfo.worktreePath;
        }

        const runId = generateRunId();
        const ownedWorktree = wtInfo;
        // Transfer worktree ownership to the detached job so cleanup always runs when the job ends.
        wtInfo = null;

        const job = jobRegistry.start({
          runId,
          op: "delegate",
          role: targetRole,
          ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
          execute: async () => {
            try {
              const execResult = await executeWithFallback({
                op: "delegate",
                role: targetRole,
                prompt: task,
                cwd: execCwd,
                autoRoute: Boolean(autoRoute || targetRole === "auto"),
                skills,
                ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
                inheritContext,
                runId,
                ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
                ...(runsStore ? { runsStore } : {}),
                ...(runTargetFn ? { runTargetFn } : {}),
                ...(quotaPath ? { quotaPath } : {}),
                ...(ledgerFilePath ? { ledgerFilePath } : {}),
                ...(ownedWorktree ? { worktreeBranch: ownedWorktree.branch } : {}),
                override: !overrideRole && isProtectedRole(targetRole, config) ? undefined : {
                  ...(runner ? { runner } : {}),
                  ...(model ? { model } : {}),
                  ...(variant ? { variant } : {}),
                },
                config,
              });

              const resolvedChatId = execResult.chatId ?? effectiveChatId;
              const resolvedRunId = execResult.runId ?? runId;
              const worktreeSummary = ownedWorktree
                ? await finalizeIsolatedWorktree(ownedWorktree, {
                    keepWorktree,
                    alwaysCleanupDirectory: worktreePolicy.alwaysCleanupDirectory,
                    deleteEmptyBranch: worktreePolicy.deleteEmptyBranch,
                  })
                : undefined;

              if (resolvedRunId && worktreeSummary) {
                const changedFiles = parseChangedFilesFromDiffStat(worktreeSummary.diffStat, cwd);
                const updateStoreOpts: LiveRunsStoreOptions | undefined =
                  runsStore || resolvedChatId
                    ? { ...runsStore, ...(resolvedChatId ? { chatId: resolvedChatId } : {}) }
                    : undefined;
                updateLiveRun(
                  resolvedRunId,
                  {
                    worktreeBranch: worktreeSummary.branch,
                    ...(changedFiles.length > 0 ? { changedFiles } : {}),
                  },
                  updateStoreOpts,
                );
              }

              const { result, fallbackUsed, attempts, judge } = execResult;
              const speed = computeOutputSpeed(result.usage, result.durationMs);
              const outputTokPerSec = speed ? roundOutputSpeed(speed.tokensPerSec) : undefined;
              const summary = {
                status: result.ok ? ("done" as const) : ("failed" as const),
                runId: resolvedRunId,
                ...(resolvedChatId ? { chatId: resolvedChatId } : {}),
                ok: result.ok,
                role: targetRole,
                runner: result.runner,
                ...(result.model ? { model: result.model } : {}),
                ...(result.variant ? { variant: result.variant } : {}),
                durationMs: result.durationMs,
                ...(outputTokPerSec !== undefined ? { outputTokPerSec } : {}),
                fallbackUsed,
                attempts: attempts.length,
                ...(judge ? { judge } : {}),
                ...(result.errorKind && result.errorKind !== "none"
                  ? { errorKind: result.errorKind }
                  : {}),
                ...(result.authFixCommand ? { authFixCommand: result.authFixCommand } : {}),
                ...(result.usage ? { usage: result.usage } : {}),
                ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
                ...(result.error ? { error: result.error } : {}),
                output: result.output,
              };

              return {
                ...(result.ok ? {} : { isError: true }),
                content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }],
                structuredContent: {
                  status: result.ok ? "done" : "failed",
                  runId: resolvedRunId,
                  ...(resolvedChatId ? { chatId: resolvedChatId } : {}),
                  ok: result.ok,
                  role: targetRole,
                  runner: result.runner,
                  ...(result.model ? { model: result.model } : {}),
                  durationMs: result.durationMs,
                  ...(outputTokPerSec !== undefined ? { outputTokPerSec } : {}),
                  ...(judge ? { judge } : {}),
                  ...(result.usage ? { usage: result.usage } : {}),
                },
              };
            } catch (error) {
              if (ownedWorktree) {
                await removeIsolatedWorktree(
                  ownedWorktree.repoRoot,
                  ownedWorktree.worktreePath,
                  ownedWorktree.branch,
                  true,
                ).catch(() => undefined);
              }
              return errorResponse(error instanceof Error ? error.message : String(error));
            }
          },
        });

        if (background) {
          return buildRunningJobResponse(job, 0, runsStore);
        }

        const remainingWaitMs = Math.max(0, startWaitWindowMs - (Date.now() - requestStartedAt));
        const waited = await jobRegistry.wait(runId, {
          waitMs: remainingWaitMs,
          maxWaitMs: maxWaitWindowMs,
          signal: (extra as { signal?: AbortSignal } | undefined)?.signal,
          onProgressTick: (elapsedMs) =>
            sendProgressNotificationBestEffort(extra, elapsedMs, targetRole, runId),
        });
        if (waited?.done) {
          return waited.response;
        }
        return buildRunningJobResponse(job, waited?.elapsedMs ?? remainingWaitMs, runsStore);
      } catch (error) {
        if (wtInfo) {
          await removeIsolatedWorktree(wtInfo.repoRoot, wtInfo.worktreePath, wtInfo.branch, true).catch(
            () => undefined,
          );
        }
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_wait",
    {
      title: "Wait For Subagent",
      description:
        "Wait for one (runId) or multiple (runIds) running/background mesh_delegate or mesh_research runs (strictly scoped to chatId). Uses a short bounded wait slice (default 8s, max 15s) to avoid blocking parallel chats or monitor UI, returning immediately as soon as any run finishes.",
      inputSchema: {
        runId: z.string().min(1).optional().describe("Single runId returned by mesh_delegate or mesh_research."),
        runIds: z
          .array(z.string().min(1))
          .min(1)
          .max(20)
          .optional()
          .describe("Multiple runIds to wait on together; returns immediately as soon as any run finishes (or after waitMs)."),
        chatId: z.string().optional().describe("Conversation / chat ID that owns the run(s)."),
        waitMs: z
          .number()
          .int()
          .min(0)
          .max(150_000)
          .optional()
          .describe(`Maximum milliseconds to wait before returning current running status (default: ${DEFAULT_MCP_WAIT_WINDOW_MS}, clamped to ${MAX_MCP_WAIT_WINDOW_MS}).`),
      },
    },
    async ({ runId, runIds, chatId, waitMs }, extra) => {
      try {
        const effectiveChatId = extractChatIdFromExtra(extra) ?? normalizeChatId(chatId);
        recordChatMcpActivity(effectiveChatId);

        const findScopedPersistedRun = (id: string): LiveRunRecord | null =>
          effectiveChatId
            ? findLiveRun(id, { ...runsStore, scope: "chat", chatId: effectiveChatId })
            : (() => {
                const found = findLiveRun(id, {
                  ...runsStore,
                  scope: "global",
                  chatId: undefined,
                });
                return found && !found.chatId ? found : null;
              })();

        const trimmedSingle = runId?.trim() || undefined;
        const hasBatch = Array.isArray(runIds) && runIds.length > 0;
        if (!trimmedSingle && !hasBatch) {
          return errorResponse('Either "runId" or "runIds" is required.');
        }

        const effectiveWait = Math.max(0, Math.min(waitMs ?? waitWindowMs, maxWaitWindowMs));

        if (hasBatch) {
          const uniqueRunIds = Array.from(
            new Set(
              [...(trimmedSingle ? [trimmedSingle] : []), ...runIds!]
                .map((id) => id.trim())
                .filter(Boolean),
            ),
          );
          if (uniqueRunIds.length === 0) {
            return errorResponse('Either "runId" or "runIds" is required.');
          }
          if (uniqueRunIds.length > 20) {
            return errorResponse("At most 20 unique runIds may be waited on at once.");
          }

          const accessibleJobs = new Map<string, ManagedMcpJob>();
          const accessiblePersisted = new Map<string, LiveRunRecord>();
          const notFoundSet = new Set<string>();
          const inMemoryRunningIds: string[] = [];
          let hasAlreadyCompleted = false;

          for (const id of uniqueRunIds) {
            const job = jobRegistry.get(id);
            if (job) {
              if (!jobRegistry.canAccess(job, effectiveChatId)) {
                notFoundSet.add(id);
              } else {
                accessibleJobs.set(id, job);
                if (job.settled !== undefined) {
                  hasAlreadyCompleted = true;
                } else {
                  inMemoryRunningIds.push(id);
                }
              }
              continue;
            }
            const persisted = findScopedPersistedRun(id);
            if (!persisted) {
              notFoundSet.add(id);
            } else {
              accessiblePersisted.set(id, persisted);
              if (persisted.status !== "running") {
                hasAlreadyCompleted = true;
              }
            }
          }

          if (notFoundSet.size === uniqueRunIds.length) {
            return errorResponse("Run not found in this chat.");
          }

          let waitedInBatch = false;
          if (!hasAlreadyCompleted && inMemoryRunningIds.length > 0) {
            waitedInBatch = true;
            await jobRegistry.waitAny(inMemoryRunningIds, {
              waitMs: effectiveWait,
              maxWaitMs: maxWaitWindowMs,
              signal: (extra as { signal?: AbortSignal } | undefined)?.signal,
              onProgressTick: (elapsedMs, activeRunId) => {
                const activeJob = jobRegistry.get(activeRunId);
                sendProgressNotificationBestEffort(
                  extra,
                  elapsedMs,
                  activeJob?.role ?? "subagent",
                  activeRunId,
                );
              },
            });
          }

          const completed: Array<{
            runId: string;
            ok: boolean;
            role: string;
            runner?: string;
            model?: string;
            durationMs?: number;
            error?: string;
            output: string;
          }> = [];
          const running: Array<{
            runId: string;
            op: string;
            role: string;
            runner?: string;
            model?: string;
            elapsedMs: number;
            detachedFromServer?: boolean;
            logTail?: string;
          }> = [];
          const notFound: string[] = [];

          for (const id of uniqueRunIds) {
            if (notFoundSet.has(id)) {
              notFound.push(id);
              continue;
            }
            const job = accessibleJobs.get(id);
            if (job) {
              if (job.settled !== undefined) {
                const sc = job.settled.structuredContent ?? {};
                const ok = typeof sc.ok === "boolean" ? sc.ok : !job.settled.isError;
                const role = typeof sc.role === "string" ? sc.role : job.role;
                const runner = typeof sc.runner === "string" ? sc.runner : undefined;
                const model = typeof sc.model === "string" ? sc.model : undefined;
                const durationMs =
                  typeof sc.durationMs === "number"
                    ? sc.durationMs
                    : Math.max(0, (job.settledAtMs ?? Date.now()) - job.startedAtMs);
                const error = typeof sc.error === "string" ? sc.error : undefined;
                const output = job.settled.content.map((c) => c.text).join("\n");
                completed.push({
                  runId: id,
                  ok,
                  role,
                  ...(runner ? { runner } : {}),
                  ...(model ? { model } : {}),
                  durationMs,
                  ...(error ? { error } : {}),
                  output,
                });
              } else {
                const scopedOpts: LiveRunsStoreOptions & { scope: "chat" | "global" } = job.chatId
                  ? { ...runsStore, scope: "chat", chatId: job.chatId }
                  : { ...runsStore, scope: "global", chatId: undefined };
                const live = findLiveRun(job.runId, scopedOpts);
                running.push({
                  runId: id,
                  op: job.op,
                  role: job.role,
                  ...(live?.runner ? { runner: live.runner } : {}),
                  ...(live?.model ? { model: live.model } : {}),
                  elapsedMs: Math.max(0, Date.now() - job.startedAtMs),
                  ...(live?.logTail ? { logTail: live.logTail.slice(-1500) } : {}),
                });
              }
              continue;
            }

            let persisted = accessiblePersisted.get(id);
            if (!persisted) {
              notFound.push(id);
              continue;
            }
            if (persisted.status === "running" && waitedInBatch) {
              persisted = findScopedPersistedRun(id) ?? persisted;
            }
            if (persisted.status !== "running") {
              const ok = persisted.status === "ok";
              completed.push({
                runId: persisted.id,
                ok,
                role: persisted.role,
                runner: persisted.runner,
                ...(persisted.model ? { model: persisted.model } : {}),
                ...(persisted.durationMs !== undefined ? { durationMs: persisted.durationMs } : {}),
                ...(persisted.error ? { error: persisted.error } : {}),
                output: persisted.resultPreview ?? persisted.error ?? "",
              });
            } else {
              const started = Date.parse(persisted.startedAt);
              running.push({
                runId: persisted.id,
                op: persisted.op,
                role: persisted.role,
                runner: persisted.runner,
                ...(persisted.model ? { model: persisted.model } : {}),
                elapsedMs: Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0,
                detachedFromServer: true,
                ...(persisted.logTail ? { logTail: persisted.logTail.slice(-1500) } : {}),
              });
            }
          }

          const ok = notFound.length === 0 && completed.every((c) => c.ok);
          const status =
            running.length > 0
              ? ("running" as const)
              : ok
                ? ("done" as const)
                : ("failed" as const);
          const remainingIds = running.map((r) => r.runId);
          const nextAction =
            remainingIds.length > 0
              ? `Subagents still running in the background. Call mesh_wait(${
                  effectiveChatId
                    ? `{ runIds: ${JSON.stringify(remainingIds)}, chatId: ${JSON.stringify(effectiveChatId)} }`
                    : `{ runIds: ${JSON.stringify(remainingIds)} }`
                }) to continue waiting without restarting them.`
              : undefined;

          const summary = {
            status,
            ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
            completed,
            running,
            ...(notFound.length > 0 ? { notFound } : {}),
            ...(nextAction ? { nextAction } : {}),
          };

          return {
            content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }],
            structuredContent: {
              status,
              ...(effectiveChatId ? { chatId: effectiveChatId } : {}),
              ok,
              completedCount: completed.length,
              runningCount: running.length,
              completed,
              running,
              ...(notFound.length > 0 ? { notFound } : {}),
              ...(nextAction ? { nextAction } : {}),
            },
          };
        }

        const trimmedRunId = trimmedSingle!;
        const job = jobRegistry.get(trimmedRunId);

        if (job) {
          if (!jobRegistry.canAccess(job, effectiveChatId)) {
            return errorResponse("Run not found in this chat.");
          }
          const waited = await jobRegistry.wait(trimmedRunId, {
            waitMs: effectiveWait,
            maxWaitMs: maxWaitWindowMs,
            signal: (extra as { signal?: AbortSignal } | undefined)?.signal,
            onProgressTick: (elapsedMs) =>
              sendProgressNotificationBestEffort(extra, elapsedMs, job.role, job.runId),
          });
          if (waited?.done) {
            return waited.response;
          }
          return buildRunningJobResponse(job, waited?.elapsedMs ?? effectiveWait, runsStore);
        }

        // Fallback to persisted run store (e.g. completed prior to restart or pruned from memory).
        const persisted = findScopedPersistedRun(trimmedRunId);

        if (!persisted) {
          return errorResponse("Run not found in this chat.");
        }

        if (persisted.status === "running") {
          const summary = {
            status: "running" as const,
            runId: persisted.id,
            ...(persisted.chatId ? { chatId: persisted.chatId } : {}),
            op: persisted.op,
            role: persisted.role,
            runner: persisted.runner,
            ...(persisted.model ? { model: persisted.model } : {}),
            detachedFromServer: true,
            logTail: persisted.logTail.slice(-1500),
            note: "This run is marked running on disk but is not attached to the current MCP server process (e.g. after a server restart).",
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }],
            structuredContent: {
              status: "running",
              runId: persisted.id,
              ...(persisted.chatId ? { chatId: persisted.chatId } : {}),
              ok: true,
              role: persisted.role,
              runner: persisted.runner,
              ...(persisted.model ? { model: persisted.model } : {}),
            },
          };
        }

        const ok = persisted.status === "ok";
        const speed = computeOutputSpeed(persisted.usage, persisted.durationMs);
        const outputTokPerSec = speed ? roundOutputSpeed(speed.tokensPerSec) : undefined;
        const summary = {
          status: ok ? ("done" as const) : ("failed" as const),
          runId: persisted.id,
          ...(persisted.chatId ? { chatId: persisted.chatId } : {}),
          ok,
          role: persisted.role,
          runner: persisted.runner,
          ...(persisted.model ? { model: persisted.model } : {}),
          ...(persisted.variant ? { variant: persisted.variant } : {}),
          ...(persisted.durationMs !== undefined ? { durationMs: persisted.durationMs } : {}),
          ...(outputTokPerSec !== undefined ? { outputTokPerSec } : {}),
          fallbackUsed: persisted.fallbackUsed,
          ...(persisted.judge ? { judge: persisted.judge } : {}),
          ...(persisted.usage ? { usage: persisted.usage } : {}),
          ...(persisted.worktreeBranch ? { worktreeBranch: persisted.worktreeBranch } : {}),
          ...(persisted.changedFiles ? { changedFiles: persisted.changedFiles } : {}),
          ...(persisted.error ? { error: persisted.error } : {}),
          output: persisted.resultPreview ?? persisted.error ?? "",
        };
        return {
          ...(ok ? {} : { isError: true }),
          content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }],
          structuredContent: {
            status: ok ? "done" : "failed",
            runId: persisted.id,
            ...(persisted.chatId ? { chatId: persisted.chatId } : {}),
            ok,
            role: persisted.role,
            runner: persisted.runner,
            ...(persisted.model ? { model: persisted.model } : {}),
            ...(persisted.durationMs !== undefined ? { durationMs: persisted.durationMs } : {}),
            ...(outputTokPerSec !== undefined ? { outputTokPerSec } : {}),
            ...(persisted.usage ? { usage: persisted.usage } : {}),
          },
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_monitor",
    {
      title: "Agent Mesh",
      description:
        "Open the live Agent Mesh subagent monitor panel scoped to the current chat showing running and recent subagents, streaming logs, final outputs, token usage, and active preset switching.",
      inputSchema: {
        runId: z.string().optional().describe("Optional run ID to focus in the monitor."),
        chatId: z.string().optional().describe("Conversation / chat ID to scope the monitor to."),
      },
      _meta: MONITOR_PANE_META,
    },
    async ({ runId, chatId }, extra) => {
      const effectiveChatId = extractChatIdFromExtra(extra) ?? normalizeChatId(chatId);
      recordChatMcpActivity(effectiveChatId, undefined, { monitor: true });
      const snapshot = await buildChatMonitorSnapshot(
        effectiveChatId,
        runId,
        runsStore,
        profilesPath,
        titlesSyncOpts,
        false, // Native conversation contents are restricted to app-only snapshot calls.
        monitorRuntime,
      );
      const running = snapshot.runs.filter((r) => r.status === "running").length;
      const chatTitle = "chatTitle" in snapshot ? snapshot.chatTitle : undefined;
      const chatDisplay = chatTitle ? `${chatTitle} (${snapshot.chatId})` : snapshot.chatId;
      const header = snapshot.needsChatId
        ? `Agent Mesh monitor — chat scope required (no chatId provided); active preset: ${snapshot.activePreset ?? "custom"}.`
        : `Agent Mesh monitor (${chatDisplay}) — active preset: ${snapshot.activePreset ?? "custom"}, ${running} running, ${snapshot.runs.length} recent runs.`;
      const lines = [
        header,
        ...snapshot.runs.slice(0, 8).map(
          (r) =>
            `- [${r.status}] ${r.role} (${r.runner}:${r.model ?? "default"}) ${r.task.slice(0, 80)}`,
        ),
      ];
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    "mesh_global_monitor",
    {
      title: "Agent Mesh",
      description:
        "App-only global Agent Mesh sidebar dashboard showing running and recent subagents across all chats.",
      inputSchema: {
        chatId: z
          .string()
          .optional()
          .describe('Optional chat ID filter (use "__unassigned__" for runs without a chatId).'),
        runId: z.string().optional().describe("Optional run ID to focus in the global monitor."),
      },
      _meta: GLOBAL_MONITOR_META,
    },
    async ({ chatId, runId }) => {
      const snapshot = await buildGlobalMonitorSnapshot(
        chatId,
        runId,
        runsStore,
        profilesPath,
        titlesSyncOpts,
        monitorRuntime,
      );
      const running = snapshot.runs.filter((r) => r.status === "running").length;
      const lines = [
        `Agent Mesh global monitor — active preset: ${snapshot.activePreset ?? "custom"}, ${snapshot.chats.length} chats, ${running} running, ${snapshot.runs.length} runs.`,
        ...snapshot.runs.slice(0, 8).map(
          (r) =>
            `- [${r.status}] ${r.role} (${r.runner}:${r.model ?? "default"}) ${r.task.slice(0, 80)}`,
        ),
      ];
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    "mesh_app_snapshot",
    {
      title: "Agent Mesh Live Snapshot",
      description: "App-only live snapshot of running and recent subagent runs.",
      inputSchema: {
        scope: z
          .enum(["chat", "global"])
          .optional()
          .describe('Snapshot scope: "chat" (default, fail-closed without chatId) or "global".'),
        chatId: z.string().optional().describe("Chat ID to scope or filter runs."),
      },
      _meta: APP_ONLY_META,
    },
    async ({ scope, chatId }, extra) => {
      const effectiveScope = scope ?? "chat";
      const snapshot =
        effectiveScope === "global"
          ? await buildGlobalMonitorSnapshot(
              chatId,
              undefined,
              runsStore,
              profilesPath,
              titlesSyncOpts,
              monitorRuntime,
            )
          : await buildChatMonitorSnapshot(
              extractChatIdFromExtra(extra) ?? normalizeChatId(chatId),
              undefined,
              runsStore,
              profilesPath,
              titlesSyncOpts,
              true,
              monitorRuntime,
            );
      return {
        content: [{ type: "text" as const, text: JSON.stringify(snapshot) }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    "mesh_app_list_chats",
    {
      title: "Agent Mesh Chat Picker (App)",
      description:
        "App-only list of active/recent chats for manual side-pane binding while a chat is busy running tools.",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async (_, extra) => {
      const mesh = listLiveRuns({ ...runsStore, scope: "global", chatId: undefined });
      const { runs: allRuns, opts: syncOpts } = await monitorData(
        mesh,
        undefined,
        runsStore,
        titlesSyncOpts,
        monitorRuntime,
      );
      const currentChatId = extractChatIdFromExtra(extra);
      mergeRecentActivity();
      // The pane and the worker may use different stdio processes. Only run
      // starts are binding signals. Log updates and completion are not.
      const starts = new Map<string, number>();
      const meshCounts = new Map<string, number>();
      for (const run of mesh) {
        if (run.chatId) meshCounts.set(run.chatId, (meshCounts.get(run.chatId) ?? 0) + 1);
        if (run.chatId) starts.set(run.chatId, Math.max(starts.get(run.chatId) ?? 0, Date.parse(run.startedAt) || 0));
      }
      const chatIds = [
        ...allRuns.map((r) => r.chatId),
        ...mcpActivityByChatId.keys(),
      ];
      const titles = await monitorRuntime.syncTitles(chatIds, syncOpts);
      const seenChatIds = new Set<string>();
      const chats: Array<
        ChatSummary & { chatId: string; meshCount?: number; mcpActivitySeq?: number; mcpActivityAt?: number }
      > = [];
      for (const c of summarizeChats(allRuns, titles)) {
        const id = normalizeChatId(c.chatId ?? undefined);
        if (!id || id === "__unassigned__") continue;
        seenChatIds.add(id);
        const activity = mcpActivityByChatId.get(id);
        chats.push({
          ...c,
          chatId: id,
          // Native activity may populate the picker but must never trigger automatic binding.
          meshCount: meshCounts.get(id) ?? 0,
          mcpActivityAt: Math.max(starts.get(id) ?? 0, activity?.at ?? 0),
          ...(activity
            ? { mcpActivitySeq: activity.seq }
            : {}),
          ...(activity?.monitorAt !== undefined ? { monitorAt: activity.monitorAt } : {}),
        });
      }
      for (const [id, activity] of mcpActivityByChatId) {
        if (seenChatIds.has(id)) continue;
        const titleEntry = titles[id];
        chats.push({
          chatId: id,
          label: formatChatLabel(id, activity.cwd, titleEntry?.title),
          ...(titleEntry ? { title: titleEntry.title, titleSource: titleEntry.source } : {}),
          ...(activity.cwd ? { cwd: activity.cwd } : {}),
          runningCount: 0,
          totalCount: 0,
          lastActivityAt: new Date(activity.at).toISOString(),
          mcpActivitySeq: activity.seq,
          mcpActivityAt: activity.at,
          ...(activity.monitorAt !== undefined ? { monitorAt: activity.monitorAt } : {}),
        });
      }
      chats.sort((a, b) => {
        if (a.runningCount !== b.runningCount) return b.runningCount - a.runningCount;
        const aTime = Math.max(Date.parse(a.lastActivityAt) || 0, a.mcpActivityAt ?? 0);
        const bTime = Math.max(Date.parse(b.lastActivityAt) || 0, b.mcpActivityAt ?? 0);
        return bTime - aTime;
      });
      const payload = { chats, currentChatId };
      return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    },
  );

  server.registerTool(
    "mesh_app_run_log",
    {
      title: "Agent Mesh Run Log",
      description: "App-only tool to fetch full log output for a subagent run.",
      inputSchema: {
        runId: z.string().min(1),
        scope: z
          .enum(["chat", "global"])
          .optional()
          .describe('Log access scope: "chat" (default) or "global".'),
        chatId: z.string().optional().describe('Chat ID required when scope is "chat".'),
      },
      _meta: APP_ONLY_META,
    },
    async ({ runId, scope, chatId }, extra) => {
      const effectiveScope = scope ?? "chat";
      const effectiveChatId =
        effectiveScope === "chat"
          ? (extractChatIdFromExtra(extra) ?? normalizeChatId(chatId))
          : undefined;
      const res = readScopedRunLog(runId, {
        ...runsStore,
        scope: effectiveScope,
        chatId: effectiveChatId,
      });
      if (!res.allowed) {
        return errorResponse(res.error);
      }
      const log = res.log ?? "No log file found for this run.";
      return {
        content: [{ type: "text" as const, text: log.slice(-100_000) }],
        structuredContent: { runId, log: log.slice(-100_000) },
      };
    },
  );

  server.registerTool(
    "mesh_app_apply_preset",
    {
      title: "Agent Mesh Apply Preset (App)",
      description: "App-only tool to switch active agent-mesh preset from the monitor UI.",
      inputSchema: {
        preset: z.string().min(1),
        scope: z
          .enum(["chat", "global"])
          .optional()
          .describe('Scope for returned snapshot: "chat" (default) or "global".'),
        chatId: z.string().optional().describe("Chat ID to scope or filter the returned snapshot."),
      },
      _meta: APP_ONLY_META,
    },
    async ({ preset, scope, chatId }, extra) => {
      try {
        const applied = applyPreset(preset.trim(), presetOpts);
        if (!profilesPath && !quotaPath) {
          void refreshQuotaBudget({ force: true, config: applied.config }).catch(() => {});
        }
        const effectiveScope = scope ?? "chat";
        const snapshot =
          effectiveScope === "global"
            ? await buildGlobalMonitorSnapshot(
                chatId,
                undefined,
                runsStore,
                profilesPath,
                titlesSyncOpts,
                monitorRuntime,
              )
            : await buildChatMonitorSnapshot(
                extractChatIdFromExtra(extra) ?? normalizeChatId(chatId),
                undefined,
                runsStore,
                profilesPath,
                titlesSyncOpts,
                true,
                monitorRuntime,
              );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(snapshot) }],
          structuredContent: snapshot,
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_app_rename_chat",
    {
      title: "Agent Mesh Rename Chat (App)",
      description:
        "App-only tool to set or reset a custom human-readable title for a chat ID in the monitor UI.",
      inputSchema: {
        chatId: z.string().min(1).describe("Chat ID to rename."),
        title: z
          .string()
          .describe("New human-readable title (pass empty string to clear manual override)."),
        scope: z
          .enum(["chat", "global"])
          .optional()
          .describe('Scope for returned snapshot: "global" (default) or "chat".'),
        selectedChatId: z
          .string()
          .optional()
          .describe("Optional currently selected chat filter for global snapshots."),
      },
      _meta: APP_ONLY_META,
    },
    async ({ chatId, title, scope, selectedChatId }, extra) => {
      try {
        const targetChatId = normalizeChatId(chatId);
        if (!targetChatId || targetChatId === "__unassigned__") {
          return errorResponse("A concrete chatId is required to rename a chat.");
        }
        const trimmed = title.trim();
        let refreshOpts = titlesSyncOpts;
        if (trimmed) {
          setManualChatTitle(targetChatId, trimmed, { titlesPath });
        } else {
          clearManualChatTitle(targetChatId, { titlesPath });
          refreshOpts = { ...titlesSyncOpts, force: true };
        }
        const effectiveScope = scope ?? "global";
        const snapshot =
          effectiveScope === "global"
            ? await buildGlobalMonitorSnapshot(
                selectedChatId ?? targetChatId,
                undefined,
                runsStore,
                profilesPath,
                refreshOpts,
                monitorRuntime,
              )
            : await buildChatMonitorSnapshot(
                extractChatIdFromExtra(extra) ?? targetChatId,
                undefined,
                runsStore,
                profilesPath,
                refreshOpts,
                true,
                monitorRuntime,
              );
        return {
          content: [{ type: "text" as const, text: JSON.stringify(snapshot) }],
          structuredContent: snapshot,
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_presets",
    {
      description:
        "List, apply, or save agent-mesh model/role presets (e.g. antigravity-20, antigravity-100) for one-step switching between subscription tiers.",
      inputSchema: {
        action: z
          .enum(["list", "apply", "save", "delete"])
          .optional()
          .describe('Action to perform: "list" (default), "apply" (switch active preset), "save" (snapshot current profiles.json as a custom preset), or "delete" (remove a custom user preset).'),
        preset: z
          .string()
          .optional()
          .describe('Preset ID for "apply", "save", or "delete" (e.g. "antigravity-20", "antigravity-100").'),
        name: z.string().optional().describe('Human-readable label when action="save".'),
        chatId: z.string().optional().describe("Current conversation ID for monitor binding."),
        description: z.string().optional().describe('Short description when action="save".'),
      },
    },
    async ({ action, preset, name, description, chatId }, extra) => {
      recordChatMcpActivity(extractChatIdFromExtra(extra) ?? normalizeChatId(chatId));
      try {
        const op = action ?? "list";
        if (op === "list") {
          const { config, source } = loadProfiles(profilesPath);
          const presets = listPresets({ activePreset: config.activePreset });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    profilesSource: source,
                    activePreset: config.activePreset ?? null,
                    presets,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (!preset?.trim()) {
          return errorResponse(`Missing required parameter "preset" for action="${op}".`);
        }

        if (op === "apply") {
          const applied = applyPreset(preset.trim(), presetOpts);
          if (!profilesPath && !quotaPath) {
            void refreshQuotaBudget({ force: true, config: applied.config }).catch(() => {});
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ok: true,
                    activePreset: applied.preset.id,
                    savedTo: applied.savedTo,
                    preset: applied.preset,
                    presets: applied.presets,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (op === "delete") {
          const deleted = deleteUserPreset(preset.trim(), presetOpts);
          if (!profilesPath && !quotaPath) {
            void refreshQuotaBudget({ force: true, config: deleted.config }).catch(() => {});
          }
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ok: true,
                    deleted: deleted.deleted,
                    resetToBuiltin: deleted.resetToBuiltin,
                    activePreset: deleted.config.activePreset ?? null,
                    presets: deleted.presets,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const saved = saveUserPreset(preset.trim(), { name, description }, presetOpts);
        if (!profilesPath && !quotaPath) {
          void refreshQuotaBudget({ force: true, config: saved.config }).catch(() => {});
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: true,
                  activePreset: saved.preset.id,
                  savedTo: saved.savedTo,
                  preset: saved.preset,
                  presets: saved.presets,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_cleanup_worktrees",
    {
      description:
        "Clean up lingering agent-mesh git worktree directories under ~/.agent-mesh/worktrees to free memory and disk space.",
      inputSchema: {
        worktreePath: z.string().optional().describe("Specific worktree path to remove (omit to clean all matching worktrees)."),
        deleteBranches: z.boolean().optional().describe("Also force-delete the associated agent-mesh/* git branches."),
        olderThanHours: z.number().min(0).optional().describe("Only remove worktrees older than N hours (0 or omit removes all)."),
      },
    },
    async ({ worktreePath, deleteBranches, olderThanHours }) => {
      try {
        const res = await pruneManagedWorktrees({
          ...(worktreePath ? { targetPath: worktreePath } : {}),
          ...(olderThanHours !== undefined ? { maxAgeMs: olderThanHours * 3600_000 } : {}),
          deleteBranches: Boolean(deleteBranches),
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  return server;
}

async function main() {
  startQuotaMonitorPoller();
  const server = createAgentMeshServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[agent-mesh-mcp] listening on stdio");
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("[agent-mesh-mcp] fatal error:", error);
    process.exit(1);
  });
}
