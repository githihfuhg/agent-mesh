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
  BIND_FAST_POLL_WINDOW_MS,
  BIND_WAIT_HINT_DELAY_MS,
  BIND_WAITING_INITIAL_MESSAGE,
  bindChatManually,
  buildLogArgs,
  buildPresetArgs,
  buildRenameChatArgs,
  buildSnapshotArgs,
  canAttachRunToChat,
  captureUnboundBaseline,
  computePollDelayMs,
  createInitialUiState,
  detectAutoBindChatId,
  detectInitialScope,
  detectSurfaceMode,
  formatBindWaitingHint,
  isBindWaitingStatus,
  needsUnboundChatPoll,
  normalizeChatId,
  selectGlobalChatFilter,
  shouldApplyResponse,
  UNBOUND_POLL_DELAY_MS,
  type ChatSummary,
  type LiveRunRecord,
  type SnapshotPayload,
  type UnboundChatBaselineEntry,
} from "./state.ts";
import {
  createSubagentsView,
  shortModel,
  type SubagentsView,
} from "./subagents-view.ts";

const state = createInitialUiState();
let snapshotSeq = 0;
let activeFetchSeq = 0;
let unboundChatsSeq = 0;
let inFlightGeneration: number | null = null;
let pendingRefetch = false;
let bindWaitTimer: number | null = null;
let unboundPollTimer: number | null = null;
let unboundBaseline: Record<string, UnboundChatBaselineEntry> | null = null;

function clearBindWaitTimer() {
  if (bindWaitTimer !== null) {
    window.clearTimeout(bindWaitTimer);
    bindWaitTimer = null;
  }
}

function clearUnboundPollTimer() {
  if (unboundPollTimer !== null) {
    window.clearTimeout(unboundPollTimer);
    unboundPollTimer = null;
  }
}

function scheduleUnboundPoll() {
  clearUnboundPollTimer();
  if (!needsUnboundChatPoll(state)) {
    unboundBaseline = null;
    return;
  }
  unboundPollTimer = window.setTimeout(() => {
    unboundPollTimer = null;
    void fetchUnboundChats();
  }, UNBOUND_POLL_DELAY_MS);
}

async function fetchUnboundChats() {
  if (!needsUnboundChatPoll(state)) {
    clearUnboundPollTimer();
    unboundBaseline = null;
    return;
  }
  const gen = state.scopeGeneration;
  const seq = ++unboundChatsSeq;
  try {
    const res = await app.callServerTool({
      name: "mesh_app_list_chats",
      arguments: {},
    });
    if (seq !== unboundChatsSeq || !shouldApplyResponse(state, gen) || !needsUnboundChatPoll(state)) {
      return;
    }
    const data = extractStructured(res);
    if (Array.isArray(data?.chats)) {
      const chats = data.chats as ChatSummary[];
      state.chats = chats;
      // Other Codex threads can be active while this tab is waiting for its own ID.
      const legacyPane = /antigravity|\bagy\b/i.test(app.getHostVersion()?.name ?? "");
      const autoChatId = normalizeChatId(data.currentChatId)
        ?? (legacyPane ? detectAutoBindChatId(unboundBaseline, chats) : null);
      if (autoChatId && bindChatManually(state, autoChatId)) {
        unboundBaseline = null;
        clearUnboundPollTimer();
        clearBindWaitTimer();
        snapshotSeq++;
        scheduleNextPoll();
        render();
        void fetchSnapshot(true);
        return;
      }
      unboundBaseline = captureUnboundBaseline(chats);
      if (state.statusMessage?.startsWith("Waiting for mesh_monitor")) {
        state.statusMessage = formatBindWaitingHint(state.chats.length > 0);
      }
      render();
    }
  } catch {
    // Non-fatal: manual chat picker stays hidden if unavailable.
  } finally {
    if (seq === unboundChatsSeq && shouldApplyResponse(state, gen) && needsUnboundChatPoll(state)) {
      scheduleUnboundPoll();
    }
  }
}

// Disable automatic ResizeObserver-driven size notifications by default:
// in aux_pane and global views the host fills the container and ignores reported sizes,
// while ResizeObserver mutating documentElement.style.height = "max-content" causes reflow jitter.
// Inline views (which advertise containerDimensions.maxHeight) opt in after connect().
const app = new App({ name: "Agent Mesh", version: "0.3.0" }, {}, { autoResize: false });

let view: SubagentsView | null = null;
let sizeNotificationsEnabled = false;

function syncSurfaceMode(ctx?: { containerDimensions?: { maxHeight?: number } } | null) {
  const mode = detectSurfaceMode(ctx);
  document.documentElement.dataset.surface = mode;
  if (mode === "inline" && !sizeNotificationsEnabled) {
    sizeNotificationsEnabled = true;
    app.setupSizeChangedNotifications();
  }
}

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

function scheduleNextPoll() {
  if (state.pollTimer !== null) {
    window.clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
  const delay = computePollDelayMs(state);
  if (delay === null) {
    return;
  }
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

async function renameChat(chatId: string, title: string) {
  if (!chatId || state.renamingChat) return;
  const gen = state.scopeGeneration;
  state.renamingChat = true;
  state.statusMessage = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "mesh_app_rename_chat",
      arguments: buildRenameChatArgs(chatId, title, state),
    });
    if (!shouldApplyResponse(state, gen)) return;
    const isErr = Boolean(res && typeof res === "object" && (res as { isError?: boolean }).isError);
    const data = extractStructured(res);
    if (isErr) {
      state.statusMessage = "Failed to rename chat.";
    } else if (data && applySnapshotIfCurrent(state, data as Partial<SnapshotPayload>, gen)) {
      snapshotSeq++;
      scheduleNextPoll();
      state.statusMessage = title.trim()
        ? `Renamed chat to "${title.trim()}"`
        : "Reset chat name to automatic";
    }
  } catch {
    if (!shouldApplyResponse(state, gen)) return;
    state.statusMessage = "Failed to rename chat.";
  } finally {
    state.renamingChat = false;
    render();
  }
}

async function bindToCurrentChat() {
  if (!state.canSendMessage || state.bindingChat) return;
  clearBindWaitTimer();
  state.bindingChat = true;
  state.statusMessage = null;
  render();
  void fetchUnboundChats();
  try {
    const res = await app.sendMessage({
      role: "user",
      content: [{ type: "text", text: BIND_CHAT_MESSAGE }],
    });
    if (res?.isError) {
      if (needsUnboundChatPoll(state)) {
        state.statusMessage =
          "Could not bind pane automatically. Ask the chat to call mesh_monitor.";
      }
    } else if (needsUnboundChatPoll(state)) {
      state.statusMessage = BIND_WAITING_INITIAL_MESSAGE;
      bindWaitTimer = window.setTimeout(() => {
        bindWaitTimer = null;
        if (!needsUnboundChatPoll(state)) return;
        if (isBindWaitingStatus(state.statusMessage)) {
          state.statusMessage = formatBindWaitingHint(state.chats.length > 0);
          render();
        }
        void fetchUnboundChats();
      }, BIND_WAIT_HINT_DELAY_MS);
    }
  } catch {
    if (needsUnboundChatPoll(state)) {
      state.statusMessage =
        "Could not bind pane automatically. Ask the chat to call mesh_monitor.";
    }
  } finally {
    state.bindingChat = false;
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
    onSelectChatFilter: (chatFilter) => {
      if (selectGlobalChatFilter(state, chatFilter)) {
        snapshotSeq++;
        render();
        void fetchSnapshot(true);
      }
    },
    onRenameChat: (chatId, title) => {
      void renameChat(chatId, title);
    },
    onBindChat: () => {
      void bindToCurrentChat();
    },
    onBindSpecificChat: (chatId) => {
      if (bindChatManually(state, chatId)) {
        unboundBaseline = null;
        clearUnboundPollTimer();
        clearBindWaitTimer();
        snapshotSeq++;
        scheduleNextPoll();
        render();
        void fetchSnapshot(true);
      }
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
      if (needsUnboundChatPoll(state)) {
        void fetchUnboundChats();
        return;
      }
      void fetchSnapshot(true);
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
  const prevGen = state.scopeGeneration;
  const { changed, shouldFetch } = applyToolInput(state, args);
  if (state.scopeGeneration !== prevGen) {
    snapshotSeq++;
  }
  if (changed) {
    if (state.scope === "chat" && state.chatId) {
      unboundBaseline = null;
      clearUnboundPollTimer();
      clearBindWaitTimer();
      state.fastPollUntil = Date.now() + BIND_FAST_POLL_WINDOW_MS;
    }
    if (state.chatId && isBindWaitingStatus(state.statusMessage)) {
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
  if (state.scope === "chat" && state.chatId && !state.needsChatId) {
    unboundBaseline = null;
    clearUnboundPollTimer();
    clearBindWaitTimer();
    state.fastPollUntil = Date.now() + BIND_FAST_POLL_WINDOW_MS;
  }
  if (state.chatId && isBindWaitingStatus(state.statusMessage)) {
    state.statusMessage = null;
  }
  scheduleNextPoll();
  render();
  if (shouldFetch) {
    void fetchSnapshot(true);
  } else if (needsUnboundChatPoll(state)) {
    void fetchUnboundChats();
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
  if (ctx.containerDimensions) {
    syncSurfaceMode(ctx as { containerDimensions?: { maxHeight?: number } });
  }
};

async function init() {
  mountView();
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  syncSurfaceMode(ctx as { containerDimensions?: { maxHeight?: number } } | undefined);

  const caps = app.getHostCapabilities();
  state.canUpdateContext = Boolean(caps?.updateModelContext);
  state.canSendMessage = Boolean(caps?.message);
  if (!state.scopeLocked) {
    // Thread and global entrypoints can advertise identical capabilities.
    const declaredScope = document.body.dataset.monitorScope;
    const nextScope = declaredScope === "global" || declaredScope === "chat"
      ? declaredScope : detectInitialScope(caps);
    if (nextScope !== state.scope) {
      state.scope = nextScope;
      state.scopeGeneration += 1;
    }
  }

  // Live 1s elapsed timer updates only timer text nodes in-place (zero DOM rebuilds).
  state.tickTimer = window.setInterval(() => {
    if (state.runs.some((r) => r.status === "running")) {
      view?.updateElapsed(state.runs);
    }
  }, 1000);

  render();
  await fetchSnapshot();
  if (needsUnboundChatPoll(state)) {
    void fetchUnboundChats();
  }
}

init().catch(() => {
  mountView();
  render();
});
