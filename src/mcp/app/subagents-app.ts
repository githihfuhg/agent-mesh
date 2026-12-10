import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps/app-with-deps";
import {
  createSubagentsView,
  shortModel,
  type LiveRunRecord,
  type PresetOption,
  type SubagentsView,
  type SubagentsViewState,
} from "./subagents-view.ts";

interface SnapshotPayload {
  runs: LiveRunRecord[];
  activePreset: string | null;
  presets: PresetOption[];
  focusedRunId?: string;
}

const state: SubagentsViewState & {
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
  detailOpen: true,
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

// Disable automatic ResizeObserver-driven size notifications by default:
// in aux_pane and global views the host fills the container and ignores reported sizes,
// while ResizeObserver mutating documentElement.style.height = "max-content" causes reflow jitter.
// Inline views (which advertise containerDimensions.maxHeight) opt in after connect().
const app = new App({ name: "Agent Mesh", version: "0.2.0" }, {}, { autoResize: false });

let view: SubagentsView | null = null;

function render() {
  view?.sync(state);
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
    await (
      app as unknown as {
        request: (req: unknown, schema?: unknown) => Promise<unknown>;
      }
    ).request({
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

function mountView() {
  const root = document.getElementById("root");
  if (!root || view) return;

  view = createSubagentsView(root, {
    onSelectRun: (id) => {
      if (state.detailOpen && state.selectedRunId === id) {
        state.detailOpen = false;
        render();
        return;
      }
      state.selectedRunId = id;
      state.detailOpen = true;
      const run = state.runs.find((r) => r.id === id);
      state.detailTab = run?.status === "running" ? "log" : "result";
      render();
    },
    onSelectFilter: (filter) => {
      state.filter = filter;
      render();
    },
    onSelectTab: (tab) => {
      state.detailTab = tab;
      render();
    },
    onLoadFullLog: (id) => {
      void loadFullLog(id);
    },
    onAttachRun: (id) => {
      const run = state.runs.find((r) => r.id === id);
      if (run) void attachRunToChat(run);
    },
    onCloseDetail: () => {
      state.detailOpen = false;
      render();
    },
    onOpenFile: (file) => {
      void openFileInSidePane(file);
    },
    onRefresh: () => {
      void fetchSnapshot();
    },
    onSwitchPreset: (presetId) => {
      void switchPreset(presetId);
    },
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.detailOpen) {
      const activeTag = document.activeElement?.tagName;
      if (activeTag !== "SELECT" && activeTag !== "INPUT" && activeTag !== "TEXTAREA") {
        state.detailOpen = false;
        render();
      }
    }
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
      state.detailOpen = true;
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
  mountView();
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  const dims = ctx?.containerDimensions;
  if (dims && "maxHeight" in dims && dims.maxHeight !== undefined) {
    app.setupSizeChangedNotifications();
  }

  const caps = app.getHostCapabilities();
  state.canUpdateContext = Boolean(caps?.updateModelContext);

  // Live 1s elapsed timer updates only timer text nodes in-place (zero DOM rebuilds).
  state.tickTimer = window.setInterval(() => {
    if (state.runs.some((r) => r.status === "running")) {
      view?.updateElapsed(state.runs);
    }
  }, 1000);

  await fetchSnapshot();
}

init().catch(() => {
  mountView();
  render();
});
