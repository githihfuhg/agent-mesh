import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";

interface JudgeSummary {
  rawScore?: number;
  effectiveScore?: number;
  reason?: string;
  policyNote?: string;
  category?: string;
  matchedRoute?: string;
}

interface RunUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
  costUsd?: number;
}

interface LiveRunRecord {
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

interface PresetOption {
  id: string;
  name: string;
  active: boolean;
}

interface SnapshotPayload {
  runs: LiveRunRecord[];
  activePreset: string | null;
  presets: PresetOption[];
  focusedRunId?: string;
}

const state: {
  runs: LiveRunRecord[];
  activePreset: string | null;
  presets: PresetOption[];
  selectedRunId: string | null;
  filter: "all" | "running" | "ok" | "failed";
  detailTab: "result" | "log";
  fullLogs: Record<string, string>;
  loadingLog: boolean;
  switchingPreset: boolean;
  pendingToolInput: { task?: string; query?: string; role?: string; cwd?: string } | null;
  canUpdateContext: boolean;
  statusMessage: string | null;
  pollTimer: number | null;
  tickTimer: number | null;
  inFlightSnapshot: boolean;
} = {
  runs: [],
  activePreset: null,
  presets: [],
  selectedRunId: null,
  filter: "all",
  detailTab: "log",
  fullLogs: {},
  loadingLog: false,
  switchingPreset: false,
  pendingToolInput: null,
  canUpdateContext: false,
  statusMessage: null,
  pollTimer: null,
  tickTimer: null,
  inFlightSnapshot: false,
};

const app = new App({ name: "Agent Mesh", version: "0.2.0" }, {});

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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
      if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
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

function applySnapshot(snap: Partial<SnapshotPayload>) {
  if (Array.isArray(snap.runs)) {
    state.runs = snap.runs;
  }
  if (snap.activePreset !== undefined) {
    state.activePreset = snap.activePreset;
  }
  if (Array.isArray(snap.presets)) {
    state.presets = snap.presets;
  }
  if (typeof snap.focusedRunId === "string" && snap.focusedRunId) {
    state.selectedRunId = snap.focusedRunId;
  }

  // Ensure a valid selection.
  if (state.selectedRunId && !state.runs.some((r) => r.id === state.selectedRunId)) {
    state.selectedRunId = null;
  }
  if (!state.selectedRunId && state.runs.length > 0) {
    const running = state.runs.find((r) => r.status === "running");
    state.selectedRunId = (running ?? state.runs[0]!).id;
    state.detailTab = running ? "log" : "result";
  }

  scheduleNextPoll();
  render();
}

async function fetchSnapshot() {
  if (state.inFlightSnapshot) return;
  state.inFlightSnapshot = true;
  try {
    const res = await app.callServerTool({
      name: "mesh_app_snapshot",
      arguments: {},
    });
    const data = extractStructured(res);
    if (data) {
      applySnapshot(data as Partial<SnapshotPayload>);
    }
  } catch {
    // Polling failures are non-fatal; retry on next tick.
  } finally {
    state.inFlightSnapshot = false;
  }
}

function scheduleNextPoll() {
  if (state.pollTimer !== null) {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  const hasRunning =
    Boolean(state.pendingToolInput) || state.runs.some((r) => r.status === "running");
  const delay = hasRunning ? 1200 : 5000;
  state.pollTimer = window.setTimeout(() => {
    void fetchSnapshot();
  }, delay);
}

async function loadFullLog(runId: string) {
  state.loadingLog = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "mesh_app_run_log",
      arguments: { runId },
    });
    const data = extractStructured(res);
    if (data && typeof data.log === "string") {
      state.fullLogs[runId] = data.log;
    }
  } catch {
    state.statusMessage = "Failed to load log file.";
  } finally {
    state.loadingLog = false;
    render();
  }
}

async function switchPreset(presetId: string) {
  if (!presetId || presetId === state.activePreset) return;
  state.switchingPreset = true;
  state.statusMessage = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "mesh_app_apply_preset",
      arguments: { preset: presetId },
    });
    const data = extractStructured(res);
    if (data) {
      applySnapshot(data as Partial<SnapshotPayload>);
      state.statusMessage = `Preset switched to ${presetId}`;
    }
  } catch {
    state.statusMessage = `Failed to switch preset to ${presetId}`;
  } finally {
    state.switchingPreset = false;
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
  if (!state.canUpdateContext) return;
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

function render() {
  const root = document.getElementById("root");
  if (!root) return;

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

  const pendingBanner =
    state.pendingToolInput && runningCount === 0
      ? `<div class="pending-banner">
          <span class="spinner" aria-hidden="true"></span>
          <span>Starting ${esc(state.pendingToolInput.role || "subagent")}: ${esc(
            (state.pendingToolInput.task || state.pendingToolInput.query || "").slice(0, 120),
          )}</span>
        </div>`
      : "";

  const listHtml =
    filtered.length === 0
      ? `<div class="empty">${
          state.runs.length === 0
            ? "No subagent runs yet. Runs started via mesh_research or mesh_delegate appear here live."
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
                ? `<span class="badge">S${run.judge.effectiveScore}</span>`
                : "";
            return `<button type="button" class="run-row${isSelected ? " selected" : ""}" data-run-id="${esc(run.id)}">
              <div class="run-row-top">
                <span class="status status-${run.status}">${
                  run.status === "running" ? '<span class="spinner-sm"></span>' : ""
                }${statusLabel(run.status)}</span>
                <span class="role-name">${esc(run.role)}</span>
                ${scoreBadge}
                <span class="model-chip">${esc(shortModel(run))}</span>
                <span class="spacer"></span>
                <span class="mono-meta">${esc(timeText)}</span>
              </div>
              <div class="run-row-task">${esc(run.task)}</div>
              ${
                tokText || run.worktreeBranch
                  ? `<div class="run-row-meta">
                      ${tokText ? `<span>${esc(tokText)}</span>` : ""}
                      ${run.worktreeBranch ? `<span>branch ${esc(run.worktreeBranch)}</span>` : ""}
                      ${run.fallbackUsed ? `<span>fallback #${run.attempt}</span>` : ""}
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
            <span>Judge: score ${selected.judge.rawScore ?? "—"} → ${selected.judge.effectiveScore ?? "—"}</span>
            ${selected.judge.policyNote ? `<span>${esc(selected.judge.policyNote)}</span>` : ""}
            ${selected.judge.reason ? `<span class="muted">${esc(selected.judge.reason)}</span>` : ""}
          </div>`
        : "";

    detailHtml = `<section class="detail-pane">
      <div class="detail-head">
        <div class="detail-title-wrap">
          <div class="detail-title">${esc(selected.task)}</div>
          <div class="detail-sub">
            <span class="status status-${selected.status}">${statusLabel(selected.status)}</span>
            <span>${esc(selected.runner)} / ${esc(shortModel(selected))}</span>
            <span>${
              selected.status === "running"
                ? formatElapsed(selected.startedAt)
                : formatDuration(selected.durationMs)
            }</span>
            ${formatTokens(selected.usage) ? `<span>${esc(formatTokens(selected.usage))}</span>` : ""}
            ${selected.worktreeBranch ? `<span>${esc(selected.worktreeBranch)}</span>` : ""}
          </div>
        </div>
        <div class="detail-actions">
          ${
            state.canUpdateContext && selected.status !== "running"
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

  root.innerHTML = `<div class="shell">
    <header class="topbar">
      <div class="topbar-left">
        <h1 class="title">Agent Mesh</h1>
        <span class="count-pill">${
          runningCount > 0 ? `${runningCount} running` : `${state.runs.length} runs`
        }</span>
      </div>
      <div class="topbar-right">
        ${
          state.presets.length > 0
            ? `<select id="preset-select" class="select" aria-label="Active preset"${
                state.switchingPreset ? " disabled" : ""
              }>${presetOptionsHtml}</select>`
            : ""
        }
        <button type="button" id="refresh-btn" class="btn">Refresh</button>
      </div>
    </header>
    ${state.statusMessage ? `<div class="notice">${esc(state.statusMessage)}</div>` : ""}
    ${pendingBanner}
    <nav class="filters" aria-label="Filter subagent runs">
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
    </div>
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
    void fetchSnapshot();
  });

  const presetSelect = document.getElementById("preset-select") as HTMLSelectElement | null;
  presetSelect?.addEventListener("change", () => {
    if (presetSelect.value) void switchPreset(presetSelect.value);
  });
}

// Register handlers BEFORE connect() so no host notification is missed.
app.ontoolinput = ({ arguments: args }) => {
  if (args && typeof args === "object") {
    const rec = args as Record<string, unknown>;
    if (typeof rec.task === "string" || typeof rec.query === "string") {
      state.pendingToolInput = {
        task: typeof rec.task === "string" ? rec.task : undefined,
        query: typeof rec.query === "string" ? rec.query : undefined,
        role: typeof rec.role === "string" ? rec.role : undefined,
        cwd: typeof rec.cwd === "string" ? rec.cwd : undefined,
      };
      state.detailTab = "log";
      render();
      void fetchSnapshot();
    }
  }
};

app.ontoolresult = (result) => {
  state.pendingToolInput = null;
  const data = extractStructured(result);
  if (data) {
    if (Array.isArray(data.runs)) {
      applySnapshot(data as Partial<SnapshotPayload>);
      return;
    }
    if (typeof data.runId === "string" && data.runId) {
      state.selectedRunId = data.runId;
      state.detailTab = "result";
    }
  }
  void fetchSnapshot();
};

app.ontoolcancelled = () => {
  state.pendingToolInput = null;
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

  // Live 1s elapsed timer while any run is active.
  state.tickTimer = window.setInterval(() => {
    if (state.runs.some((r) => r.status === "running")) {
      render();
    }
  }, 1000);

  await fetchSnapshot();
}

init().catch(() => {
  render();
});
