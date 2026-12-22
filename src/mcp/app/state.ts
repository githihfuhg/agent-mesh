export type MonitorScope = "chat" | "global";
export type SurfaceMode = "fill" | "inline";

export const UNASSIGNED_CHAT_FILTER = "__unassigned__";
export const BIND_CHAT_MESSAGE = "Open Agent Mesh monitor for this chat (call mesh_monitor).";
export const BIND_WAITING_INITIAL_MESSAGE = "Requested chat binding — waiting for mesh_monitor…";
export const BIND_WAIT_HINT_DELAY_MS = 3_500;
export const BIND_FAST_POLL_WINDOW_MS = 8_000;
export const FAST_POLL_DELAY_MS = 600;
export const RUNNING_POLL_DELAY_MS = 1_200;
export const UNBOUND_POLL_DELAY_MS = 1_500;
export const IDLE_POLL_DELAY_MS = 5_000;
export const MONITOR_AUTO_BIND_WINDOW_MS = 30_000;

export function formatBindWaitingHint(hasAvailableChats: boolean): string {
  return hasAvailableChats
    ? "Waiting for mesh_monitor — this chat is likely busy running a tool (e.g. mesh_wait). Pick a chat below to bind immediately, or wait for the active tool to finish."
    : "Waiting for mesh_monitor — this chat is likely busy running a tool (e.g. mesh_wait). Binding will finish automatically once the active tool completes, or open the global Agent Mesh panel in the left sidebar.";
}

export function isBindWaitingStatus(message: string | null | undefined): boolean {
  if (!message) return false;
  return (
    message.startsWith("Requested chat binding") ||
    message.startsWith("Waiting for mesh_monitor")
  );
}

export interface JudgeSummary {
  rawScore?: number;
  effectiveScore?: number;
  reason?: string;
  policyNote?: string;
  category?: string;
  matchedRoute?: string;
}

export interface RunUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  generationMs?: number;
}

export interface FallbackTraceEntry {
  runner: string;
  model?: string;
  variant?: string;
  poolId: string;
  outcome: "ok" | "failed" | "skipped" | "spillover";
  errorKind?: string;
  durationMs: number;
  reason?: string;
}

export interface PoolBudgetView {
  poolId: string;
  runner: string;
  window: "5h" | "weekly" | "monthly" | "custom" | "none";
  remainingPct: number | null;
  burnRatePctPerHour: number | null;
  burnPressure: number | null;
  maxConcurrency: number;
  allowedConcurrency: number;
  activeSlots: number;
  availableSlots: number;
  state: "healthy" | "throttled" | "exhausted" | "cooldown" | "auth_error" | "unknown";
  cooldownUntil?: number;
  reason?: string;
}

export interface LiveRunRecord {
  id: string;
  status: "running" | "ok" | "failed" | "unknown";
  op: "research" | "delegate" | "native";
  nativeDepth?: number;
  role: string;
  runner: string;
  model?: string;
  variant?: string;
  task: string;
  cwd: string;
  chatId?: string;
  harness?: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  durationMs?: number;
  attempt: number;
  fallbackUsed: boolean;
  fallbackTrace?: FallbackTraceEntry[];
  judge?: JudgeSummary;
  usage?: RunUsage;
  worktreeBranch?: string;
  changedFiles?: string[];
  error?: string;
  errorKind?: string;
  logTail: string;
  resultPreview?: string;
}

export interface PresetOption {
  id: string;
  name: string;
  active: boolean;
}

export interface ChatSummary {
  chatId: string | null;
  label: string;
  title?: string;
  titleSource?: "manual" | "host" | "judge" | "prompt";
  cwd?: string;
  runningCount: number;
  totalCount: number;
  meshCount?: number;
  lastActivityAt: string;
  latestTask?: string;
  mcpActivitySeq?: number;
  mcpActivityAt?: number;
  monitorAt?: number;
}

export interface UnboundChatBaselineEntry {
  totalCount: number;
  mcpActivitySeq: number;
  mcpActivityAt: number;
  monitorAt?: number;
}

export interface SnapshotPayload {
  scope?: MonitorScope;
  chatId?: string | null;
  chatTitle?: string;
  chatLabel?: string;
  needsChatId?: boolean;
  runs: LiveRunRecord[];
  chats?: ChatSummary[];
  selectedChatId?: string | null;
  activePreset: string | null;
  presets: PresetOption[];
  quotaBudgets?: PoolBudgetView[];
  focusedRunId?: string;
}

export interface PendingToolInput {
  task?: string;
  query?: string;
  role?: string;
  cwd?: string;
}

export interface MonitorUiState {
  scope: MonitorScope;
  scopeLocked: boolean;
  scopeGeneration: number;
  chatId: string | null;
  hasVerifiedChatBinding: boolean;
  manualChatBinding: boolean;
  selectedChatFilter: string | null;
  hasUserSelectedChatFilter: boolean;
  chats: ChatSummary[];
  needsChatId: boolean;
  runs: LiveRunRecord[];
  activePreset: string | null;
  presets: PresetOption[];
  quotaBudgets: PoolBudgetView[];
  selectedRunId: string | null;
  filter: "all" | "running" | "ok" | "failed";
  detailTab: "result" | "log";
  detailOpen: boolean;
  fullLogs: Record<string, string>;
  loadingLog: boolean;
  loadingFilter: boolean;
  switchingPreset: boolean;
  renamingChat: boolean;
  bindingChat: boolean;
  pendingToolInput: PendingToolInput | null;
  canUpdateContext: boolean;
  canSendMessage: boolean;
  statusMessage: string | null;
  pollTimer: number | null;
  tickTimer: number | null;
  fastPollUntil: number;
  inFlightSnapshot: boolean;
}

export function createInitialUiState(
  overrides?: Partial<MonitorUiState>,
): MonitorUiState {
  return {
    scope: "chat",
    scopeLocked: false,
    scopeGeneration: 0,
    chatId: null,
    hasVerifiedChatBinding: false,
    manualChatBinding: false,
    selectedChatFilter: null,
    hasUserSelectedChatFilter: false,
    chats: [],
    needsChatId: false,
    runs: [],
    activePreset: null,
    presets: [],
    quotaBudgets: [],
    selectedRunId: null,
    filter: "all",
    detailTab: "log",
    detailOpen: true,
    fullLogs: {},
    loadingLog: false,
    loadingFilter: false,
    switchingPreset: false,
    renamingChat: false,
    bindingChat: false,
    pendingToolInput: null,
    canUpdateContext: false,
    canSendMessage: false,
    statusMessage: null,
    pollTimer: null,
    tickTimer: null,
    fastPollUntil: 0,
    inFlightSnapshot: false,
    ...overrides,
  };
}

export function normalizeChatId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

export function detectInitialScope(
  caps?: { updateModelContext?: unknown; message?: unknown } | null,
): MonitorScope {
  const canUpdateContext = Boolean(caps?.updateModelContext);
  const canSendMessage = Boolean(caps?.message);
  return !canUpdateContext && !canSendMessage ? "global" : "chat";
}

export function detectSurfaceMode(
  hostContext?: { containerDimensions?: { maxHeight?: number } } | null,
): SurfaceMode {
  const dims = hostContext?.containerDimensions;
  return dims && "maxHeight" in dims && dims.maxHeight !== undefined ? "inline" : "fill";
}

export function buildSnapshotArgs(
  state: Pick<MonitorUiState, "scope" | "chatId" | "selectedChatFilter">,
): { scope: MonitorScope; chatId?: string } | null {
  if (state.scope === "global") {
    const selected = normalizeChatId(state.selectedChatFilter);
    return selected ? { scope: "global", chatId: selected } : { scope: "global" };
  }
  const chatId = normalizeChatId(state.chatId);
  if (!chatId) return null;
  return { scope: "chat", chatId };
}

export function buildLogArgs(
  runId: string,
  state: Pick<MonitorUiState, "scope" | "chatId">,
): { runId: string; scope: MonitorScope; chatId?: string } | null {
  if (state.scope === "global") {
    return { runId, scope: "global" };
  }
  const chatId = normalizeChatId(state.chatId);
  if (!chatId) return null;
  return { runId, scope: "chat", chatId };
}

export function buildPresetArgs(
  preset: string,
  state: Pick<MonitorUiState, "scope" | "chatId" | "selectedChatFilter">,
): { preset: string; scope: MonitorScope; chatId?: string } {
  if (state.scope === "global") {
    const selected = normalizeChatId(state.selectedChatFilter);
    return selected
      ? { preset, scope: "global", chatId: selected }
      : { preset, scope: "global" };
  }
  const chatId = normalizeChatId(state.chatId);
  return chatId ? { preset, scope: "chat", chatId } : { preset, scope: "chat" };
}

export function buildRenameChatArgs(
  chatId: string,
  title: string,
  state: Pick<MonitorUiState, "scope" | "selectedChatFilter">,
): {
  chatId: string;
  title: string;
  scope: MonitorScope;
  selectedChatId?: string;
} {
  const selected = normalizeChatId(state.selectedChatFilter);
  return {
    chatId,
    title,
    scope: state.scope,
    ...(state.scope === "global" && selected ? { selectedChatId: selected } : {}),
  };
}

export function formatChatBadge(chatId?: string | null, chats?: ChatSummary[]): string {
  const id = normalizeChatId(chatId);
  if (!id || id === UNASSIGNED_CHAT_FILTER) return "Unassigned / CLI";
  if (chats) {
    const match = chats.find((c) => c.chatId === id);
    if (match?.label) return match.label;
  }
  return id.length > 12 ? id.slice(0, 8) : id;
}

export function formatChatTooltip(chatId?: string | null, chats?: ChatSummary[]): string {
  const id = normalizeChatId(chatId);
  if (!id || id === UNASSIGNED_CHAT_FILTER) return "Unassigned / CLI";
  const match = chats?.find((c) => c.chatId === id);
  if (match?.label && match.label !== id) {
    return `${match.label} (${id})`;
  }
  return id;
}

export function formatChatOptionLabel(chat: ChatSummary): string {
  if (chat.runningCount > 0) {
    return `${chat.label} (${chat.totalCount} · ${chat.runningCount} running)`;
  }
  return `${chat.label} (${chat.totalCount})`;
}

export function canAttachRunToChat(
  state: Pick<MonitorUiState, "scope" | "canUpdateContext"> & { manualChatBinding?: boolean },
): boolean {
  return Boolean(state.canUpdateContext) && state.scope !== "global" && !state.manualChatBinding;
}

export function statusClass(status: string): "running" | "ok" | "failed" {
  if (status === "running") return "running";
  if (status === "ok") return "ok";
  return "failed";
}

export function needsUnboundChatPoll(
  state: Pick<MonitorUiState, "scope" | "chatId">,
): boolean {
  return state.scope === "chat" && !normalizeChatId(state.chatId);
}

export function isUnboundChatView(
  state: Pick<MonitorUiState, "scope" | "chatId" | "pendingToolInput">,
): boolean {
  return needsUnboundChatPoll(state) && !state.pendingToolInput;
}

export function computePollDelayMs(
  state: Pick<
    MonitorUiState,
    "scope" | "chatId" | "selectedChatFilter" | "pendingToolInput" | "runs" | "fastPollUntil"
  >,
  now = Date.now(),
): number | null {
  if (!buildSnapshotArgs(state)) {
    return null;
  }
  const hasRunning =
    Boolean(state.pendingToolInput) || state.runs.some((r) => r.status === "running");
  if (hasRunning) {
    return RUNNING_POLL_DELAY_MS;
  }
  if (now < state.fastPollUntil) {
    return FAST_POLL_DELAY_MS;
  }
  return IDLE_POLL_DELAY_MS;
}

export function shouldApplyResponse(
  state: Pick<MonitorUiState, "scopeGeneration">,
  requestGeneration: number,
): boolean {
  return state.scopeGeneration === requestGeneration;
}

function resetScopedData(state: MonitorUiState): void {
  state.scopeGeneration += 1;
  state.runs = [];
  state.selectedRunId = null;
  state.fullLogs = {};
  state.loadingLog = false;
  state.loadingFilter = false;
}

export function captureUnboundBaseline(
  chats: ChatSummary[],
): Record<string, UnboundChatBaselineEntry> {
  const baseline: Record<string, UnboundChatBaselineEntry> = {};
  for (const chat of chats) {
    const id = normalizeChatId(chat.chatId);
    if (!id || id === UNASSIGNED_CHAT_FILTER) continue;
    baseline[id] = {
      totalCount: chat.meshCount ?? chat.totalCount,
      mcpActivitySeq: chat.mcpActivitySeq ?? 0,
      mcpActivityAt: chat.mcpActivityAt ?? 0,
      monitorAt: chat.monitorAt ?? 0,
    };
  }
  return baseline;
}

export function detectAutoBindChatId(
  baseline: Record<string, UnboundChatBaselineEntry> | null,
  chats: ChatSummary[],
  now = Date.now(),
): string | null {
  // Priority 1: explicit mesh_monitor activity (monitorAt), always subject to freshness window.
  const freshMonitored: string[] = [];
  const bumpedMonitored: string[] = [];
  for (const chat of chats) {
    const id = normalizeChatId(chat.chatId);
    if (!id || id === UNASSIGNED_CHAT_FILTER) continue;
    if (
      typeof chat.monitorAt !== "number" ||
      !Number.isFinite(chat.monitorAt) ||
      chat.monitorAt <= 0
    ) {
      continue;
    }
    const age = now - chat.monitorAt;
    if (age < 0 || age > MONITOR_AUTO_BIND_WINDOW_MS) {
      continue;
    }
    freshMonitored.push(id);
    if (baseline && chat.monitorAt > (baseline[id]?.monitorAt ?? 0)) {
      bumpedMonitored.push(id);
    }
  }

  if (!baseline) {
    if (freshMonitored.length === 1) return freshMonitored[0]!;
    if (freshMonitored.length > 1) return null;
  } else {
    if (bumpedMonitored.length === 1) return bumpedMonitored[0]!;
    if (bumpedMonitored.length > 1) return null;
    // Preserve monitor ambiguity across polls: if multiple chats still have fresh monitorAt
    // and none uniquely advanced above baseline, do not fall through to general activity.
    if (freshMonitored.length > 1) return null;
  }

  // Priority 2: general MCP activity fallback.
  const newlyActive: string[] = [];
  for (const chat of chats) {
    const id = normalizeChatId(chat.chatId);
    if (!id || id === UNASSIGNED_CHAT_FILTER) continue;
    if (!baseline) {
      // Cover MCP calls that raced pane startup, never arbitrary historical chats.
      const age = now - (chat.mcpActivityAt ?? 0);
      if (chat.mcpActivityAt && age >= 0 && age <= MONITOR_AUTO_BIND_WINDOW_MS) newlyActive.push(id);
      continue;
    }
    const prev = baseline[id];
    const seq = chat.mcpActivitySeq ?? 0;
    if (chat.meshCount === 0 && !seq && !chat.mcpActivityAt) continue;
    if (!prev || seq > prev.mcpActivitySeq || (chat.meshCount ?? chat.totalCount) > prev.totalCount ||
        (chat.mcpActivityAt ?? 0) > prev.mcpActivityAt) {
      newlyActive.push(id);
    }
  }
  return newlyActive.length === 1 ? newlyActive[0]! : null;
}

export function bindChatManually(
  state: MonitorUiState,
  chatId: string | null | undefined,
  now = Date.now(),
): boolean {
  const normalized = normalizeChatId(chatId);
  if (!normalized || normalized === UNASSIGNED_CHAT_FILTER) {
    return false;
  }
  if (state.scope === "chat" && state.chatId === normalized && state.hasVerifiedChatBinding) {
    return false;
  }
  resetScopedData(state);
  state.scope = "chat";
  state.scopeLocked = true;
  state.chatId = normalized;
  state.hasVerifiedChatBinding = true;
  state.manualChatBinding = true;
  state.needsChatId = false;
  state.bindingChat = false;
  state.selectedChatFilter = null;
  state.hasUserSelectedChatFilter = false;
  state.fastPollUntil = now + BIND_FAST_POLL_WINDOW_MS;
  if (isBindWaitingStatus(state.statusMessage)) {
    state.statusMessage = null;
  }
  return true;
}

export function selectGlobalChatFilter(
  state: MonitorUiState,
  nextFilter: string | null | undefined,
): boolean {
  if (state.scope !== "global") return false;
  const normalized = normalizeChatId(nextFilter);
  if (state.selectedChatFilter === normalized) return false;
  state.selectedChatFilter = normalized;
  state.hasUserSelectedChatFilter = true;
  resetScopedData(state);
  state.loadingFilter = true;
  return true;
}

export function applySnapshot(state: MonitorUiState, snap: Partial<SnapshotPayload>): void {
  const incomingChatId = normalizeChatId(snap.chatId);
  let nextScope = state.scope;
  let nextChatId = state.chatId;
  let nextSelectedFilter = state.selectedChatFilter;

  if (snap.scope === "global") {
    nextScope = "global";
    nextChatId = null;
    if (snap.selectedChatId !== undefined) {
      nextSelectedFilter = normalizeChatId(snap.selectedChatId);
    }
  } else if (snap.scope === "chat" || incomingChatId) {
    nextScope = "chat";
    nextSelectedFilter = null;
    if (incomingChatId) {
      nextChatId = incomingChatId;
    } else if (snap.chatId === null || snap.needsChatId) {
      nextChatId = null;
    }
  }

  if (
    nextScope !== state.scope ||
    nextChatId !== state.chatId ||
    nextSelectedFilter !== state.selectedChatFilter
  ) {
    resetScopedData(state);
  }

  if (snap.scope === "global") {
    state.scope = "global";
    state.scopeLocked = true;
    state.chatId = null;
    state.hasVerifiedChatBinding = false;
    state.manualChatBinding = false;
    state.needsChatId = false;
    state.bindingChat = false;
    if (Array.isArray(snap.chats)) {
      state.chats = snap.chats;
    }
    if (snap.selectedChatId !== undefined) {
      state.selectedChatFilter = normalizeChatId(snap.selectedChatId);
    }
  } else if (snap.scope === "chat" || incomingChatId) {
    state.scope = "chat";
    state.scopeLocked = true;
    state.selectedChatFilter = null;
    state.hasUserSelectedChatFilter = false;
    if (incomingChatId) {
      state.chatId = incomingChatId;
      state.needsChatId = false;
      state.bindingChat = false;
    } else if (snap.chatId === null || snap.needsChatId) {
      state.chatId = null;
      state.hasVerifiedChatBinding = false;
      state.manualChatBinding = false;
      state.needsChatId = Boolean(snap.needsChatId);
    } else if (!state.chatId) {
      state.needsChatId = Boolean(snap.needsChatId);
    } else {
      state.needsChatId = false;
    }
  }

  state.loadingFilter = false;

  if (Array.isArray(snap.runs)) {
    state.runs = snap.runs;
  }
  if (snap.activePreset !== undefined) {
    state.activePreset = snap.activePreset;
  }
  if (Array.isArray(snap.presets)) {
    state.presets = snap.presets;
  }
  if (Array.isArray(snap.quotaBudgets)) {
    state.quotaBudgets = snap.quotaBudgets;
  }
  if (typeof snap.focusedRunId === "string" && snap.focusedRunId) {
    state.selectedRunId = snap.focusedRunId;
    state.detailOpen = true;
  }

  // Ensure a valid selection when details are open (never auto-reopen if user hid details).
  if (state.selectedRunId && !state.runs.some((r) => r.id === state.selectedRunId)) {
    state.selectedRunId = null;
  }
  if (state.detailOpen && !state.selectedRunId && state.runs.length > 0) {
    const running = state.runs.find((r) => r.status === "running");
    state.selectedRunId = (running ?? state.runs[0]!).id;
    state.detailTab = running ? "log" : "result";
  }
}

export function applySnapshotIfCurrent(
  state: MonitorUiState,
  snap: Partial<SnapshotPayload>,
  requestGeneration: number,
): boolean {
  if (!shouldApplyResponse(state, requestGeneration)) {
    return false;
  }
  applySnapshot(state, snap);
  return true;
}

export function applyToolInput(
  state: MonitorUiState,
  args: unknown,
): { changed: boolean; shouldFetch: boolean } {
  if (!args || typeof args !== "object") {
    return { changed: false, shouldFetch: false };
  }
  const rec = args as Record<string, unknown>;
  let changed = false;

  const nestedArgs =
    rec.Arguments && typeof rec.Arguments === "object" && !Array.isArray(rec.Arguments)
      ? (rec.Arguments as Record<string, unknown>)
      : rec.arguments && typeof rec.arguments === "object" && !Array.isArray(rec.arguments)
        ? (rec.arguments as Record<string, unknown>)
        : null;
  const incomingChatId = normalizeChatId(rec.chatId ?? nestedArgs?.chatId);
  if (
    state.hasVerifiedChatBinding &&
    !state.manualChatBinding &&
    state.scope === "chat" &&
    incomingChatId &&
    incomingChatId !== state.chatId
  ) {
    return { changed: false, shouldFetch: false };
  }

  if (incomingChatId) {
    if (
      state.scope !== "chat" ||
      state.chatId !== incomingChatId ||
      state.selectedChatFilter !== null
    ) {
      resetScopedData(state);
    }
    if (state.chatId !== incomingChatId) {
      state.hasVerifiedChatBinding = false;
      state.manualChatBinding = false;
    }
    state.scope = "chat";
    state.scopeLocked = true;
    state.chatId = incomingChatId;
    state.needsChatId = false;
    state.bindingChat = false;
    state.selectedChatFilter = null;
    state.hasUserSelectedChatFilter = false;
    changed = true;
  }

  if (typeof rec.task === "string" || typeof rec.query === "string") {
    state.pendingToolInput = {
      task: typeof rec.task === "string" ? rec.task : undefined,
      query: typeof rec.query === "string" ? rec.query : undefined,
      role: typeof rec.role === "string" ? rec.role : undefined,
      cwd: typeof rec.cwd === "string" ? rec.cwd : undefined,
    };
    state.detailTab = "log";
    changed = true;
  }

  return {
    changed,
    shouldFetch: changed && Boolean(buildSnapshotArgs(state)),
  };
}

export function applyToolResult(
  state: MonitorUiState,
  data: Record<string, unknown> | null,
): { appliedSnapshot: boolean; shouldFetch: boolean } {
  state.pendingToolInput = null;

  if (!data) {
    return { appliedSnapshot: false, shouldFetch: Boolean(buildSnapshotArgs(state)) };
  }

  const isSnapshot =
    Array.isArray(data.runs) || data.scope === "global" || data.scope === "chat";
  if (isSnapshot) {
    const snap = data as Partial<SnapshotPayload>;
    const incomingSelectedFilter = normalizeChatId(snap.selectedChatId);
    if (
      state.scope === "global" &&
      snap.scope === "global" &&
      state.hasUserSelectedChatFilter &&
      incomingSelectedFilter !== state.selectedChatFilter
    ) {
      state.scopeLocked = true;
      if (Array.isArray(snap.chats)) {
        state.chats = snap.chats;
      }
      if (snap.activePreset !== undefined) {
        state.activePreset = snap.activePreset;
      }
      if (Array.isArray(snap.presets)) {
        state.presets = snap.presets;
      }
      return { appliedSnapshot: false, shouldFetch: false };
    }
    if (
      state.scope === "chat" &&
      snap.scope === "chat" &&
      state.hasVerifiedChatBinding &&
      normalizeChatId(state.chatId) &&
      !normalizeChatId(snap.chatId) &&
      snap.needsChatId
    ) {
      if (snap.activePreset !== undefined) {
        state.activePreset = snap.activePreset;
      }
      if (Array.isArray(snap.presets)) {
        state.presets = snap.presets;
      }
      return { appliedSnapshot: false, shouldFetch: false };
    }
    applySnapshot(state, snap);
    if (state.scope === "chat" && normalizeChatId(state.chatId) && !state.needsChatId) {
      state.hasVerifiedChatBinding = true;
      state.manualChatBinding = false;
    } else {
      state.hasVerifiedChatBinding = false;
      state.manualChatBinding = false;
    }
    return { appliedSnapshot: true, shouldFetch: false };
  }

  const incomingChatId = normalizeChatId(data.chatId);
  if (incomingChatId) {
    if (
      state.scope !== "chat" ||
      state.chatId !== incomingChatId ||
      state.selectedChatFilter !== null
    ) {
      resetScopedData(state);
    }
    state.scope = "chat";
    state.scopeLocked = true;
    state.chatId = incomingChatId;
    state.hasVerifiedChatBinding = true;
    state.manualChatBinding = false;
    state.needsChatId = false;
    state.bindingChat = false;
    state.selectedChatFilter = null;
    state.hasUserSelectedChatFilter = false;
  }

  if (typeof data.runId === "string" && data.runId) {
    state.selectedRunId = data.runId;
    state.detailOpen = true;
    state.detailTab = "result";
  }

  return { appliedSnapshot: false, shouldFetch: Boolean(buildSnapshotArgs(state)) };
}
