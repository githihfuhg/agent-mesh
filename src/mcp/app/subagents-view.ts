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
  totalTokens?: number;
  costUsd?: number;
}

export interface LiveRunRecord {
  id: string;
  status: "running" | "ok" | "failed";
  op: "research" | "delegate";
  role: string;
  runner: string;
  model?: string;
  variant?: string;
  task: string;
  cwd: string;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  durationMs?: number;
  attempt: number;
  fallbackUsed: boolean;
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

export interface PendingToolInput {
  task?: string;
  query?: string;
  role?: string;
  cwd?: string;
}

export type RunFilter = "all" | "running" | "ok" | "failed";
export type DetailTab = "result" | "log";

export interface SubagentsViewState {
  runs: LiveRunRecord[];
  activePreset: string | null;
  presets: PresetOption[];
  selectedRunId: string | null;
  filter: RunFilter;
  detailTab: DetailTab;
  detailOpen: boolean;
  fullLogs: Record<string, string>;
  loadingLog: boolean;
  switchingPreset: boolean;
  pendingToolInput: PendingToolInput | null;
  canUpdateContext: boolean;
  statusMessage: string | null;
}

export interface SubagentsViewCallbacks {
  onSelectRun: (runId: string) => void;
  onSelectFilter: (filter: RunFilter) => void;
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

export function formatTokens(usage?: RunUsage): string {
  if (!usage) return "";
  const total =
    usage.totalTokens ??
    (usage.inputTokens ?? 0) +
      (usage.outputTokens ?? 0) +
      (usage.reasoningTokens ?? 0) +
      (usage.cacheReadTokens ?? 0);
  if (!total) return "";
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tok`;
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k tok`;
  return `${total} tok`;
}

export function shortModel(run: Pick<LiveRunRecord, "runner" | "model" | "variant">): string {
  const model = run.model ? run.model.replace(/^[^/]+\//, "") : run.runner;
  return run.variant ? `${model}#${run.variant}` : model;
}

export function statusLabel(status: LiveRunRecord["status"]): string {
  if (status === "running") return "Running";
  if (status === "ok") return "Done";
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
  tokSpan: HTMLSpanElement;
  branchSpan: HTMLSpanElement;
  fallbackSpan: HTMLSpanElement;
  lastStatus: string;
  lastSelected: boolean;
  lastRole: string;
  lastScore: string;
  lastModel: string;
  lastTime: string;
  lastTask: string;
  lastTok: string;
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

  const noticeEl = el("div", "notice");
  noticeEl.hidden = true;

  const pendingBanner = el("div", "pending-banner");
  pendingBanner.hidden = true;
  const pendingSpinner = el("span", "spinner");
  pendingSpinner.setAttribute("aria-hidden", "true");
  const pendingText = el("span");
  pendingBanner.appendChild(pendingSpinner);
  pendingBanner.appendChild(pendingText);

  const filtersNav = el("nav", "filters");
  filtersNav.setAttribute("aria-label", "Filter subagent runs");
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

  const detailPane = el("section", "detail-pane");
  detailPane.hidden = true;

  const detailHead = el("div", "detail-head");
  const detailTitleWrap = el("div", "detail-title-wrap");
  const detailTitle = el("div", "detail-title");
  const detailSub = el("div", "detail-sub");
  const detailStatus = el("span", "status");
  const detailRunnerModel = el("span");
  const detailElapsed = el("span", "detail-elapsed");
  const detailTokens = el("span");
  const detailBranch = el("span");
  detailSub.appendChild(detailStatus);
  detailSub.appendChild(detailRunnerModel);
  detailSub.appendChild(detailElapsed);
  detailSub.appendChild(detailTokens);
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
  shell.appendChild(noticeEl);
  shell.appendChild(pendingBanner);
  shell.appendChild(filtersNav);
  shell.appendChild(workspace);

  root.replaceChildren(shell);

  // Persistent delegated listeners (registered once).
  let currentSelectedId: string | null = null;
  let currentDetailOpen = false;
  let lastPresetsKey = "";
  let lastFilesKey = "";
  let lastOutputKey = "";
  let lastOutputText: string | null = null;
  const rowMap = new Map<string, RowRefs>();

  refreshBtn.addEventListener("click", () => {
    callbacks.onRefresh();
  });

  presetSelect.addEventListener("change", () => {
    if (presetSelect.value) {
      callbacks.onSwitchPreset(presetSelect.value);
    }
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
    const tokSpan = el("span");
    tokSpan.hidden = true;
    const branchSpan = el("span");
    branchSpan.hidden = true;
    const fallbackSpan = el("span");
    fallbackSpan.hidden = true;
    metaDiv.appendChild(tokSpan);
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
      tokSpan,
      branchSpan,
      fallbackSpan,
      lastStatus: "",
      lastSelected: false,
      lastRole: "",
      lastScore: "",
      lastModel: "",
      lastTime: "",
      lastTask: "",
      lastTok: "",
      lastBranch: "",
      lastFallback: "",
    };
  }

  function updateRow(row: RowRefs, run: LiveRunRecord, isSelected: boolean, nowMs: number) {
    if (row.lastSelected !== isSelected) {
      row.el.classList.toggle("selected", isSelected);
      row.lastSelected = isSelected;
    }

    if (row.lastStatus !== run.status) {
      row.statusSpan.className = `status status-${run.status}`;
      row.spinnerSpan.hidden = run.status !== "running";
      setText(row.statusTextSpan, statusLabel(run.status));
      row.lastStatus = run.status;
    }

    if (row.lastRole !== run.role) {
      setText(row.roleSpan, run.role);
      row.lastRole = run.role;
    }

    const scoreText =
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

    const tokText = formatTokens(run.usage);
    const branchText = run.worktreeBranch ? `branch ${run.worktreeBranch}` : "";
    const fallbackText =
      (tokText || run.worktreeBranch) && run.fallbackUsed ? `fallback #${run.attempt}` : "";

    if (
      row.lastTok !== tokText ||
      row.lastBranch !== branchText ||
      row.lastFallback !== fallbackText
    ) {
      const hasMeta = Boolean(tokText || branchText);
      row.metaDiv.hidden = !hasMeta;
      row.tokSpan.hidden = !tokText;
      if (tokText) setText(row.tokSpan, tokText);
      row.branchSpan.hidden = !branchText;
      if (branchText) setText(row.branchSpan, branchText);
      row.fallbackSpan.hidden = !fallbackText;
      if (fallbackText) setText(row.fallbackSpan, fallbackText);
      row.lastTok = tokText;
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
    const runningCount = state.runs.filter((r) => r.status === "running").length;
    setText(countPill, runningCount > 0 ? `${runningCount} running` : `${state.runs.length} runs`);

    syncPresets(state);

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

    for (const [filterId, btn] of filterButtons) {
      btn.classList.toggle("active", state.filter === filterId);
    }

    const filtered =
      state.filter === "all"
        ? state.runs
        : state.runs.filter((r) => r.status === state.filter);

    const selected = state.detailOpen
      ? (filtered.find((r) => r.id === state.selectedRunId) ??
        state.runs.find((r) => r.id === state.selectedRunId) ??
        filtered[0] ??
        null)
      : null;

    currentSelectedId = selected?.id ?? null;
    currentDetailOpen = Boolean(selected);

    // Reconcile run list in-place (preserving existing DOM nodes and scrollTop).
    if (filtered.length === 0) {
      for (const row of rowMap.values()) {
        row.el.remove();
      }
      rowMap.clear();
      setText(
        emptyEl,
        state.runs.length === 0
          ? "No subagent runs yet. Runs started via mesh_research or mesh_delegate appear here live."
          : "No runs match this filter.",
      );
      if (emptyEl.parentNode !== runList) {
        runList.appendChild(emptyEl);
      }
    } else {
      if (emptyEl.parentNode === runList) {
        emptyEl.remove();
      }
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
        updateRow(row, run, Boolean(selected && selected.id === run.id), nowMs);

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

    const activeTab: DetailTab =
      selected.status === "running" && state.detailTab === "result" && !selected.resultPreview
        ? "log"
        : state.detailTab;

    setText(detailTitle, selected.task);
    detailStatus.className = `status status-${selected.status}`;
    setText(detailStatus, statusLabel(selected.status));
    setText(detailRunnerModel, `${selected.runner} / ${shortModel(selected)}`);
    setText(
      detailElapsed,
      selected.status === "running"
        ? formatElapsed(selected.startedAt, nowMs)
        : formatDuration(selected.durationMs),
    );

    const tokText = formatTokens(selected.usage);
    detailTokens.hidden = !tokText;
    if (tokText) setText(detailTokens, tokText);

    const branchText = selected.worktreeBranch ?? "";
    detailBranch.hidden = !branchText;
    if (branchText) setText(detailBranch, branchText);

    attachBtn.hidden = !(state.canUpdateContext && selected.status !== "running");
    if (!attachBtn.hidden) {
      attachBtn.setAttribute("data-attach-run", selected.id);
    }

    loadLogBtn.hidden = activeTab !== "log";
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
    const logContent = fullLog ?? (selected.logTail || "Waiting for output…");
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
