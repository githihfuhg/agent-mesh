import { quotaPanel } from "./quota-panel.ts";
import { formatPoolShortLabel, poolIdForTarget } from "../../quota-pools.ts";
import { quotaRows } from "../../quota-display.ts";
import {
  computeOutputSpeed,
  formatOutputSpeed,
  formatOutputSpeedTooltip,
} from "../../speed.ts";
import type { QuotaPoolId, RunnerKind } from "../../types.ts";
import {
  buildSnapshotArgs,
  canAttachRunToChat,
  formatChatBadge,
  formatChatOptionLabel,
  formatChatTooltip,
  isUnboundChatView,
  statusClass,
  UNASSIGNED_CHAT_FILTER,
  type ChatSummary,
  type JudgeSummary,
  type LiveRunRecord,
  type MonitorScope,
  type PendingToolInput,
  type PoolBudgetView,
  type PresetOption,
  type RunUsage,
} from "./state.ts";

export type {
  ChatSummary,
  JudgeSummary,
  LiveRunRecord,
  MonitorScope,
  PendingToolInput,
  PresetOption,
  RunUsage,
};

export type RunFilter = "all" | "running" | "ok" | "failed";
export type DetailTab = "result" | "log";

export interface SubagentsViewState {
  scope?: MonitorScope;
  chatId?: string | null;
  chats?: ChatSummary[];
  selectedChatFilter?: string | null;
  loadingFilter?: boolean;
  canSendMessage?: boolean;
  bindingChat?: boolean;
  needsChatId?: boolean;
  runs: LiveRunRecord[];
  activePreset: string | null;
  presets: PresetOption[];
  quotaBudgets?: PoolBudgetView[];
  selectedRunId: string | null;
  filter: RunFilter;
  detailTab: DetailTab;
  detailOpen: boolean;
  fullLogs: Record<string, string>;
  loadingLog: boolean;
  switchingPreset: boolean;
  renamingChat?: boolean;
  pendingToolInput: PendingToolInput | null;
  canUpdateContext: boolean;
  manualChatBinding?: boolean;
  statusMessage: string | null;
}

export interface SubagentsViewCallbacks {
  onSelectRun: (runId: string) => void;
  onSelectFilter: (filter: RunFilter) => void;
  onSelectChatFilter?: (chatFilter: string) => void;
  onRenameChat?: (chatId: string, title: string) => void;
  onBindChat?: () => void;
  onBindSpecificChat?: (chatId: string) => void;
  onSelectTab: (tab: DetailTab) => void;
  onLoadFullLog: (runId: string) => void;
  onAttachRun: (runId: string) => void;
  onCloseDetail: () => void;
  onOpenFile: (filePath: string) => void;
  onRefresh: () => void;
  onSwitchPreset: (presetId: string) => void;
}

export interface SubagentsView {
  sync: (state: SubagentsViewState, nowMs?: number) => void;
  updateElapsed: (runs: LiveRunRecord[], nowMs?: number) => void;
}

export function formatDuration(ms?: number): string {
  if (!ms || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

export function formatElapsed(startedAt: string, nowMs = Date.now()): string {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "0s";
  return formatDuration(Math.max(0, nowMs - startMs));
}

function nonNegFinite(value?: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function normalizeUsageForDisplay(usage?: RunUsage, runner?: string) {
  if (!usage) {
    return {
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
    };
  }
  const rawIn = nonNegFinite(usage.inputTokens);
  const rawOut = nonNegFinite(usage.outputTokens);
  const reasoning = nonNegFinite(usage.reasoningTokens);
  const cacheRead = nonNegFinite(usage.cacheReadTokens);
  const cacheWrite = nonNegFinite(usage.cacheWriteTokens);
  const rawTotal = nonNegFinite(usage.totalTokens);
  const hadInvalidComponent =
    (usage.inputTokens !== undefined &&
      (!Number.isFinite(usage.inputTokens) || usage.inputTokens < 0)) ||
    (usage.outputTokens !== undefined &&
      (!Number.isFinite(usage.outputTokens) || usage.outputTokens < 0));
  const allowLegacyExclusive = runner === undefined || runner === "opencode";
  const exclusiveSum = rawIn + rawOut + reasoning + cacheRead + cacheWrite;
  const isLegacyExclusive =
    allowLegacyExclusive &&
    rawTotal > 0 &&
    rawTotal > rawIn + rawOut &&
    rawTotal === exclusiveSum;

  const inputTokens = isLegacyExclusive ? rawIn + cacheRead + cacheWrite : rawIn;
  const outputTokens = isLegacyExclusive ? rawOut + reasoning : rawOut;
  const uncachedInputTokens = isLegacyExclusive
    ? rawIn
    : Math.max(0, rawIn - cacheRead - cacheWrite);
  const totalTokens =
    !hadInvalidComponent && rawTotal > 0 ? rawTotal : inputTokens + outputTokens;

  return {
    inputTokens,
    uncachedInputTokens,
    outputTokens,
    reasoningTokens: reasoning,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens,
  };
}

function speedUsageForDisplay(
  usage?: RunUsage,
  runner?: string,
): { outputTokens: number; generationMs?: number } {
  const norm = normalizeUsageForDisplay(usage, runner);
  return {
    outputTokens: norm.outputTokens,
    ...(usage?.generationMs !== undefined ? { generationMs: usage.generationMs } : {}),
  };
}

export function formatTokens(usage?: RunUsage, runner?: string): string {
  const norm = normalizeUsageForDisplay(usage, runner);
  const total = norm.totalTokens;
  if (!total) return "";
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tok`;
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k tok`;
  return `${total} tok`;
}

export function formatTokensTooltip(usage?: RunUsage, runner?: string): string {
  const norm = normalizeUsageForDisplay(usage, runner);
  if (!norm.totalTokens) return "";
  const inParts: string[] = [];
  if (norm.cacheReadTokens > 0 || norm.cacheWriteTokens > 0) {
    inParts.push(`${norm.uncachedInputTokens.toLocaleString()} new`);
    if (norm.cacheReadTokens > 0) {
      inParts.push(`${norm.cacheReadTokens.toLocaleString()} cached`);
    }
    if (norm.cacheWriteTokens > 0) {
      inParts.push(`${norm.cacheWriteTokens.toLocaleString()} cache write`);
    }
  } else {
    inParts.push(norm.inputTokens.toLocaleString());
  }
  const outPart =
    norm.reasoningTokens > 0
      ? norm.reasoningTokens <= norm.outputTokens
        ? `${norm.outputTokens.toLocaleString()} out (${norm.reasoningTokens.toLocaleString()} reasoning)`
        : `${norm.outputTokens.toLocaleString()} out · ${norm.reasoningTokens.toLocaleString()} reasoning`
      : `${norm.outputTokens.toLocaleString()} out`;
  return `${inParts.join(" + ")} in / ${outPart}`;
}

export function shortModel(run: Pick<LiveRunRecord, "runner" | "model" | "variant">): string {
  const model = run.model ? run.model.replace(/^[^/]+\//, "") : run.runner;
  return run.variant ? `${model}#${run.variant}` : model;
}

type FallbackTraceItem = NonNullable<LiveRunRecord["fallbackTrace"]>[number];

function formatFallbackPoolShort(poolId: string): string {
  return formatPoolShortLabel(poolId as QuotaPoolId);
}

function fallbackErrorTag(entry: FallbackTraceItem): string {
  return entry.errorKind === "rate_limited" ? "429" : entry.errorKind || "err";
}

export function formatFallbackBadge(run: LiveRunRecord): string {
  if (!run.fallbackUsed) return "";
  const trace = run.fallbackTrace;
  if (!trace || trace.length === 0) {
    return `fallback #${run.attempt}`;
  }
  const spillover = trace.find((t) => t.outcome === "spillover");
  const okEntry = trace.find((t) => t.outcome === "ok");

  // A terminal run with no successful attempt exhausted the fallback chain: never reuse the
  // last failed/skipped hop as a fake "→ destination".
  if (run.status !== "running" && !okEntry) {
    const failedCount = trace.filter((t) => t.outcome === "failed").length;
    const skippedCount = trace.filter((t) => t.outcome === "skipped").length;
    const counts = `${failedCount} failed${skippedCount > 0 ? `, ${skippedCount} skipped` : ""}`;
    return `${spillover ? "spillover exhausted" : "fallback exhausted"}: ${counts}`;
  }

  // While a later fallback candidate is actively running, trace only contains the failed
  // hops before it. Resolve the destination from the live run itself, not the last trace entry.
  const runningTarget =
    run.status === "running"
      ? {
          poolId: poolIdForTarget({
            runner: run.runner as RunnerKind,
            ...(run.model ? { model: run.model } : {}),
          }),
          ...(run.model ? { model: run.model } : {}),
        }
      : undefined;
  const active = okEntry ?? runningTarget ?? trace[trace.length - 1];
  if (!active) return `fallback #${run.attempt}`;

  if (spillover) {
    const spilloverLabel = `spillover: ${formatFallbackPoolShort(spillover.poolId)} → ${formatFallbackPoolShort(active.poolId)}`;
    const firstFailed = trace.find((t) => t.outcome === "failed");
    return firstFailed ? `${fallbackErrorTag(firstFailed)} + ${spilloverLabel}` : spilloverLabel;
  }

  const okIdx = okEntry ? trace.indexOf(okEntry) : -1;
  const failures = (okIdx >= 0 ? trace.slice(0, okIdx) : trace).filter(
    (t) => t.outcome === "failed" || t.outcome === "skipped",
  );
  if (failures.length === 0) return `fallback #${run.attempt}`;

  const activePoolId = active.poolId;
  const activeModel = "model" in active ? active.model : undefined;
  const labelsFor = (entry: { poolId: string; model?: string }) => {
    const crossesPools = entry.poolId !== activePoolId;
    return {
      fromLabel: crossesPools
        ? formatFallbackPoolShort(entry.poolId)
        : (entry.model ?? formatFallbackPoolShort(entry.poolId)),
      toLabel: crossesPools
        ? formatFallbackPoolShort(activePoolId)
        : (activeModel ?? formatFallbackPoolShort(activePoolId)),
    };
  };

  const first = failures[0]!;
  const firstTag = fallbackErrorTag(first);
  const { fromLabel, toLabel } = labelsFor(first);
  if (failures.length === 1) {
    return `fallback: ${fromLabel} (${firstTag}) → ${toLabel}`;
  }

  const allSamePoolAndTag = failures.every(
    (t) => t.poolId === first.poolId && fallbackErrorTag(t) === firstTag,
  );
  if (allSamePoolAndTag) {
    return `fallback: ${fromLabel} (${firstTag} ×${failures.length}) → ${toLabel}`;
  }
  return `fallback: ${fromLabel} (${firstTag}) +${failures.length - 1} → ${toLabel}`;
}

export function statusLabel(status: LiveRunRecord["status"]): string {
  if (status === "running") return "Running";
  if (status === "ok") return "Done";
  if (status === "unknown") return "Unknown";
  return "Failed";
}

function setText(el: Element, next: string) {
  if (el.textContent !== next) {
    el.textContent = next;
  }
}

function isNearBottom(el: HTMLElement, thresholdPx = 28): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= thresholdPx;
}

interface RowRefs {
  el: HTMLButtonElement;
  statusSpan: HTMLSpanElement;
  spinnerSpan: HTMLSpanElement;
  statusTextSpan: HTMLSpanElement;
  roleSpan: HTMLSpanElement;
  scoreSpan: HTMLSpanElement;
  modelSpan: HTMLSpanElement;
  timeSpan: HTMLSpanElement;
  taskDiv: HTMLDivElement;
  metaDiv: HTMLDivElement;
  chatBadgeSpan: HTMLSpanElement;
  tokSpan: HTMLSpanElement;
  speedSpan: HTMLSpanElement;
  branchSpan: HTMLSpanElement;
  fallbackSpan: HTMLSpanElement;
  lastStatus: string;
  lastSelected: boolean;
  lastRole: string;
  lastScore: string;
  lastModel: string;
  lastTime: string;
  lastElapsedStart: string;
  lastTask: string;
  lastChatBadge: string;
  lastTok: string;
  lastTokTitle: string;
  lastSpeed: string;
  lastSpeedTitle: string;
  lastBranch: string;
  lastFallback: string;
}

const FILTER_DEFS: Array<{ id: RunFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "ok", label: "Done" },
  { id: "failed", label: "Failed" },
];

export function createSubagentsView(
  root: HTMLElement,
  callbacks: SubagentsViewCallbacks,
  doc: Document = document,
): SubagentsView {
  const el = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
  ): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    return node;
  };

  // Build persistent shell once — never replace root.innerHTML.
  const shell = el("div", "shell");

  const topbar = el("header", "topbar");
  const topbarLeft = el("div", "topbar-left");
  const titleEl = el("h1", "title");
  titleEl.textContent = "Agent Mesh";
  const countPill = el("span", "count-pill");
  topbarLeft.appendChild(titleEl);
  topbarLeft.appendChild(countPill);

  const topbarRight = el("div", "topbar-right");
  const presetSelect = el("select", "select");
  presetSelect.id = "preset-select";
  presetSelect.setAttribute("aria-label", "Active preset");
  presetSelect.hidden = true;
  const refreshBtn = el("button", "btn");
  refreshBtn.type = "button";
  refreshBtn.id = "refresh-btn";
  refreshBtn.textContent = "Refresh";
  topbarRight.appendChild(presetSelect);
  topbarRight.appendChild(refreshBtn);

  topbar.appendChild(topbarLeft);
  topbar.appendChild(topbarRight);

  const quotas = quotaPanel(doc);

  const noticeEl = el("div", "notice");
  noticeEl.hidden = true;

  const pendingBanner = el("div", "pending-banner");
  pendingBanner.hidden = true;
  const pendingSpinner = el("span", "spinner");
  pendingSpinner.setAttribute("aria-hidden", "true");
  const pendingText = el("span");
  pendingBanner.appendChild(pendingSpinner);
  pendingBanner.appendChild(pendingText);

  const unboundCard = el("section", "unbound-card");
  unboundCard.hidden = true;
  const unboundTitle = el("div", "unbound-title");
  unboundTitle.textContent = "This side pane isn't bound to the current chat yet.";
  const unboundDesc = el("p", "unbound-desc");
  unboundDesc.textContent =
    "Binds automatically as soon as this chat starts a subagent, or bind it manually now.";
  const unboundActions = el("div", "unbound-actions");
  const bindChatBtn = el("button", "btn btn-primary");
  bindChatBtn.type = "button";
  bindChatBtn.id = "bind-chat-btn";
  bindChatBtn.textContent = "Bind to this chat";
  unboundActions.appendChild(bindChatBtn);

  const unboundPicker = el("div", "unbound-picker");
  unboundPicker.hidden = true;
  const unboundChatSelect = el("select", "select unbound-chat-select");
  unboundChatSelect.id = "unbound-chat-select";
  unboundChatSelect.setAttribute("aria-label", "Pick an active chat to bind immediately");
  unboundPicker.appendChild(unboundChatSelect);

  const unboundFallback = el("div", "muted");
  const unboundFallbackPrefix = el("span");
  unboundFallbackPrefix.textContent = "Run ";
  const unboundFallbackCode = el("code");
  unboundFallbackCode.textContent = "mesh_monitor";
  const unboundFallbackSuffix = el("span");
  unboundFallbackSuffix.textContent = " from the active chat to bind this pane.";
  unboundFallback.appendChild(unboundFallbackPrefix);
  unboundFallback.appendChild(unboundFallbackCode);
  unboundFallback.appendChild(unboundFallbackSuffix);

  unboundCard.appendChild(unboundTitle);
  unboundCard.appendChild(unboundDesc);
  unboundCard.appendChild(unboundActions);
  unboundCard.appendChild(unboundPicker);
  unboundCard.appendChild(unboundFallback);

  const filtersNav = el("nav", "filters");
  filtersNav.setAttribute("aria-label", "Filter subagent runs");
  const chatFilterSelect = el("select", "select chat-filter-select chat-select");
  chatFilterSelect.id = "chat-filter";
  chatFilterSelect.setAttribute("aria-label", "Filter by chat");
  chatFilterSelect.hidden = true;
  filtersNav.appendChild(chatFilterSelect);

  const renameChatBtn = el("button", "btn chat-rename-btn");
  renameChatBtn.type = "button";
  renameChatBtn.id = "rename-chat-btn";
  renameChatBtn.textContent = "Rename";
  renameChatBtn.setAttribute("title", "Rename selected chat");
  renameChatBtn.hidden = true;
  filtersNav.appendChild(renameChatBtn);

  const renameInline = el("div", "chat-rename-inline");
  renameInline.hidden = true;
  const renameInput = el("input", "chat-rename-input");
  renameInput.type = "text";
  renameInput.id = "rename-chat-input";
  renameInput.maxLength = 64;
  renameInput.placeholder = "Chat name (empty = auto)";
  renameInput.setAttribute("aria-label", "Chat name");
  const renameSaveBtn = el("button", "btn btn-primary");
  renameSaveBtn.type = "button";
  renameSaveBtn.textContent = "Save";
  const renameCancelBtn = el("button", "btn");
  renameCancelBtn.type = "button";
  renameCancelBtn.textContent = "Cancel";
  renameInline.appendChild(renameInput);
  renameInline.appendChild(renameSaveBtn);
  renameInline.appendChild(renameCancelBtn);
  filtersNav.appendChild(renameInline);

  const filterButtons = new Map<RunFilter, HTMLButtonElement>();
  for (const def of FILTER_DEFS) {
    const btn = el("button", "filter-btn");
    btn.type = "button";
    btn.setAttribute("data-filter", def.id);
    btn.textContent = def.label;
    filtersNav.appendChild(btn);
    filterButtons.set(def.id, btn);
  }

  const workspace = el("div", "workspace");
  const runList = el("aside", "run-list");
  const emptyEl = el("div", "empty");
  const loadingEl = el("div", "empty");
  const loadingSpinner = el("span", "spinner");
  loadingSpinner.setAttribute("aria-hidden", "true");
  const loadingText = el("span");
  loadingText.textContent = " Loading runs…";
  loadingEl.appendChild(loadingSpinner);
  loadingEl.appendChild(loadingText);

  const detailPane = el("section", "detail-pane");
  detailPane.hidden = true;

  const detailHead = el("div", "detail-head");
  const detailTitleWrap = el("div", "detail-title-wrap");
  const detailTitle = el("div", "detail-title");
  const detailSub = el("div", "detail-sub");
  const detailStatus = el("span", "status");
  const detailChatBadge = el("span", "chat-badge");
  detailChatBadge.hidden = true;
  const detailRunnerModel = el("span");
  const detailElapsed = el("span", "detail-elapsed");
  const detailTokens = el("span");
  const detailSpeed = el("span", "detail-speed");
  detailSpeed.hidden = true;
  const detailBranch = el("span");
  detailSub.appendChild(detailStatus);
  detailSub.appendChild(detailChatBadge);
  detailSub.appendChild(detailRunnerModel);
  detailSub.appendChild(detailElapsed);
  detailSub.appendChild(detailTokens);
  detailSub.appendChild(detailSpeed);
  detailSub.appendChild(detailBranch);
  detailTitleWrap.appendChild(detailTitle);
  detailTitleWrap.appendChild(detailSub);

  const detailActions = el("div", "detail-actions");
  const attachBtn = el("button", "btn");
  attachBtn.type = "button";
  attachBtn.textContent = "Attach to chat";
  attachBtn.hidden = true;

  const loadLogBtn = el("button", "btn");
  loadLogBtn.type = "button";
  loadLogBtn.textContent = "Full log";
  loadLogBtn.hidden = true;

  const closeDetailBtn = el("button", "btn btn-icon");
  closeDetailBtn.type = "button";
  closeDetailBtn.setAttribute("data-close-detail", "true");
  closeDetailBtn.setAttribute("aria-label", "Hide details");
  closeDetailBtn.setAttribute("title", "Hide details");
  closeDetailBtn.textContent = "×";

  detailActions.appendChild(attachBtn);
  detailActions.appendChild(loadLogBtn);
  detailActions.appendChild(closeDetailBtn);

  detailHead.appendChild(detailTitleWrap);
  detailHead.appendChild(detailActions);

  const judgeBar = el("div", "judge-bar");
  judgeBar.hidden = true;
  const judgeScoreSpan = el("span");
  const judgePolicySpan = el("span");
  const judgeReasonSpan = el("span", "muted");
  judgeBar.appendChild(judgeScoreSpan);
  judgeBar.appendChild(judgePolicySpan);
  judgeBar.appendChild(judgeReasonSpan);

  const filesBar = el("div", "files-bar");
  filesBar.hidden = true;

  const detailTabs = el("div", "detail-tabs");
  const tabResultBtn = el("button", "tab");
  tabResultBtn.type = "button";
  tabResultBtn.setAttribute("data-tab", "result");
  tabResultBtn.textContent = "Result";
  const tabLogBtn = el("button", "tab");
  tabLogBtn.type = "button";
  tabLogBtn.setAttribute("data-tab", "log");
  tabLogBtn.textContent = "Live log";
  detailTabs.appendChild(tabResultBtn);
  detailTabs.appendChild(tabLogBtn);

  const outputPre = el("pre", "output-pre");

  detailPane.appendChild(detailHead);
  detailPane.appendChild(judgeBar);
  detailPane.appendChild(filesBar);
  detailPane.appendChild(detailTabs);
  detailPane.appendChild(outputPre);

  workspace.appendChild(runList);
  workspace.appendChild(detailPane);

  shell.appendChild(topbar);
  shell.appendChild(quotas.root);
  shell.appendChild(noticeEl);
  shell.appendChild(pendingBanner);
  shell.appendChild(unboundCard);
  shell.appendChild(filtersNav);
  shell.appendChild(workspace);

  root.replaceChildren(shell);

  // Persistent delegated listeners (registered once).
  let currentSelectedId: string | null = null;
  let currentDetailOpen = false;
  let currentChats: ChatSummary[] = [];
  let lastUnboundChatsSignature = "";
  let currentSelectedChatFilter: string | null = null;
  let editingChatId: string | null = null;
  let lastPresetsKey = "";
  let lastChatFilterKey = "";
  let lastFilesKey = "";
  let lastOutputKey = "";
  let lastOutputText: string | null = null;
  const rowMap = new Map<string, RowRefs>();

  function closeRenameEditor() {
    editingChatId = null;
    renameInline.hidden = true;
    const canRename =
      Boolean(callbacks.onRenameChat) &&
      Boolean(currentSelectedChatFilter) &&
      currentSelectedChatFilter !== UNASSIGNED_CHAT_FILTER;
    renameChatBtn.hidden = !canRename;
  }

  function openRenameEditor() {
    if (!currentSelectedChatFilter || currentSelectedChatFilter === UNASSIGNED_CHAT_FILTER) return;
    editingChatId = currentSelectedChatFilter;
    const match = currentChats.find((c) => c.chatId === editingChatId);
    renameInput.value = match?.title ?? "";
    renameChatBtn.hidden = true;
    renameInline.hidden = false;
    renameInput.focus();
    renameInput.select();
  }

  function submitRenameEditor() {
    if (!editingChatId) return;
    const targetId = editingChatId;
    const nextTitle = renameInput.value.trim();
    closeRenameEditor();
    callbacks.onRenameChat?.(targetId, nextTitle);
  }

  refreshBtn.addEventListener("click", () => {
    callbacks.onRefresh();
  });

  presetSelect.addEventListener("change", () => {
    if (presetSelect.value) {
      callbacks.onSwitchPreset(presetSelect.value);
    }
  });

  chatFilterSelect.addEventListener("change", () => {
    closeRenameEditor();
    callbacks.onSelectChatFilter?.(chatFilterSelect.value);
  });

  renameChatBtn.addEventListener("click", () => {
    openRenameEditor();
  });

  renameSaveBtn.addEventListener("click", () => {
    submitRenameEditor();
  });

  renameCancelBtn.addEventListener("click", () => {
    closeRenameEditor();
  });

  renameInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      submitRenameEditor();
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      closeRenameEditor();
    }
  });

  bindChatBtn.addEventListener("click", () => {
    callbacks.onBindChat?.();
  });

  unboundChatSelect.addEventListener("change", () => {
    const selectedChatId = unboundChatSelect.value.trim();
    if (!selectedChatId) return;
    unboundChatSelect.value = "";
    callbacks.onBindSpecificChat?.(selectedChatId);
  });

  filtersNav.addEventListener("click", (ev) => {
    const target = ev.target as Element | null;
    const btn = target?.closest("[data-filter]") as HTMLButtonElement | null;
    const filter = btn?.dataset.filter as RunFilter | undefined;
    if (filter) callbacks.onSelectFilter(filter);
  });

  runList.addEventListener("click", (ev) => {
    const target = ev.target as Element | null;
    const btn = target?.closest("[data-run-id]") as HTMLButtonElement | null;
    const id = btn?.dataset.runId;
    if (id) callbacks.onSelectRun(id);
  });

  detailTabs.addEventListener("click", (ev) => {
    const target = ev.target as Element | null;
    const btn = target?.closest("[data-tab]") as HTMLButtonElement | null;
    const tab = btn?.dataset.tab as DetailTab | undefined;
    if (tab) callbacks.onSelectTab(tab);
  });

  attachBtn.addEventListener("click", () => {
    if (currentSelectedId) callbacks.onAttachRun(currentSelectedId);
  });

  loadLogBtn.addEventListener("click", () => {
    if (currentSelectedId) callbacks.onLoadFullLog(currentSelectedId);
  });

  closeDetailBtn.addEventListener("click", () => {
    callbacks.onCloseDetail();
  });

  filesBar.addEventListener("click", (ev) => {
    const target = ev.target as Element | null;
    const btn = target?.closest("[data-open-file]") as HTMLButtonElement | null;
    const file = btn?.dataset.openFile;
    if (file) callbacks.onOpenFile(file);
  });

  function createRow(runId: string): RowRefs {
    const btn = el("button", "run-row");
    btn.type = "button";
    btn.setAttribute("data-run-id", runId);

    const top = el("div", "run-row-top");
    const statusSpan = el("span", "status");
    const spinnerSpan = el("span", "spinner-sm");
    spinnerSpan.hidden = true;
    const statusTextSpan = el("span");
    statusSpan.appendChild(spinnerSpan);
    statusSpan.appendChild(statusTextSpan);

    const roleSpan = el("span", "role-name");
    const scoreSpan = el("span", "badge");
    scoreSpan.hidden = true;
    const modelSpan = el("span", "model-chip");
    const spacer = el("span", "spacer");
    const timeSpan = el("span", "mono-meta");

    top.appendChild(statusSpan);
    top.appendChild(roleSpan);
    top.appendChild(scoreSpan);
    top.appendChild(modelSpan);
    top.appendChild(spacer);
    top.appendChild(timeSpan);

    const taskDiv = el("div", "run-row-task");

    const metaDiv = el("div", "run-row-meta");
    metaDiv.hidden = true;
    const chatBadgeSpan = el("span", "chat-badge");
    chatBadgeSpan.hidden = true;
    const tokSpan = el("span");
    tokSpan.hidden = true;
    const speedSpan = el("span", "run-speed");
    speedSpan.hidden = true;
    const branchSpan = el("span");
    branchSpan.hidden = true;
    const fallbackSpan = el("span");
    fallbackSpan.hidden = true;
    metaDiv.appendChild(chatBadgeSpan);
    metaDiv.appendChild(tokSpan);
    metaDiv.appendChild(speedSpan);
    metaDiv.appendChild(branchSpan);
    metaDiv.appendChild(fallbackSpan);

    btn.appendChild(top);
    btn.appendChild(taskDiv);
    btn.appendChild(metaDiv);

    return {
      el: btn,
      statusSpan,
      spinnerSpan,
      statusTextSpan,
      roleSpan,
      scoreSpan,
      modelSpan,
      timeSpan,
      taskDiv,
      metaDiv,
      chatBadgeSpan,
      tokSpan,
      speedSpan,
      branchSpan,
      fallbackSpan,
      lastStatus: "",
      lastSelected: false,
      lastRole: "",
      lastScore: "",
      lastModel: "",
      lastTime: "",
      lastElapsedStart: "",
      lastTask: "",
      lastChatBadge: "",
      lastTok: "",
      lastTokTitle: "",
      lastSpeed: "",
      lastSpeedTitle: "",
      lastBranch: "",
      lastFallback: "",
    };
  }

  function updateRow(
    row: RowRefs,
    run: LiveRunRecord,
    isSelected: boolean,
    nowMs: number,
    showChatBadge: boolean,
    chats?: ChatSummary[],
  ) {
    if (row.lastSelected !== isSelected) {
      row.el.classList.toggle("selected", isSelected);
      row.lastSelected = isSelected;
    }

    if (row.lastStatus !== run.status) {
      row.statusSpan.className = run.status === "unknown" ? "status" : `status status-${statusClass(run.status)}`;
      row.spinnerSpan.hidden = run.status !== "running";
      setText(row.statusTextSpan, statusLabel(run.status));
      row.lastStatus = run.status;
    }

    const role = "↳ ".repeat(Math.max(0, (run.nativeDepth ?? 1) - 1)) + run.role;
    if (row.lastRole !== role) {
      setText(row.roleSpan, role);
      row.lastRole = role;
    }

    const scoreText = run.op === "native" ? "Native" :
      run.judge && run.judge.effectiveScore ? `S${run.judge.effectiveScore}` : "";
    if (row.lastScore !== scoreText) {
      row.scoreSpan.hidden = !scoreText;
      if (scoreText) setText(row.scoreSpan, scoreText);
      row.lastScore = scoreText;
    }

    const modelText = shortModel(run);
    if (row.lastModel !== modelText) {
      setText(row.modelSpan, modelText);
      row.lastModel = modelText;
    }

    const elapsedStart = run.status === "running" ? run.startedAt : "";
    if (row.lastElapsedStart !== elapsedStart) {
      if (elapsedStart) {
        row.timeSpan.setAttribute("data-elapsed-start", elapsedStart);
      } else {
        row.timeSpan.removeAttribute("data-elapsed-start");
      }
      row.lastElapsedStart = elapsedStart;
    }

    const timeText =
      run.status === "running"
        ? formatElapsed(run.startedAt, nowMs)
        : formatDuration(run.durationMs);
    if (row.lastTime !== timeText) {
      setText(row.timeSpan, timeText);
      row.lastTime = timeText;
    }

    if (row.lastTask !== run.task) {
      setText(row.taskDiv, run.task);
      row.lastTask = run.task;
    }

    const chatBadgeText = showChatBadge ? formatChatBadge(run.chatId, chats) : "";
    const tokText = formatTokens(run.usage, run.runner);
    const tokTitle = tokText ? formatTokensTooltip(run.usage, run.runner) : "";
    // While streaming, only surface speed once a completed step/turn provides generationMs.
    const speedDurationMs = run.status === "running" ? undefined : run.durationMs;
    const speedUsage = speedUsageForDisplay(run.usage, run.runner);
    const speedText = formatOutputSpeed(computeOutputSpeed(speedUsage, speedDurationMs));
    const speedTitle = speedText
      ? formatOutputSpeedTooltip(speedUsage, speedDurationMs)
      : "";
    const branchText = run.worktreeBranch ? `branch ${run.worktreeBranch}` : "";
    const fallbackText = formatFallbackBadge(run);

    if (
      row.lastChatBadge !== chatBadgeText ||
      row.lastTok !== tokText ||
      row.lastTokTitle !== tokTitle ||
      row.lastSpeed !== speedText ||
      row.lastSpeedTitle !== speedTitle ||
      row.lastBranch !== branchText ||
      row.lastFallback !== fallbackText
    ) {
      const hasMeta = Boolean(chatBadgeText || tokText || speedText || branchText || fallbackText);
      row.metaDiv.hidden = !hasMeta;
      row.chatBadgeSpan.hidden = !chatBadgeText;
      if (chatBadgeText) {
        setText(row.chatBadgeSpan, chatBadgeText);
        row.chatBadgeSpan.title = formatChatTooltip(run.chatId, chats);
      }
      row.tokSpan.hidden = !tokText;
      if (tokText) {
        setText(row.tokSpan, tokText);
        row.tokSpan.title = tokTitle;
      }
      row.speedSpan.hidden = !speedText;
      if (speedText) {
        setText(row.speedSpan, speedText);
        row.speedSpan.title = speedTitle;
      } else {
        setText(row.speedSpan, "");
        row.speedSpan.title = "";
      }
      row.branchSpan.hidden = !branchText;
      if (branchText) setText(row.branchSpan, branchText);
      row.fallbackSpan.hidden = !fallbackText;
      if (fallbackText) setText(row.fallbackSpan, fallbackText);
      row.lastChatBadge = chatBadgeText;
      row.lastTok = tokText;
      row.lastTokTitle = tokTitle;
      row.lastSpeed = speedText;
      row.lastSpeedTitle = speedTitle;
      row.lastBranch = branchText;
      row.lastFallback = fallbackText;
    }
  }

  function syncPresets(state: SubagentsViewState) {
    if (state.presets.length === 0) {
      presetSelect.hidden = true;
      return;
    }
    presetSelect.hidden = false;
    presetSelect.disabled = state.switchingPreset;

    const presetsKey = state.presets.map((p) => p.id).join("\0");
    if (presetsKey !== lastPresetsKey) {
      const optionNodes: HTMLOptionElement[] = [];
      for (const preset of state.presets) {
        const opt = el("option");
        opt.value = preset.id;
        opt.textContent = preset.id;
        opt.selected = preset.id === state.activePreset;
        optionNodes.push(opt);
      }
      presetSelect.replaceChildren(...optionNodes);
      lastPresetsKey = presetsKey;
    }

    const targetValue = state.activePreset ?? "";
    if (targetValue && presetSelect.value !== targetValue) {
      presetSelect.value = targetValue;
    }
  }

  function syncChatFilter(state: SubagentsViewState) {
    if (state.scope !== "global") {
      chatFilterSelect.hidden = true;
      renameChatBtn.hidden = true;
      renameInline.hidden = true;
      editingChatId = null;
      currentChats = [];
      currentSelectedChatFilter = null;
      return;
    }
    chatFilterSelect.hidden = false;

    const chats = state.chats ?? [];
    const selectedFilter = state.selectedChatFilter ?? null;
    currentChats = chats;
    currentSelectedChatFilter = selectedFilter;
    if (editingChatId && editingChatId !== selectedFilter) {
      editingChatId = null;
      renameInline.hidden = true;
    }
    const canRename =
      Boolean(callbacks.onRenameChat) &&
      Boolean(selectedFilter) &&
      selectedFilter !== UNASSIGNED_CHAT_FILTER;
    renameChatBtn.hidden = !canRename || Boolean(editingChatId);
    renameChatBtn.disabled = Boolean(state.renamingChat);
    renameSaveBtn.disabled = Boolean(state.renamingChat);
    renameInput.disabled = Boolean(state.renamingChat);

    const totalGlobalRuns =
      chats.length > 0
        ? chats.reduce((acc, chat) => acc + chat.totalCount, 0)
        : state.runs.length;

    const entries: Array<{ value: string; label: string; tooltip: string }> = [
      { value: "", label: `All chats (${totalGlobalRuns})`, tooltip: "All chats" },
    ];

    let matchedSelected = selectedFilter === null;
    for (const chat of chats) {
      const optVal = chat.chatId ?? UNASSIGNED_CHAT_FILTER;
      if (selectedFilter === optVal) matchedSelected = true;
      entries.push({
        value: optVal,
        label: formatChatOptionLabel(chat),
        tooltip: formatChatTooltip(chat.chatId, chats),
      });
    }

    if (!matchedSelected && selectedFilter) {
      entries.push({
        value: selectedFilter,
        label: formatChatBadge(selectedFilter, chats),
        tooltip: formatChatTooltip(selectedFilter, chats),
      });
    }

    const filterKey = entries.map((e) => `${e.value}\u0001${e.label}\u0001${e.tooltip}`).join("\0");
    if (filterKey !== lastChatFilterKey) {
      const optionNodes: HTMLOptionElement[] = [];
      for (const entry of entries) {
        const opt = el("option");
        opt.value = entry.value;
        opt.textContent = entry.label;
        opt.title = entry.tooltip;
        opt.selected = (selectedFilter ?? "") === entry.value;
        optionNodes.push(opt);
      }
      chatFilterSelect.replaceChildren(...optionNodes);
      lastChatFilterKey = filterKey;
    }

    const targetValue = selectedFilter ?? "";
    if (chatFilterSelect.value !== targetValue) {
      chatFilterSelect.value = targetValue;
    }
  }

  function syncFiles(files?: string[]) {
    const list = files ?? [];
    const key = list.join("\0");
    if (key === lastFilesKey) return;
    lastFilesKey = key;

    if (list.length === 0) {
      filesBar.hidden = true;
      return;
    }

    filesBar.hidden = false;
    const nodes: HTMLElement[] = [];
    const label = el("span", "files-label");
    label.textContent = "Files";
    nodes.push(label);
    for (const file of list) {
      const btn = el("button", "file-link");
      btn.type = "button";
      btn.setAttribute("data-open-file", file);
      btn.textContent = file.split("/").slice(-2).join("/");
      nodes.push(btn);
    }
    filesBar.replaceChildren(...nodes);
  }

  function sync(state: SubagentsViewState, nowMs = Date.now()) {
    const isUnboundChat =
      state.scope === "chat" &&
      isUnboundChatView({
        scope: "chat",
        chatId: state.chatId ?? null,
        pendingToolInput: state.pendingToolInput,
      });

    const canPoll =
      state.scope === undefined
        ? true
        : buildSnapshotArgs({
            scope: state.scope,
            chatId: state.chatId ?? null,
            selectedChatFilter: state.selectedChatFilter ?? null,
          }) !== null;
    refreshBtn.disabled = !canPoll;

    const runningCount = state.runs.filter((r) => r.status === "running").length;
    const countText = isUnboundChat
      ? "Unbound"
      : state.loadingFilter
        ? "Loading…"
        : runningCount > 0
          ? `${runningCount} running`
          : `${state.runs.length} runs`;
    setText(countPill, countText);

    syncPresets(state);
    quotas.update(quotaRows(state.quotaBudgets ?? []));

    if (state.statusMessage) {
      noticeEl.hidden = false;
      setText(noticeEl, state.statusMessage);
    } else {
      noticeEl.hidden = true;
    }

    if (state.pendingToolInput && runningCount === 0) {
      pendingBanner.hidden = false;
      const summary = (state.pendingToolInput.task || state.pendingToolInput.query || "").slice(
        0,
        120,
      );
      setText(
        pendingText,
        `Starting ${state.pendingToolInput.role || "subagent"}: ${summary}`,
      );
    } else {
      pendingBanner.hidden = true;
    }

    if (isUnboundChat) {
      unboundCard.hidden = false;
      filtersNav.hidden = true;
      workspace.hidden = true;
      const canSend = Boolean(state.canSendMessage);
      unboundActions.hidden = !canSend;
      unboundFallback.hidden = canSend;
      if (canSend) {
        bindChatBtn.disabled = Boolean(state.bindingChat);
        setText(bindChatBtn, state.bindingChat ? "Binding…" : "Bind to this chat");
      }
      const bindableChats = (state.chats ?? []).filter(
        (c): c is ChatSummary & { chatId: string } =>
          Boolean(c.chatId && c.chatId.trim() && c.chatId !== UNASSIGNED_CHAT_FILTER),
      );
      if (bindableChats.length > 0) {
        unboundPicker.hidden = false;
        const sig = bindableChats
          .map((c) => `${c.chatId}:${c.label}:${c.totalCount}:${c.runningCount}`)
          .join("|");
        if (sig !== lastUnboundChatsSignature) {
          lastUnboundChatsSignature = sig;
          const opts: HTMLOptionElement[] = [];
          const placeholderOpt = el("option");
          placeholderOpt.value = "";
          placeholderOpt.textContent = "Or pick an active chat to bind now…";
          opts.push(placeholderOpt);
          for (const chat of bindableChats) {
            const opt = el("option");
            opt.value = chat.chatId;
            opt.textContent = formatChatOptionLabel(chat);
            opts.push(opt);
          }
          unboundChatSelect.replaceChildren(...opts);
          unboundChatSelect.value = "";
        }
      } else {
        unboundPicker.hidden = true;
        lastUnboundChatsSignature = "";
      }
      currentSelectedId = null;
      currentDetailOpen = false;
      return;
    }

    unboundCard.hidden = true;
    filtersNav.hidden = false;
    workspace.hidden = false;

    syncChatFilter(state);

    for (const [filterId, btn] of filterButtons) {
      btn.classList.toggle("active", state.filter === filterId);
    }

    const filtered =
      state.filter === "all"
        ? state.runs
        : state.runs.filter((r) => r.status === state.filter);

    const selected =
      state.loadingFilter || !state.detailOpen
        ? null
        : (filtered.find((r) => r.id === state.selectedRunId) ??
          state.runs.find((r) => r.id === state.selectedRunId) ??
          filtered[0] ??
          null);

    currentSelectedId = selected?.id ?? null;
    currentDetailOpen = Boolean(selected);

    // Reconcile run list in-place (preserving existing DOM nodes and scrollTop).
    if (state.loadingFilter) {
      for (const row of rowMap.values()) {
        row.el.remove();
      }
      rowMap.clear();
      if (emptyEl.parentNode === runList) {
        emptyEl.remove();
      }
      if (loadingEl.parentNode !== runList) {
        runList.appendChild(loadingEl);
      }
    } else if (filtered.length === 0) {
      for (const row of rowMap.values()) {
        row.el.remove();
      }
      rowMap.clear();
      if (loadingEl.parentNode === runList) {
        loadingEl.remove();
      }
      setText(
        emptyEl,
        state.runs.length === 0
          ? state.scope === "global"
            ? "No subagent runs recorded yet across chats."
            : state.scope === "chat"
              ? "No subagent runs in this chat yet. Runs started via mesh_research or mesh_delegate appear here live."
              : "No subagent runs yet. Runs started via mesh_research or mesh_delegate appear here live."
          : "No runs match this filter.",
      );
      if (emptyEl.parentNode !== runList) {
        runList.appendChild(emptyEl);
      }
    } else {
      if (loadingEl.parentNode === runList) {
        loadingEl.remove();
      }
      if (emptyEl.parentNode === runList) {
        emptyEl.remove();
      }
      const showChatBadgeOnCards =
        state.scope === "global" && (state.selectedChatFilter ?? null) === null;
      const keepIds = new Set(filtered.map((r) => r.id));
      for (const [id, row] of rowMap) {
        if (!keepIds.has(id)) {
          row.el.remove();
          rowMap.delete(id);
        }
      }

      for (let i = 0; i < filtered.length; i++) {
        const run = filtered[i]!;
        let row = rowMap.get(run.id);
        if (!row) {
          row = createRow(run.id);
          rowMap.set(run.id, row);
        }
        updateRow(
          row,
          run,
          Boolean(selected && selected.id === run.id),
          nowMs,
          showChatBadgeOnCards,
          state.chats,
        );

        const currentAtIdx = runList.children[i] ?? null;
        if (currentAtIdx !== row.el) {
          runList.insertBefore(row.el, currentAtIdx);
        }
      }
    }

    workspace.classList.toggle("detail-hidden", !selected);

    if (!selected) {
      detailPane.hidden = true;
      return;
    }

    detailPane.hidden = false;

    tabLogBtn.hidden = selected.op === "native" && !selected.logTail;
    const activeTab: DetailTab = tabLogBtn.hidden ? "result" :
      selected.status === "running" && state.detailTab === "result" && !selected.resultPreview
        ? "log"
        : state.detailTab;

    setText(detailTitle, selected.task);
    detailStatus.className = selected.status === "unknown" ? "status" : `status status-${statusClass(selected.status)}`;
    setText(detailStatus, statusLabel(selected.status));

    if (state.scope === "global") {
      detailChatBadge.hidden = false;
      setText(detailChatBadge, formatChatBadge(selected.chatId, state.chats));
      detailChatBadge.title = formatChatTooltip(selected.chatId, state.chats);
    } else {
      detailChatBadge.hidden = true;
    }

    setText(detailRunnerModel, `${selected.op === "native" ? "Native · " : ""}${selected.runner} / ${shortModel(selected)}`);
    if (selected.status === "running") {
      detailElapsed.setAttribute("data-elapsed-start", selected.startedAt);
    } else {
      detailElapsed.removeAttribute("data-elapsed-start");
    }
    setText(
      detailElapsed,
      selected.status === "running"
        ? formatElapsed(selected.startedAt, nowMs)
        : formatDuration(selected.durationMs),
    );

    const tokText = formatTokens(selected.usage, selected.runner);
    detailTokens.hidden = !tokText;
    if (tokText) {
      setText(detailTokens, tokText);
      detailTokens.title = formatTokensTooltip(selected.usage, selected.runner);
    }

    const detailSpeedDurationMs =
      selected.status === "running" ? undefined : selected.durationMs;
    const detailSpeedUsage = speedUsageForDisplay(selected.usage, selected.runner);
    const detailSpeedText = formatOutputSpeed(
      computeOutputSpeed(detailSpeedUsage, detailSpeedDurationMs),
    );
    detailSpeed.hidden = !detailSpeedText;
    if (detailSpeedText) {
      setText(detailSpeed, detailSpeedText);
      detailSpeed.title = formatOutputSpeedTooltip(
        detailSpeedUsage,
        detailSpeedDurationMs,
      );
    } else {
      setText(detailSpeed, "");
      detailSpeed.title = "";
    }

    const branchText = selected.worktreeBranch ?? "";
    detailBranch.hidden = !branchText;
    if (branchText) setText(detailBranch, branchText);

    const showAttach =
      canAttachRunToChat({
        scope: state.scope ?? "chat",
        canUpdateContext: state.canUpdateContext,
        manualChatBinding: state.manualChatBinding,
      }) && selected.op !== "native" && selected.status !== "running";
    attachBtn.hidden = !showAttach;
    if (!attachBtn.hidden) {
      attachBtn.setAttribute("data-attach-run", selected.id);
    }

    loadLogBtn.hidden = activeTab !== "log" || selected.op === "native";
    if (!loadLogBtn.hidden) {
      loadLogBtn.setAttribute("data-load-log", selected.id);
      loadLogBtn.disabled = state.loadingLog;
      setText(loadLogBtn, state.loadingLog ? "Loading…" : "Full log");
    }

    if (selected.judge && (selected.judge.reason || selected.judge.policyNote)) {
      judgeBar.hidden = false;
      setText(
        judgeScoreSpan,
        `Judge: score ${selected.judge.rawScore ?? "—"} → ${selected.judge.effectiveScore ?? "—"}`,
      );
      judgePolicySpan.hidden = !selected.judge.policyNote;
      if (selected.judge.policyNote) setText(judgePolicySpan, selected.judge.policyNote);
      judgeReasonSpan.hidden = !selected.judge.reason;
      if (selected.judge.reason) setText(judgeReasonSpan, selected.judge.reason);
    } else {
      judgeBar.hidden = true;
    }

    syncFiles(selected.changedFiles);

    tabResultBtn.classList.toggle("active", activeTab === "result");
    tabLogBtn.classList.toggle("active", activeTab === "log");

    const fullLog = state.fullLogs[selected.id];
    const logContent = fullLog ?? (selected.logTail || (selected.op === "native" ? "No native log available." : "Waiting for output…"));
    const resultContent =
      selected.resultPreview ||
      selected.error ||
      (selected.status === "running" ? "Subagent is still running…" : "No text output returned.");
    const nextOutput = activeTab === "log" ? logContent : resultContent;
    const nextOutputKey = `${selected.id}:${activeTab}`;

    if (nextOutputKey !== lastOutputKey) {
      lastOutputKey = nextOutputKey;
      lastOutputText = nextOutput;
      outputPre.textContent = nextOutput;
      if (activeTab === "log" && selected.status === "running") {
        outputPre.scrollTop = outputPre.scrollHeight;
      } else {
        outputPre.scrollTop = 0;
        outputPre.scrollLeft = 0;
      }
    } else if (nextOutput !== lastOutputText) {
      const shouldFollow =
        activeTab === "log" && selected.status === "running" && isNearBottom(outputPre);
      const prevTop = outputPre.scrollTop;
      const prevLeft = outputPre.scrollLeft;
      lastOutputText = nextOutput;
      outputPre.textContent = nextOutput;
      if (shouldFollow) {
        outputPre.scrollTop = outputPre.scrollHeight;
      } else {
        outputPre.scrollTop = prevTop;
        outputPre.scrollLeft = prevLeft;
      }
    }
  }

  function updateElapsed(runs: LiveRunRecord[], nowMs = Date.now()) {
    for (const run of runs) {
      if (run.status !== "running") continue;
      const timeText = formatElapsed(run.startedAt, nowMs);
      const row = rowMap.get(run.id);
      if (row && row.lastTime !== timeText) {
        setText(row.timeSpan, timeText);
        row.lastTime = timeText;
      }
      if (currentDetailOpen && currentSelectedId === run.id) {
        setText(detailElapsed, timeText);
      }
    }
  }

  return { sync, updateElapsed };
}
