import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";
import {
  applySnapshotIfCurrent,
  applyToolInput,
  applyToolResult,
  BIND_CHAT_MESSAGE,
  buildLogArgs,
  buildPresetArgs,
  buildSnapshotArgs,
  canAttachRunToChat,
  createInitialUiState,
  detectInitialScope,
  formatChatBadge,
  formatChatOptionLabel,
  isUnboundChatView,
  selectGlobalChatFilter,
  shouldApplyResponse,
  statusClass,
  UNASSIGNED_CHAT_FILTER,
  type LiveRunRecord,
  type RunUsage,
  type SnapshotPayload,
} from "./state.ts";

const state = createInitialUiState();
let snapshotSeq = 0;
let activeFetchSeq = 0;
let inFlightGeneration: number | null = null;
let pendingRefetch = false;

const app = new App({ name: "Agent Mesh", version: "0.3.0" }, {});

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(sec < 10 ? 1 : 0)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}m ${s}s`;
}

function formatElapsed(startedAt: string): string {
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "0s";
  return formatDuration(Math.max(0, Date.now() - startMs));
}

function updateElapsedTimers(): void {
  document.querySelectorAll<HTMLElement>("[data-elapsed-start]").forEach((el) => {
    const startedAt = el.dataset.elapsedStart;
    if (startedAt) {
      el.textContent = formatElapsed(startedAt);
    }
  });
}

function formatTokens(usage?: RunUsage): string {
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

function shortModel(run: Pick<LiveRunRecord, "runner" | "model" | "variant">): string {
  const model = run.model ? run.model.replace(/^[^/]+\//, "") : run.runner;
  return run.variant ? `${model}#${run.variant}` : model;
}

function statusLabel(status: LiveRunRecord["status"]): string {
  if (status === "running") return "Running";
  if (status === "ok") return "Done";
  return "Failed";
}

function extractStructured(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const rec = result as Record<string, unknown>;
  if (rec.structuredContent && typeof rec.structuredContent === "object") {
    return rec.structuredContent as Record<string, unknown>;
  }
  const content = rec.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        typeof (block as Record<string, unknown>).text === "string"
      ) {
        const text = (block as Record<string, unknown>).text as string;
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
        } catch {
          // Plain text content.
        }
      }
    }
  }
  return null;
}

function scheduleNextPoll() {
  if (state.pollTimer !== null) {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  if (!buildSnapshotArgs(state)) {
    return;
  }
  const hasRunning =
    Boolean(state.pendingToolInput) || state.runs.some((r) => r.status === "running");
  const delay = hasRunning ? 1200 : 5000;
  state.pollTimer = window.setTimeout(() => {
    void fetchSnapshot();
  }, delay);
}

async function fetchSnapshot(force = false) {
  const args = buildSnapshotArgs(state);
  if (!args) {
    scheduleNextPoll();
    return;
  }
  const gen = state.scopeGeneration;
  if (state.inFlightSnapshot && inFlightGeneration === gen) {
    if (force) {
      pendingRefetch = true;
    }
    return;
  }
  const seq = ++snapshotSeq;
  activeFetchSeq = seq;
  inFlightGeneration = gen;
  state.inFlightSnapshot = true;
  pendingRefetch = false;
  try {
    const res = await app.callServerTool({
      name: "mesh_app_snapshot",
      arguments: args,
    });
    if (seq !== snapshotSeq || !shouldApplyResponse(state, gen)) return;
    const data = extractStructured(res);
    if (data && applySnapshotIfCurrent(state, data as Partial<SnapshotPayload>, gen)) {
      render();
    } else if (state.loadingFilter) {
      state.loadingFilter = false;
      render();
    }
  } catch {
    // Polling failures are non-fatal; retry on next tick.
    if (seq === activeFetchSeq && shouldApplyResponse(state, gen) && state.loadingFilter) {
      state.loadingFilter = false;
      render();
    }
  } finally {
    if (seq === activeFetchSeq) {
      state.inFlightSnapshot = false;
      inFlightGeneration = null;
      if (pendingRefetch) {
        pendingRefetch = false;
        void fetchSnapshot();
      } else {
        scheduleNextPoll();
      }
    }
  }
}

async function loadFullLog(runId: string) {
  const args = buildLogArgs(runId, state);
  if (!args) {
    state.statusMessage = "Bind this pane to a chat before loading logs.";
    render();
    return;
  }
  const gen = state.scopeGeneration;
  state.loadingLog = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "mesh_app_run_log",
      arguments: args,
    });
    if (!shouldApplyResponse(state, gen)) return;
    const isErr = Boolean(res && typeof res === "object" && (res as { isError?: boolean }).isError);
    const data = extractStructured(res);
    if (isErr) {
      state.statusMessage = "Could not load log for this run.";
    } else if (data && typeof data.log === "string") {
      state.fullLogs[runId] = data.log;
    }
  } catch {
    if (!shouldApplyResponse(state, gen)) return;
    state.statusMessage = "Failed to load log file.";
  } finally {
    if (shouldApplyResponse(state, gen)) {
      state.loadingLog = false;
      render();
    }
  }
}

async function switchPreset(presetId: string) {
  if (!presetId || presetId === state.activePreset) return;
  const gen = state.scopeGeneration;
  state.switchingPreset = true;
  state.statusMessage = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "mesh_app_apply_preset",
      arguments: buildPresetArgs(presetId, state),
    });
    if (!shouldApplyResponse(state, gen)) return;
    const data = extractStructured(res);
    if (data && applySnapshotIfCurrent(state, data as Partial<SnapshotPayload>, gen)) {
      snapshotSeq++;
      scheduleNextPoll();
      state.statusMessage = `Preset switched to ${presetId}`;
    }
  } catch {
    if (!shouldApplyResponse(state, gen)) return;
    state.statusMessage = `Failed to switch preset to ${presetId}`;
  } finally {
    state.switchingPreset = false;
    render();
  }
}

async function bindToCurrentChat() {
  if (!state.canSendMessage || state.bindingChat) return;
  state.bindingChat = true;
  state.statusMessage = null;
  render();
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: BIND_CHAT_MESSAGE }],
    });
    if (res?.isError) {
      state.statusMessage =
        "Could not bind pane automatically. Ask the chat to call mesh_monitor.";
    } else {
      state.statusMessage = "Requested chat binding — waiting for mesh_monitor…";
    }
  } catch {
    state.statusMessage =
      "Could not bind pane automatically. Ask the chat to call mesh_monitor.";
  } finally {
    state.bindingChat = false;
    render();
  }
}

async function openFileInSidePane(filePath: string) {
  const uri = filePath.startsWith("file://") ? filePath : `file://${filePath}`;
  try {
    // Antigravity extension: open workspace file in its own side pane tab.
    await (app as unknown as {
      request: (req: unknown, schema?: unknown) => Promise<unknown>;
    }).request({
      method: "com.google.antigravity/toggle-aux-pane",
      params: { tabType: "fileView", uri },
    });
  } catch {
    // Unsupported in global view or non-Antigravity hosts.
  }
}

async function attachRunToChat(run: LiveRunRecord) {
  if (!canAttachRunToChat(state)) return;
  const body = run.resultPreview || run.logTail || run.error || "(no output)";
  const header = `[agent-mesh ${run.role} | ${run.runner}:${shortModel(run)} | ${run.status}] ${run.task}`;
  try {
    await app.updateModelContext({
      content: [
        {
          type: "text",
          text: `${header}\n\n${body.slice(0, 6000)}`,
          _meta: {
            "com.google.antigravity/ui": {
              label: `Subagent: ${run.role}`,
            },
          },
        } as unknown as { type: "text"; text: string },
      ],
    });
    state.statusMessage = "Attached subagent result to next message.";
    render();
  } catch {
    state.statusMessage = "Could not attach context in this view.";
    render();
  }
}

function getFilteredRuns(): LiveRunRecord[] {
  if (state.filter === "all") return state.runs;
  return state.runs.filter((r) => r.status === state.filter);
}

function renderGlobalChatFilter(): string {
  if (state.scope !== "global") return "";
  const totalGlobalRuns =
    state.chats.length > 0
      ? state.chats.reduce((acc, chat) => acc + chat.totalCount, 0)
      : state.runs.length;
  const options: string[] = [
    `<option value=""${state.selectedChatFilter === null ? " selected" : ""}>${esc(
      `All chats (${totalGlobalRuns})`,
    )}</option>`,
  ];

  let matchedSelected = state.selectedChatFilter === null;
  for (const chat of state.chats) {
    const optVal = chat.chatId ?? UNASSIGNED_CHAT_FILTER;
    const isSel = state.selectedChatFilter === optVal;
    if (isSel) matchedSelected = true;
    options.push(
      `<option value="${esc(optVal)}"${isSel ? " selected" : ""}>${esc(
        formatChatOptionLabel(chat),
      )}</option>`,
    );
  }

  if (!matchedSelected && state.selectedChatFilter) {
    options.push(
      `<option value="${esc(state.selectedChatFilter)}" selected>${esc(
        formatChatBadge(state.selectedChatFilter),
      )}</option>`,
    );
  }

  return `<select id="chat-filter" class="select chat-filter-select" aria-label="Filter by chat">${options.join("")}</select>`;
}

function render() {
  const root = document.getElementById("root");
  if (!root) return;

  const canPoll = buildSnapshotArgs(state) !== null;
  const isUnboundChat = isUnboundChatView(state);
  const runningCount = state.runs.filter((r) => r.status === "running").length;
  const filtered = getFilteredRuns();
  const selected =
    filtered.find((r) => r.id === state.selectedRunId) ??
    state.runs.find((r) => r.id === state.selectedRunId) ??
    filtered[0] ??
    null;

  const presetOptionsHtml = state.presets
    .map(
      (p) =>
        `<option value="${esc(p.id)}"${p.id === state.activePreset ? " selected" : ""}>${esc(p.id)}</option>`,
    )
    .join("");

  const countText = isUnboundChat
    ? "Unbound"
    : state.loadingFilter
      ? "Loading…"
      : runningCount > 0
        ? `${runningCount} running`
        : `${state.runs.length} runs`;

  const pendingBanner =
    state.pendingToolInput && runningCount === 0
      ? `<div class="pending-banner">
          <span class="spinner" aria-hidden="true"></span>
          <span>Starting ${esc(state.pendingToolInput.role || "subagent")}: ${esc(
            (state.pendingToolInput.task || state.pendingToolInput.query || "").slice(0, 120),
          )}</span>
        </div>`
      : "";

  let mainBodyHtml = "";
  if (isUnboundChat) {
    mainBodyHtml = `<section class="unbound-card">
      <div class="unbound-title">This side pane isn't bound to the current chat yet.</div>
      <p class="unbound-desc">Each chat monitor is locked to its own conversation and never shows subagents from other chats.</p>
      ${
        state.canSendMessage
          ? `<div class="unbound-actions">
              <button type="button" id="bind-chat-btn" class="btn btn-primary"${
                state.bindingChat ? " disabled" : ""
              }>${state.bindingChat ? "Binding…" : "Bind to this chat"}</button>
            </div>`
          : `<div class="muted">Run <code>mesh_monitor</code> from the active chat to bind this pane.</div>`
      }
    </section>`;
  } else {
    const showChatBadgeOnCards = state.scope === "global" && state.selectedChatFilter === null;

    const listHtml = state.loadingFilter
      ? `<div class="empty"><span class="spinner" aria-hidden="true"></span> Loading runs…</div>`
      : filtered.length === 0
        ? `<div class="empty">${
            state.runs.length === 0
              ? state.scope === "global"
                ? "No subagent runs recorded yet across chats."
                : "No subagent runs in this chat yet. Runs started via mesh_research or mesh_delegate appear here live."
              : "No runs match this filter."
          }</div>`
        : filtered
            .map((run) => {
              const isSelected = selected?.id === run.id;
              const timeText =
                run.status === "running"
                  ? formatElapsed(run.startedAt)
                  : formatDuration(run.durationMs);
              const tokText = formatTokens(run.usage);
              const scoreBadge =
                run.judge && run.judge.effectiveScore
                  ? `<span class="badge">S${esc(String(run.judge.effectiveScore))}</span>`
                  : "";
              const chatBadge = showChatBadgeOnCards
                ? `<span class="chat-badge">${esc(formatChatBadge(run.chatId, state.chats))}</span>`
                : "";
              const hasMetaRow = Boolean(
                chatBadge || tokText || run.worktreeBranch || run.fallbackUsed,
              );
              return `<button type="button" class="run-row${isSelected ? " selected" : ""}" data-run-id="${esc(run.id)}">
                <div class="run-row-top">
                  <span class="status status-${statusClass(run.status)}">${
                    run.status === "running" ? '<span class="spinner-sm"></span>' : ""
                  }${statusLabel(run.status)}</span>
                  <span class="role-name">${esc(run.role)}</span>
                  ${scoreBadge}
                  <span class="model-chip">${esc(shortModel(run))}</span>
                  <span class="spacer"></span>
                  <span class="mono-meta"${
                    run.status === "running" ? ` data-elapsed-start="${esc(run.startedAt)}"` : ""
                  }>${esc(timeText)}</span>
                </div>
                <div class="run-row-task">${esc(run.task)}</div>
                ${
                  hasMetaRow
                    ? `<div class="run-row-meta">
                        ${chatBadge}
                        ${tokText ? `<span>${esc(tokText)}</span>` : ""}
                        ${run.worktreeBranch ? `<span>branch ${esc(run.worktreeBranch)}</span>` : ""}
                        ${run.fallbackUsed ? `<span>fallback #${esc(String(run.attempt))}</span>` : ""}
                      </div>`
                    : ""
                }
              </button>`;
            })
            .join("");

    let detailHtml = "";
    if (selected) {
      const activeTab =
        selected.status === "running" && state.detailTab === "result" && !selected.resultPreview
          ? "log"
          : state.detailTab;

      const fullLog = state.fullLogs[selected.id];
      const logContent = fullLog ?? (selected.logTail || "Waiting for output…");
      const resultContent =
        selected.resultPreview ||
        selected.error ||
        (selected.status === "running" ? "Subagent is still running…" : "No text output returned.");

      const filesHtml =
        selected.changedFiles && selected.changedFiles.length > 0
          ? `<div class="files-bar">
              <span class="files-label">Files</span>
              ${selected.changedFiles
                .map(
                  (file) =>
                    `<button type="button" class="file-link" data-open-file="${esc(file)}">${esc(
                      file.split("/").slice(-2).join("/"),
                    )}</button>`,
                )
                .join("")}
            </div>`
          : "";

      const judgeLine =
        selected.judge && (selected.judge.reason || selected.judge.policyNote)
          ? `<div class="judge-bar">
              <span>Judge: score ${esc(String(selected.judge.rawScore ?? "—"))} → ${esc(String(selected.judge.effectiveScore ?? "—"))}</span>
              ${selected.judge.policyNote ? `<span>${esc(selected.judge.policyNote)}</span>` : ""}
              ${selected.judge.reason ? `<span class="muted">${esc(selected.judge.reason)}</span>` : ""}
            </div>`
          : "";

      const showAttach = canAttachRunToChat(state) && selected.status !== "running";
      const detailChatBadge =
        state.scope === "global"
          ? `<span class="chat-badge">${esc(formatChatBadge(selected.chatId, state.chats))}</span>`
          : "";

      detailHtml = `<section class="detail-pane">
        <div class="detail-head">
          <div class="detail-title-wrap">
            <div class="detail-title">${esc(selected.task)}</div>
            <div class="detail-sub">
              <span class="status status-${statusClass(selected.status)}">${statusLabel(selected.status)}</span>
              ${detailChatBadge}
              <span>${esc(selected.runner)} / ${esc(shortModel(selected))}</span>
              <span${
                selected.status === "running"
                  ? ` data-elapsed-start="${esc(selected.startedAt)}"`
                  : ""
              }>${
                selected.status === "running"
                  ? esc(formatElapsed(selected.startedAt))
                  : esc(formatDuration(selected.durationMs))
              }</span>
              ${formatTokens(selected.usage) ? `<span>${esc(formatTokens(selected.usage))}</span>` : ""}
              ${selected.worktreeBranch ? `<span>${esc(selected.worktreeBranch)}</span>` : ""}
            </div>
          </div>
          <div class="detail-actions">
            ${
              showAttach
                ? `<button type="button" class="btn" data-attach-run="${esc(selected.id)}">Attach to chat</button>`
                : ""
            }
            ${
              activeTab === "log"
                ? `<button type="button" class="btn" data-load-log="${esc(selected.id)}"${
                    state.loadingLog ? " disabled" : ""
                  }>${state.loadingLog ? "Loading…" : "Full log"}</button>`
                : ""
            }
          </div>
        </div>
        ${judgeLine}
        ${filesHtml}
        <div class="detail-tabs">
          <button type="button" class="tab${activeTab === "result" ? " active" : ""}" data-tab="result">Result</button>
          <button type="button" class="tab${activeTab === "log" ? " active" : ""}" data-tab="log">Live log</button>
        </div>
        <pre class="output-pre">${esc(activeTab === "log" ? logContent : resultContent)}</pre>
      </section>`;
    }

    mainBodyHtml = `<nav class="filters" aria-label="Filter subagent runs">
      ${renderGlobalChatFilter()}
      ${(["all", "running", "ok", "failed"] as const)
        .map(
          (f) =>
            `<button type="button" class="filter-btn${state.filter === f ? " active" : ""}" data-filter="${f}">${
              f === "all" ? "All" : f === "running" ? "Running" : f === "ok" ? "Done" : "Failed"
            }</button>`,
        )
        .join("")}
    </nav>
    <div class="workspace">
      <aside class="run-list">${listHtml}</aside>
      ${detailHtml}
    </div>`;
  }

  root.innerHTML = `<div class="shell">
    <header class="topbar">
      <div class="topbar-left">
        <h1 class="title">Agent Mesh</h1>
        <span class="count-pill">${esc(countText)}</span>
      </div>
      <div class="topbar-right">
        ${
          state.presets.length > 0
            ? `<select id="preset-select" class="select" aria-label="Active preset"${
                state.switchingPreset ? " disabled" : ""
              }>${presetOptionsHtml}</select>`
            : ""
        }
        <button type="button" id="refresh-btn" class="btn"${canPoll ? "" : " disabled"}>Refresh</button>
      </div>
    </header>
    ${state.statusMessage ? `<div class="notice">${esc(state.statusMessage)}</div>` : ""}
    ${pendingBanner}
    ${mainBodyHtml}
  </div>`;

  // Wire listeners cleanly after render.
  root.querySelectorAll<HTMLButtonElement>("[data-run-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.runId || null;
      if (!id) return;
      state.selectedRunId = id;
      const run = state.runs.find((r) => r.id === id);
      state.detailTab = run?.status === "running" ? "log" : "result";
      render();
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const f = btn.dataset.filter as typeof state.filter | undefined;
      if (f) {
        state.filter = f;
        render();
      }
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab as "result" | "log" | undefined;
      if (tab) {
        state.detailTab = tab;
        render();
      }
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-load-log]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.loadLog;
      if (id) void loadFullLog(id);
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-attach-run]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.attachRun;
      const run = state.runs.find((r) => r.id === id);
      if (run) void attachRunToChat(run);
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-open-file]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const file = btn.dataset.openFile;
      if (file) void openFileInSidePane(file);
    });
  });

  const refreshBtn = document.getElementById("refresh-btn");
  refreshBtn?.addEventListener("click", () => {
    void fetchSnapshot(true);
  });

  const presetSelect = document.getElementById("preset-select") as HTMLSelectElement | null;
  presetSelect?.addEventListener("change", () => {
    if (presetSelect.value) void switchPreset(presetSelect.value);
  });

  const chatFilterSelect = document.getElementById("chat-filter") as HTMLSelectElement | null;
  chatFilterSelect?.addEventListener("change", () => {
    if (selectGlobalChatFilter(state, chatFilterSelect.value)) {
      snapshotSeq++;
      render();
      void fetchSnapshot(true);
    }
  });

  const bindChatBtn = document.getElementById("bind-chat-btn");
  bindChatBtn?.addEventListener("click", () => {
    void bindToCurrentChat();
  });
}

// Register handlers BEFORE connect() so no host notification is missed.
app.ontoolinput = ({ arguments: args }) => {
  const prevGen = state.scopeGeneration;
  const { changed, shouldFetch } = applyToolInput(state, args);
  if (state.scopeGeneration !== prevGen) {
    snapshotSeq++;
  }
  if (changed) {
    if (state.chatId && state.statusMessage?.startsWith("Requested chat binding")) {
      state.statusMessage = null;
    }
    scheduleNextPoll();
    render();
  }
  if (shouldFetch) {
    void fetchSnapshot(true);
  }
};

app.ontoolresult = (result) => {
  const prevGen = state.scopeGeneration;
  const data = extractStructured(result);
  const { appliedSnapshot, shouldFetch } = applyToolResult(state, data);
  if (appliedSnapshot || state.scopeGeneration !== prevGen) {
    snapshotSeq++;
  }
  if (state.chatId && state.statusMessage?.startsWith("Requested chat binding")) {
    state.statusMessage = null;
  }
  scheduleNextPoll();
  render();
  if (shouldFetch) {
    void fetchSnapshot(true);
  }
};

app.ontoolcancelled = () => {
  state.pendingToolInput = null;
  render();
  void fetchSnapshot();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  state.canUpdateContext = Boolean(caps?.updateModelContext);
  state.canSendMessage = Boolean(caps?.message);
  if (!state.scopeLocked) {
    const nextScope = detectInitialScope(caps);
    if (nextScope !== state.scope) {
      state.scope = nextScope;
      state.scopeGeneration += 1;
    }
  }

  // Live 1s elapsed timer while any run is active (in-place update preserves select focus).
  state.tickTimer = window.setInterval(() => {
    if (state.runs.some((r) => r.status === "running")) {
      updateElapsedTimers();
    }
  }, 1000);

  render();
  await fetchSnapshot();
}

init().catch(() => {
  render();
});
