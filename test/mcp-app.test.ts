import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentMeshServer,
  extractChatIdFromExtra,
  loadSubagentsAppHtml,
  MCP_APP_MIME_TYPE,
  SUBAGENTS_APP_URI,
  GLOBAL_APP_URI,
} from "../src/mcp/server.ts";
import { appendLiveRunChunk, createLiveRun, type LiveRunsStoreOptions } from "../src/runs.ts";
import { exampleProfilesPath } from "../src/paths.ts";
import type { ChatSummary, LiveRunRecord } from "../src/types.ts";
import {
  applySnapshotIfCurrent,
  applyToolInput,
  applyToolResult,
  BIND_CHAT_MESSAGE,
  BIND_FAST_POLL_WINDOW_MS,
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
  FAST_POLL_DELAY_MS,
  formatBindWaitingHint,
  formatChatBadge,
  formatChatOptionLabel,
  formatChatTooltip,
  IDLE_POLL_DELAY_MS,
  isBindWaitingStatus,
  isUnboundChatView,
  needsUnboundChatPoll,
  RUNNING_POLL_DELAY_MS,
  selectGlobalChatFilter,
  shouldApplyResponse,
  statusClass,
  UNASSIGNED_CHAT_FILTER,
  type ChatSummary as UiChatSummary,
  type LiveRunRecord as UiLiveRunRecord,
} from "../src/mcp/app/state.ts";

interface ToolResult {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

type RegisteredToolEntry = {
  _meta?: Record<string, unknown>;
  handler: (args: Record<string, unknown>, extra?: unknown) => Promise<ToolResult>;
};

type InspectableMcpServer = {
  _registeredResources: Record<string, { metadata?: { mimeType?: string; _meta?: unknown } }>;
  _registeredTools: Record<string, RegisteredToolEntry>;
};

function callTool(
  server: InspectableMcpServer,
  name: string,
  args: Record<string, unknown> = {},
  extra?: unknown,
): Promise<ToolResult> {
  const tool = server._registeredTools[name];
  if (!tool) {
    throw new Error(`Tool "${name}" is not registered`);
  }
  return tool.handler(args, extra);
}

describe("MCP App native harness integration", () => {
  it("loads the single-file bundled MCP App HTML document with chat-binding and global filter UI", () => {
    const html = loadSubagentsAppHtml();
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<script type=\"module\">");
    expect(html).toContain("Bind to this chat");
    expect(html).toContain("All chats");
    expect(html).toContain("chat-filter");
    expect(html).toContain(UNASSIGNED_CHAT_FILTER);
    expect(html).toContain(BIND_CHAT_MESSAGE);
    expect(html).toContain("data-elapsed-start");
    expect(html).toContain("[hidden] { display: none !important; }");
    expect(html).toContain(".workspace.detail-hidden");
    expect(html).toContain(".run-speed");
    expect(html).toContain(".detail-speed");
    expect(html).toContain("clamp(260px, 28vw, 420px)");
    expect(html).toContain('html[data-surface="inline"]');
    expect(html).toContain("repeat(auto-fill, minmax(300px, 1fr))");
    expect(html.length).toBeGreaterThan(10_000);
    expect(html.length).toBeLessThan(10 * 1024 * 1024);
  });

  it("detects fill vs inline surface mode from host containerDimensions", () => {
    expect(detectSurfaceMode(undefined)).toBe("fill");
    expect(detectSurfaceMode(null)).toBe("fill");
    expect(detectSurfaceMode({})).toBe("fill");
    expect(detectSurfaceMode({ containerDimensions: {} })).toBe("fill");
    expect(detectSurfaceMode({ containerDimensions: { maxHeight: undefined } })).toBe("fill");
    expect(detectSurfaceMode({ containerDimensions: { maxHeight: 800 } })).toBe("inline");
  });

  it("registers the UI resource, aux_pane monitor, hidden global monitor, and app-only tools without inline chat UI on subagent calls", () => {
    const server = createAgentMeshServer() as unknown as InspectableMcpServer;

    const resource = server._registeredResources[SUBAGENTS_APP_URI];
    expect(resource).toBeDefined();
    expect(resource?.metadata?.mimeType).toBe(MCP_APP_MIME_TYPE);

    const monitorMeta = server._registeredTools.mesh_monitor?._meta as {
      ui?: { resourceUri?: string; visibility?: string[] };
      "com.google.antigravity/ui"?: { entrypoints?: Array<{ type: string; title?: string }> };
    };
    expect(monitorMeta?.ui?.resourceUri).toBe(SUBAGENTS_APP_URI);
    expect(monitorMeta?.["com.google.antigravity/ui"]?.entrypoints).toEqual([
      { type: "aux_pane", title: "Agent Mesh" },
    ]);

    const globalMonitorMeta = server._registeredTools.mesh_global_monitor?._meta as {
      ui?: { resourceUri?: string; visibility?: string[] };
      "com.google.antigravity/ui"?: { entrypoints?: Array<{ type: string; title?: string }> };
    };
    expect(globalMonitorMeta?.ui?.resourceUri).toBe(GLOBAL_APP_URI);
    expect(server._registeredResources[GLOBAL_APP_URI]?.metadata?.mimeType).toBe(MCP_APP_MIME_TYPE);
    expect(monitorMeta).toMatchObject({ "openai/ui": { entrypoints: [{ type: "thread" }] } });
    expect(globalMonitorMeta).toMatchObject({ "openai/ui": { entrypoints: [{ type: "global" }] } });
    expect(extractChatIdFromExtra({ _meta: { "openai/threadId": "thread-1" } })).toBe("thread-1");
    expect(globalMonitorMeta?.ui?.visibility).toEqual(["app"]);
    expect(globalMonitorMeta?.["com.google.antigravity/ui"]?.entrypoints).toEqual([
      { type: "global", title: "Agent Mesh" },
    ]);

    const delegateMeta = server._registeredTools.mesh_delegate?._meta as {
      ui?: { resourceUri?: string };
    };
    const researchMeta = server._registeredTools.mesh_research?._meta as {
      ui?: { resourceUri?: string };
    };
    expect(delegateMeta?.ui?.resourceUri).toBeUndefined();
    expect(researchMeta?.ui?.resourceUri).toBeUndefined();

    for (const appTool of [
      "mesh_app_snapshot",
      "mesh_app_run_log",
      "mesh_app_apply_preset",
      "mesh_app_rename_chat",
    ]) {
      const meta = server._registeredTools[appTool]?._meta as { ui?: { visibility?: string[] } };
      expect(meta?.ui?.visibility).toEqual(["app"]);
    }
  });
});

describe("MCP server per-chat isolation and global dashboard", () => {
  let tempDir: string;
  let runsStore: LiveRunsStoreOptions;
  let server: InspectableMcpServer;
  let chatARun: LiveRunRecord;
  let chatBRun: LiveRunRecord;
  let unassignedRun: LiveRunRecord;
  let prevAgentMeshHome: string | undefined;
  let prevAgentMeshSubagent: string | undefined;

  beforeEach(() => {
    prevAgentMeshSubagent = process.env.AGENT_MESH_SUBAGENT;
    delete process.env.AGENT_MESH_SUBAGENT;
    tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-mcp-test-"));
    prevAgentMeshHome = process.env.AGENT_MESH_HOME;
    runsStore = {
      runsPath: join(tempDir, "state", "active-runs.json"),
      chatsDir: join(tempDir, "state", "chats"),
      logsDir: join(tempDir, "logs", "runs"),
    };

    chatARun = createLiveRun(
      {
        id: "run_chat_a_1",
        op: "delegate",
        role: "coder_routine",
        runner: "codex",
        model: "gpt-5.4",
        task: "Implement feature A",
        cwd: "/tmp/repo-a",
        chatId: "chat-a",
      },
      runsStore,
    );
    appendLiveRunChunk(chatARun.id, "codex", "Chat A secret log output\n", "stdout", runsStore);

    chatBRun = createLiveRun(
      {
        id: "run_chat_b_1",
        op: "research",
        role: "research",
        runner: "opencode",
        model: "opencode/big-pickle",
        task: "Investigate bug B",
        cwd: "/tmp/repo-b",
        chatId: "chat-b",
      },
      runsStore,
    );
    appendLiveRunChunk(chatBRun.id, "opencode", "Chat B secret log output\n", "stdout", runsStore);

    unassignedRun = createLiveRun(
      {
        id: "run_unassigned_1",
        op: "delegate",
        role: "checker",
        runner: "claude",
        task: "CLI run without chatId",
        cwd: "/tmp/repo-cli",
      },
      runsStore,
    );

    server = createAgentMeshServer({
      runsStore,
      profilesPath: join(tempDir, "profiles.json"),
    }) as unknown as InspectableMcpServer;
  });

  afterEach(() => {
    if (prevAgentMeshHome === undefined) {
      delete process.env.AGENT_MESH_HOME;
    } else {
      process.env.AGENT_MESH_HOME = prevAgentMeshHome;
    }
    if (prevAgentMeshSubagent === undefined) {
      delete process.env.AGENT_MESH_SUBAGENT;
    } else {
      process.env.AGENT_MESH_SUBAGENT = prevAgentMeshSubagent;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("fails closed on mesh_monitor when chatId is missing", async () => {
    const res = await callTool(server, "mesh_monitor", {});
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent?.scope).toBe("chat");
    expect(res.structuredContent?.chatId).toBeNull();
    expect(res.structuredContent?.needsChatId).toBe(true);
    expect(res.structuredContent?.runs).toEqual([]);
    expect(res.structuredContent?.focusedRunId).toBeUndefined();
  });

  it("scopes mesh_monitor strictly to the requested chatId and ignores foreign runId", async () => {
    const resA = await callTool(server, "mesh_monitor", { chatId: "chat-a" });
    const runsA = resA.structuredContent?.runs as LiveRunRecord[];
    expect(resA.structuredContent?.scope).toBe("chat");
    expect(resA.structuredContent?.chatId).toBe("chat-a");
    expect(resA.structuredContent?.needsChatId).toBe(false);
    expect(runsA.map((r) => r.id)).toEqual([chatARun.id]);

    const resForeign = await callTool(server, "mesh_monitor", {
      chatId: "chat-a",
      runId: chatBRun.id,
    });
    const runsForeign = resForeign.structuredContent?.runs as LiveRunRecord[];
    expect(runsForeign.map((r) => r.id)).toEqual([chatARun.id]);
    expect(resForeign.structuredContent?.focusedRunId).toBeUndefined();

    const resOwned = await callTool(server, "mesh_monitor", {
      chatId: "chat-a",
      runId: chatARun.id,
    });
    expect(resOwned.structuredContent?.focusedRunId).toBe(chatARun.id);
  });

  it("resolves chatId from extra._meta on mesh_monitor", async () => {
    const resConv = await callTool(
      server,
      "mesh_monitor",
      {},
      { _meta: { conversationId: "chat-a" } },
    );
    expect(resConv.structuredContent?.chatId).toBe("chat-a");
    expect((resConv.structuredContent?.runs as LiveRunRecord[]).map((r) => r.id)).toEqual([
      chatARun.id,
    ]);

    const resAg = await callTool(
      server,
      "mesh_monitor",
      {},
      { _meta: { "com.google.antigravity/conversationId": "chat-b" } },
    );
    expect(resAg.structuredContent?.chatId).toBe("chat-b");
    expect((resAg.structuredContent?.runs as LiveRunRecord[]).map((r) => r.id)).toEqual([
      chatBRun.id,
    ]);

    const resSession = await callTool(
      server,
      "mesh_monitor",
      { chatId: "chat-b" },
      { _meta: { sessionId: "chat-a" } },
    );
    // Host-supplied _meta takes precedence over caller-supplied chatId
    expect(resSession.structuredContent?.chatId).toBe("chat-a");
    expect((resSession.structuredContent?.runs as LiveRunRecord[]).map((r) => r.id)).toEqual([
      chatARun.id,
    ]);
  });

  it("returns all runs and chat summaries from mesh_global_monitor and supports __unassigned__ filter", async () => {
    const resAll = await callTool(server, "mesh_global_monitor", {});
    const allRuns = resAll.structuredContent?.runs as LiveRunRecord[];
    const chats = resAll.structuredContent?.chats as ChatSummary[];
    expect(resAll.structuredContent?.scope).toBe("global");
    expect(resAll.structuredContent?.selectedChatId).toBeNull();
    expect(allRuns.map((r) => r.id).sort()).toEqual(
      [chatARun.id, chatBRun.id, unassignedRun.id].sort(),
    );
    expect(chats).toHaveLength(3);
    expect(chats.map((c) => c.chatId).sort()).toEqual(["chat-a", "chat-b", null].sort());

    const resUnassigned = await callTool(server, "mesh_global_monitor", {
      chatId: "__unassigned__",
    });
    const unassignedRuns = resUnassigned.structuredContent?.runs as LiveRunRecord[];
    const unassignedChats = resUnassigned.structuredContent?.chats as ChatSummary[];
    expect(resUnassigned.structuredContent?.selectedChatId).toBe("__unassigned__");
    expect(unassignedRuns.map((r) => r.id)).toEqual([unassignedRun.id]);
    expect(unassignedChats).toHaveLength(3);
  });

  it("enforces chat-default fail-closed and global filtering on mesh_app_snapshot", async () => {
    const resDefault = await callTool(server, "mesh_app_snapshot", {});
    expect(resDefault.structuredContent?.scope).toBe("chat");
    expect(resDefault.structuredContent?.needsChatId).toBe(true);
    expect(resDefault.structuredContent?.runs).toEqual([]);

    const resGlobalFiltered = await callTool(server, "mesh_app_snapshot", {
      scope: "global",
      chatId: "chat-b",
    });
    const filteredRuns = resGlobalFiltered.structuredContent?.runs as LiveRunRecord[];
    const chats = resGlobalFiltered.structuredContent?.chats as ChatSummary[];
    expect(resGlobalFiltered.structuredContent?.scope).toBe("global");
    expect(resGlobalFiltered.structuredContent?.selectedChatId).toBe("chat-b");
    expect(filteredRuns.map((r) => r.id)).toEqual([chatBRun.id]);
    expect(chats).toHaveLength(3);
  });

  it("enforces scoped log access on mesh_app_run_log", async () => {
    const resCrossChat = await callTool(server, "mesh_app_run_log", {
      runId: chatBRun.id,
      scope: "chat",
      chatId: "chat-a",
    });
    expect(resCrossChat.isError).toBe(true);

    const resMissingChat = await callTool(server, "mesh_app_run_log", {
      runId: chatBRun.id,
    });
    expect(resMissingChat.isError).toBe(true);

    const resOwnChat = await callTool(server, "mesh_app_run_log", {
      runId: chatBRun.id,
      scope: "chat",
      chatId: "chat-b",
    });
    expect(resOwnChat.isError).toBeUndefined();
    expect(resOwnChat.structuredContent?.log).toContain("Chat B secret log output");

    const resGlobal = await callTool(server, "mesh_app_run_log", {
      runId: chatBRun.id,
      scope: "global",
    });
    expect(resGlobal.isError).toBeUndefined();
    expect(resGlobal.structuredContent?.log).toContain("Chat B secret log output");
  });

  it("scopes the returned snapshot on mesh_app_apply_preset without leaking other chats", async () => {
    process.env.AGENT_MESH_HOME = join(tempDir, "mesh-home");

    const resChat = await callTool(server, "mesh_app_apply_preset", {
      preset: "antigravity-20",
      scope: "chat",
      chatId: "chat-a",
    });
    expect(resChat.isError).toBeUndefined();
    expect(existsSync(join(tempDir, "profiles.json"))).toBe(true);
    expect(resChat.structuredContent?.scope).toBe("chat");
    expect(resChat.structuredContent?.chatId).toBe("chat-a");
    expect(resChat.structuredContent?.activePreset).toBe("antigravity-20");
    expect((resChat.structuredContent?.runs as LiveRunRecord[]).map((r) => r.id)).toEqual([
      chatARun.id,
    ]);

    const resUnscoped = await callTool(server, "mesh_app_apply_preset", {
      preset: "antigravity-20",
    });
    expect(resUnscoped.isError).toBeUndefined();
    expect(resUnscoped.structuredContent?.scope).toBe("chat");
    expect(resUnscoped.structuredContent?.needsChatId).toBe(true);
    expect(resUnscoped.structuredContent?.runs).toEqual([]);

    const resGlobal = await callTool(server, "mesh_app_apply_preset", {
      preset: "antigravity-20",
      scope: "global",
      chatId: "chat-b",
    });
    expect(resGlobal.isError).toBeUndefined();
    expect(resGlobal.structuredContent?.scope).toBe("global");
    expect(resGlobal.structuredContent?.selectedChatId).toBe("chat-b");
    expect((resGlobal.structuredContent?.runs as LiveRunRecord[]).map((r) => r.id)).toEqual([
      chatBRun.id,
    ]);
    expect(resGlobal.structuredContent?.chats as ChatSummary[]).toHaveLength(3);
  });

  it("extracts chatId from _meta with priority order and ignores empty/invalid values", () => {
    expect(extractChatIdFromExtra(undefined)).toBeUndefined();
    expect(extractChatIdFromExtra({})).toBeUndefined();
    expect(extractChatIdFromExtra({ _meta: { conversationId: "   " } })).toBeUndefined();
    expect(
      extractChatIdFromExtra({
        _meta: {
          conversationId: "conv-1",
          "com.google.antigravity/conversationId": "ag-2",
          sessionId: "sess-3",
        },
      }),
    ).toBe("conv-1");
    expect(
      extractChatIdFromExtra({
        _meta: {
          "com.google.antigravity/conversationId": "ag-2",
          sessionId: "sess-3",
        },
      }),
    ).toBe("ag-2");
    expect(extractChatIdFromExtra({ _meta: { sessionId: "sess-3" } })).toBe("sess-3");
  });

  it("includes outputTokPerSec in finished structuredContent for research, delegate, and wait", async () => {
    const srv = createAgentMeshServer({
      runsStore,
      profilesPath: exampleProfilesPath(),
      quotaPath: join(tempDir, "quota.json"),
      ledgerFilePath: join(tempDir, "ledger.jsonl"),
      waitWindowMs: 5000,
      runTargetFn: async (req) => ({
        ok: true,
        runner: req.target.runner,
        ...(req.target.model ? { model: req.target.model } : {}),
        output: "Done",
        durationMs: 10_000,
        exitCode: 0,
        rateLimited: false,
        errorKind: "none",
        usage: { outputTokens: 100, generationMs: 5000, totalTokens: 100 },
      }),
    }) as unknown as InspectableMcpServer;

    const research = await callTool(srv, "mesh_research", {
      query: "Measure speed",
      cwd: tempDir,
      runner: "codex",
      model: "gpt-5.4",
      inheritContext: false,
    });
    expect(research.isError).toBeFalsy();
    expect(research.structuredContent?.outputTokPerSec).toBe(20);

    const delegate = await callTool(srv, "mesh_delegate", {
      task: "Measure speed",
      cwd: tempDir,
      role: "coder_routine",
      runner: "codex",
      model: "gpt-5.4",
      inheritContext: false,
    });
    expect(delegate.isError).toBeFalsy();
    expect(delegate.structuredContent?.outputTokPerSec).toBe(20);

    const waited = await callTool(srv, "mesh_wait", {
      runId: research.structuredContent?.runId as string,
    });
    expect(waited.structuredContent?.outputTokPerSec).toBe(20);
  });

  it("exposes optional chatId on mesh_research and mesh_delegate input schemas", () => {
    const inspectServer = server as unknown as {
      _registeredTools: Record<string, { inputSchema?: { shape?: Record<string, unknown> } }>;
    };
    expect(inspectServer._registeredTools.mesh_research?.inputSchema?.shape?.chatId).toBeDefined();
    expect(inspectServer._registeredTools.mesh_delegate?.inputSchema?.shape?.chatId).toBeDefined();
  });
});

describe("MCP App UI scope state helpers", () => {
  const sampleRunA: UiLiveRunRecord = {
    id: "run_a",
    status: "ok",
    op: "delegate",
    role: "coder_routine",
    runner: "codex",
    model: "gpt-5.4",
    task: "Task A",
    cwd: "/tmp/repo-a",
    chatId: "chat-a",
    startedAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:01:00.000Z",
    attempt: 1,
    fallbackUsed: false,
    logTail: "done",
  };

  const sampleRunB: UiLiveRunRecord = {
    id: "run_b",
    status: "running",
    op: "research",
    role: "research",
    runner: "opencode",
    model: "opencode/big-pickle",
    task: "Task B",
    cwd: "/tmp/repo-b",
    chatId: "chat-b",
    startedAt: "2026-12-10T10:02:00.000Z",
    updatedAt: "2026-12-10T10:02:30.000Z",
    attempt: 1,
    fallbackUsed: false,
    logTail: "working",
  };

  const sampleChats: UiChatSummary[] = [
    {
      chatId: "chat-b",
      label: "repo-b · chat-b",
      cwd: "/tmp/repo-b",
      runningCount: 1,
      totalCount: 2,
      lastActivityAt: "2026-12-10T10:02:30.000Z",
    },
    {
      chatId: "chat-a",
      label: "repo-a · chat-a",
      cwd: "/tmp/repo-a",
      runningCount: 0,
      totalCount: 1,
      lastActivityAt: "2026-12-10T10:01:00.000Z",
    },
    {
      chatId: null,
      label: "Unassigned / CLI",
      runningCount: 0,
      totalCount: 3,
      lastActivityAt: "2026-12-10T09:00:00.000Z",
    },
  ];

  it("detects initial scope from host capabilities", () => {
    expect(detectInitialScope({ updateModelContext: false, message: false })).toBe("global");
    expect(detectInitialScope({ updateModelContext: true, message: true })).toBe("chat");
    expect(detectInitialScope({ updateModelContext: {}, message: {} })).toBe("chat");
    expect(detectInitialScope({ updateModelContext: false, message: {} })).toBe("chat");
    expect(detectInitialScope({ updateModelContext: {}, message: false })).toBe("chat");
    expect(detectInitialScope(undefined)).toBe("global");
    expect(detectInitialScope({})).toBe("global");
  });

  it("builds scoped snapshot, log, and preset request arguments", () => {
    const chatBound = {
      ...createInitialUiState(),
      scope: "chat" as const,
      chatId: "chat-a",
    };
    expect(buildSnapshotArgs(chatBound)).toEqual({ scope: "chat", chatId: "chat-a" });
    expect(buildLogArgs("run_a", chatBound)).toEqual({
      runId: "run_a",
      scope: "chat",
      chatId: "chat-a",
    });
    expect(buildPresetArgs("antigravity-20", chatBound)).toEqual({
      preset: "antigravity-20",
      scope: "chat",
      chatId: "chat-a",
    });

    const chatUnbound = {
      ...createInitialUiState(),
      scope: "chat" as const,
      chatId: null,
    };
    expect(buildSnapshotArgs(chatUnbound)).toBeNull();
    expect(buildLogArgs("run_a", chatUnbound)).toBeNull();
    expect(buildPresetArgs("antigravity-20", chatUnbound)).toEqual({
      preset: "antigravity-20",
      scope: "chat",
    });

    const globalAll = {
      ...createInitialUiState(),
      scope: "global" as const,
      selectedChatFilter: null,
    };
    expect(buildSnapshotArgs(globalAll)).toEqual({ scope: "global" });
    expect(buildLogArgs("run_b", globalAll)).toEqual({ runId: "run_b", scope: "global" });
    expect(buildPresetArgs("antigravity-100", globalAll)).toEqual({
      preset: "antigravity-100",
      scope: "global",
    });

    const globalFiltered = {
      ...createInitialUiState(),
      scope: "global" as const,
      selectedChatFilter: "chat-b",
    };
    expect(buildSnapshotArgs(globalFiltered)).toEqual({ scope: "global", chatId: "chat-b" });
    expect(buildPresetArgs("antigravity-100", globalFiltered)).toEqual({
      preset: "antigravity-100",
      scope: "global",
      chatId: "chat-b",
    });

    const globalUnassigned = {
      ...createInitialUiState(),
      scope: "global" as const,
      selectedChatFilter: UNASSIGNED_CHAT_FILTER,
    };
    expect(buildSnapshotArgs(globalUnassigned)).toEqual({
      scope: "global",
      chatId: "__unassigned__",
    });
  });

  it("handles applyToolInput and applyToolResult state transitions cleanly", () => {
    const state = createInitialUiState({ scope: "global", needsChatId: true });

    const inputRes = applyToolInput(state, { chatId: "chat-a", task: "x", role: "coder_routine" });
    expect(state.scope).toBe("chat");
    expect(state.chatId).toBe("chat-a");
    expect(state.needsChatId).toBe(false);
    expect(state.scopeLocked).toBe(true);
    expect(state.pendingToolInput?.task).toBe("x");
    expect(inputRes.shouldFetch).toBe(true);

    // Tool input without chatId while unbound sets pending input without triggering poll
    const unboundInputState = createInitialUiState({ scope: "chat", chatId: null });
    const unboundInputRes = applyToolInput(unboundInputState, { task: "pending work" });
    expect(unboundInputState.pendingToolInput?.task).toBe("pending work");
    expect(unboundInputRes.changed).toBe(true);
    expect(unboundInputRes.shouldFetch).toBe(false);

    // Unbound chat tool result sets needsChatId and stops polling
    const unboundState = createInitialUiState();
    const unboundRes = applyToolResult(unboundState, {
      scope: "chat",
      chatId: null,
      needsChatId: true,
      runs: [],
      activePreset: "antigravity-20",
      presets: [],
    });
    expect(unboundRes.appliedSnapshot).toBe(true);
    expect(unboundRes.shouldFetch).toBe(false);
    expect(unboundState.scope).toBe("chat");
    expect(unboundState.chatId).toBeNull();
    expect(unboundState.needsChatId).toBe(true);
    expect(unboundState.runs).toEqual([]);
    expect(buildSnapshotArgs(unboundState)).toBeNull();

    // Global monitor tool result sets global scope and populates chats
    const globalState = createInitialUiState();
    const globalRes = applyToolResult(globalState, {
      scope: "global",
      runs: [sampleRunA, sampleRunB],
      chats: sampleChats,
      selectedChatId: null,
      activePreset: "antigravity-20",
      presets: [],
    });
    expect(globalRes.appliedSnapshot).toBe(true);
    expect(globalState.scope).toBe("global");
    expect(globalState.needsChatId).toBe(false);
    expect(globalState.chats).toHaveLength(3);
    expect(globalState.runs).toHaveLength(2);
    expect(globalState.selectedRunId).toBe("run_b");

    // Inline delegate/research tool result binds chatId and requests snapshot fetch
    const inlineState = createInitialUiState();
    const inlineRes = applyToolResult(inlineState, {
      runId: "run_a",
      chatId: "chat-a",
      ok: true,
    });
    expect(inlineRes.appliedSnapshot).toBe(false);
    expect(inlineRes.shouldFetch).toBe(true);
    expect(inlineState.scope).toBe("chat");
    expect(inlineState.chatId).toBe("chat-a");
    expect(inlineState.needsChatId).toBe(false);
    expect(inlineState.selectedRunId).toBe("run_a");
    expect(inlineState.detailTab).toBe("result");
  });

  it("formats chat badges, option labels, and attach-to-chat visibility", () => {
    expect(formatChatBadge(null)).toBe("Unassigned / CLI");
    expect(formatChatBadge(undefined)).toBe("Unassigned / CLI");
    expect(formatChatBadge("   ")).toBe("Unassigned / CLI");
    expect(formatChatBadge("2ab9148b-07af-40f7-804e-7538843e9a7a")).toBe("2ab9148b");
    expect(formatChatBadge("chat-a")).toBe("chat-a");
    expect(formatChatBadge("chat-a", sampleChats)).toBe("repo-a · chat-a");

    expect(formatChatOptionLabel(sampleChats[0]!)).toBe("repo-b · chat-b (2 · 1 running)");
    expect(formatChatOptionLabel(sampleChats[1]!)).toBe("repo-a · chat-a (1)");
    expect(formatChatOptionLabel(sampleChats[2]!)).toBe("Unassigned / CLI (3)");

    expect(canAttachRunToChat({ scope: "chat", canUpdateContext: true })).toBe(true);
    expect(canAttachRunToChat({ scope: "chat", canUpdateContext: false })).toBe(false);
    expect(canAttachRunToChat({ scope: "global", canUpdateContext: true })).toBe(false);
    expect(canAttachRunToChat({ scope: "global", canUpdateContext: false })).toBe(false);
  });

  it("clears prior chat state on rebind, increments scopeGeneration, and discards late responses", () => {
    const state = createInitialUiState({
      scope: "chat",
      scopeLocked: true,
      chatId: "chat-a",
      runs: [sampleRunA],
      selectedRunId: "run_a",
      fullLogs: { run_a: "Chat A secret log" },
      loadingLog: true,
    });
    const chatAGen = state.scopeGeneration;
    expect(chatAGen).toBe(0);

    // Same-chat tool input must keep existing runs and generation
    applyToolInput(state, { chatId: "chat-a", task: "Follow-up in A" });
    expect(state.scopeGeneration).toBe(chatAGen);
    expect(state.runs).toEqual([sampleRunA]);
    expect(state.fullLogs).toEqual({ run_a: "Chat A secret log" });

    // Rebinding via applyToolInput to Chat B clears Chat A runs/selection/logs and bumps generation
    applyToolInput(state, { chatId: "chat-b", task: "New task in B" });
    expect(state.scope).toBe("chat");
    expect(state.chatId).toBe("chat-b");
    expect(state.scopeGeneration).toBe(chatAGen + 1);
    expect(state.runs).toEqual([]);
    expect(state.selectedRunId).toBeNull();
    expect(state.fullLogs).toEqual({});
    expect(state.loadingLog).toBe(false);

    // Late snapshot from Chat A's generation (or global) is discarded without overwriting Chat B
    expect(shouldApplyResponse(state, chatAGen)).toBe(false);
    const appliedLateChatA = applySnapshotIfCurrent(
      state,
      {
        scope: "chat",
        chatId: "chat-a",
        runs: [sampleRunA],
        activePreset: "antigravity-20",
        presets: [],
      },
      chatAGen,
    );
    expect(appliedLateChatA).toBe(false);
    expect(state.scope).toBe("chat");
    expect(state.chatId).toBe("chat-b");
    expect(state.runs).toEqual([]);

    const appliedLateGlobal = applySnapshotIfCurrent(
      state,
      {
        scope: "global",
        runs: [sampleRunA, sampleRunB],
        chats: sampleChats,
        activePreset: "antigravity-20",
        presets: [],
      },
      chatAGen,
    );
    expect(appliedLateGlobal).toBe(false);
    expect(state.scope).toBe("chat");
    expect(state.chatId).toBe("chat-b");
    expect(state.runs).toEqual([]);

    // Current-generation snapshot for Chat B applies cleanly
    const chatBGen = state.scopeGeneration;
    expect(shouldApplyResponse(state, chatBGen)).toBe(true);
    const appliedChatB = applySnapshotIfCurrent(
      state,
      {
        scope: "chat",
        chatId: "chat-b",
        runs: [sampleRunB],
        activePreset: "antigravity-20",
        presets: [],
      },
      chatBGen,
    );
    expect(appliedChatB).toBe(true);
    expect(state.runs.map((r) => r.id)).toEqual(["run_b"]);
    state.fullLogs.run_b = "Chat B secret log";

    // Non-snapshot applyToolResult rebinding from Chat B to Chat C clears Chat B runs/logs
    const resC = applyToolResult(state, {
      runId: "run_c",
      chatId: "chat-c",
      ok: true,
    });
    expect(resC.appliedSnapshot).toBe(false);
    expect(resC.shouldFetch).toBe(true);
    expect(state.chatId).toBe("chat-c");
    expect(state.scopeGeneration).toBe(chatBGen + 1);
    expect(state.runs).toEqual([]);
    expect(state.fullLogs).toEqual({});
    expect(state.selectedRunId).toBe("run_c");

    // Late Chat B response is discarded after non-snapshot rebind to Chat C
    expect(
      applySnapshotIfCurrent(
        state,
        { scope: "chat", chatId: "chat-b", runs: [sampleRunB] },
        chatBGen,
      ),
    ).toBe(false);
    expect(state.chatId).toBe("chat-c");
    expect(state.runs).toEqual([]);
  });

  it("clears stale runs on global chat filter change and discards late preset/snapshot responses", () => {
    const state = createInitialUiState({
      scope: "global",
      scopeLocked: true,
      selectedChatFilter: null,
      runs: [sampleRunA, sampleRunB],
      chats: sampleChats,
      selectedRunId: "run_a",
      fullLogs: { run_a: "log-a" },
      activePreset: "antigravity-20",
    });
    const prevGen = state.scopeGeneration;

    // Selecting the same filter is a no-op
    expect(selectGlobalChatFilter(state, "")).toBe(false);
    expect(state.scopeGeneration).toBe(prevGen);
    expect(state.runs).toHaveLength(2);

    // Switching global filter to chat-b increments generation, clears runs/selection/logs, sets loadingFilter
    expect(selectGlobalChatFilter(state, "chat-b")).toBe(true);
    expect(state.selectedChatFilter).toBe("chat-b");
    expect(state.scopeGeneration).toBe(prevGen + 1);
    expect(state.runs).toEqual([]);
    expect(state.selectedRunId).toBeNull();
    expect(state.fullLogs).toEqual({});
    expect(state.loadingFilter).toBe(true);

    // Late preset response from prior filter generation cannot revert selectedChatFilter or restore stale runs
    const appliedStalePreset = applySnapshotIfCurrent(
      state,
      {
        scope: "global",
        selectedChatId: null,
        runs: [sampleRunA, sampleRunB],
        chats: sampleChats,
        activePreset: "antigravity-100",
        presets: [],
      },
      prevGen,
    );
    expect(appliedStalePreset).toBe(false);
    expect(state.selectedChatFilter).toBe("chat-b");
    expect(state.runs).toEqual([]);
    expect(state.loadingFilter).toBe(true);
    expect(state.activePreset).toBe("antigravity-20");

    // Current-generation filtered snapshot applies cleanly and clears loadingFilter
    const nextGen = state.scopeGeneration;
    const appliedFiltered = applySnapshotIfCurrent(
      state,
      {
        scope: "global",
        selectedChatId: "chat-b",
        runs: [sampleRunB],
        chats: sampleChats,
        activePreset: "antigravity-100",
        presets: [],
      },
      nextGen,
    );
    expect(appliedFiltered).toBe(true);
    expect(state.selectedChatFilter).toBe("chat-b");
    expect(state.runs.map((r) => r.id)).toEqual(["run_b"]);
    expect(state.loadingFilter).toBe(false);
    expect(state.activePreset).toBe("antigravity-100");
  });

  it("ignores delayed unfiltered global ontoolresult after user selects a global chat filter", () => {
    const state = createInitialUiState({
      scope: "global",
      scopeLocked: true,
      selectedChatFilter: null,
      runs: [sampleRunA, sampleRunB],
      chats: sampleChats,
      selectedRunId: "run_a",
    });

    // User switches global filter to chat-b (bumps scopeGeneration > 0, clears runs, sets loadingFilter)
    expect(selectGlobalChatFilter(state, "chat-b")).toBe(true);
    expect(state.scopeGeneration).toBeGreaterThan(0);
    expect(state.selectedChatFilter).toBe("chat-b");
    expect(state.runs).toEqual([]);
    expect(state.loadingFilter).toBe(true);

    // Delayed initial global ontoolresult arrives with selectedChatId: null and unfiltered runs
    const delayedRes = applyToolResult(state, {
      scope: "global",
      selectedChatId: null,
      runs: [sampleRunA, sampleRunB],
      chats: sampleChats,
      activePreset: "antigravity-20",
      presets: [{ id: "antigravity-20", name: "Antigravity 20", active: true }],
    });
    expect(delayedRes.appliedSnapshot).toBe(false);
    expect(delayedRes.shouldFetch).toBe(false);
    expect(state.selectedChatFilter).toBe("chat-b");
    expect(state.runs).toEqual([]);
    expect(state.selectedRunId).toBeNull();
    expect(state.loadingFilter).toBe(true);
    expect(state.activePreset).toBe("antigravity-20");

    // Once chat-b runs load, another delayed unfiltered global ontoolresult still cannot restore chat-a runs
    expect(
      applySnapshotIfCurrent(
        state,
        {
          scope: "global",
          selectedChatId: "chat-b",
          runs: [sampleRunB],
          chats: sampleChats,
          activePreset: "antigravity-20",
          presets: [],
        },
        state.scopeGeneration,
      ),
    ).toBe(true);
    expect(state.runs.map((r) => r.id)).toEqual(["run_b"]);
    expect(state.loadingFilter).toBe(false);

    const lateRes2 = applyToolResult(state, {
      scope: "global",
      selectedChatId: null,
      runs: [sampleRunA, sampleRunB],
      chats: sampleChats,
    });
    expect(lateRes2.appliedSnapshot).toBe(false);
    expect(state.selectedChatFilter).toBe("chat-b");
    expect(state.runs.map((r) => r.id)).toEqual(["run_b"]);
  });

  it("applies initial host-filtered global ontoolresult when init bumped scopeGeneration before user filter selection", () => {
    const state = createInitialUiState({
      scope: "global",
      scopeGeneration: 1,
      hasUserSelectedChatFilter: false,
      selectedChatFilter: null,
    });

    // Initial host-delivered mesh_global_monitor({ chatId: "chat-b" }) result MUST be applied
    const initialRes = applyToolResult(state, {
      scope: "global",
      selectedChatId: "chat-b",
      runs: [sampleRunB],
      chats: sampleChats,
      focusedRunId: sampleRunB.id,
      activePreset: "antigravity-20",
      presets: [],
    });
    expect(initialRes.appliedSnapshot).toBe(true);
    expect(state.selectedChatFilter).toBe("chat-b");
    expect(state.runs.map((r) => r.id)).toEqual(["run_b"]);
    expect(state.selectedRunId).toBe(sampleRunB.id);
    expect(state.hasUserSelectedChatFilter).toBe(false);

    // Once user explicitly changes #chat-filter to chat-a, delayed global snapshot with selectedChatId: null IS ignored
    expect(selectGlobalChatFilter(state, "chat-a")).toBe(true);
    expect(state.hasUserSelectedChatFilter).toBe(true);
    const delayedRes = applyToolResult(state, {
      scope: "global",
      selectedChatId: null,
      runs: [sampleRunA, sampleRunB],
      chats: sampleChats,
    });
    expect(delayedRes.appliedSnapshot).toBe(false);
    expect(state.selectedChatFilter).toBe("chat-a");
    expect(state.runs).toEqual([]);
  });

  it("treats chat view without chatId and pendingToolInput as unbound even when needsChatId is false", () => {
    expect(
      isUnboundChatView(
        createInitialUiState({
          scope: "chat",
          chatId: null,
          needsChatId: false,
          pendingToolInput: null,
        }),
      ),
    ).toBe(true);

    expect(
      isUnboundChatView(
        createInitialUiState({
          scope: "chat",
          chatId: "   ",
          needsChatId: false,
          pendingToolInput: null,
        }),
      ),
    ).toBe(true);

    expect(
      isUnboundChatView(
        createInitialUiState({
          scope: "chat",
          chatId: null,
          needsChatId: true,
          pendingToolInput: { task: "starting" },
        }),
      ),
    ).toBe(false);

    // Unbound chat polling must stay active even when pendingToolInput arrives without chatId
    expect(
      needsUnboundChatPoll(
        createInitialUiState({
          scope: "chat",
          chatId: null,
          needsChatId: true,
          pendingToolInput: { task: "starting" },
        }),
      ),
    ).toBe(true);
    expect(
      needsUnboundChatPoll(
        createInitialUiState({
          scope: "chat",
          chatId: "chat-a",
          pendingToolInput: null,
        }),
      ),
    ).toBe(false);
    expect(
      needsUnboundChatPoll(
        createInitialUiState({
          scope: "global",
          chatId: null,
          pendingToolInput: null,
        }),
      ),
    ).toBe(false);

    expect(
      isUnboundChatView(
        createInitialUiState({
          scope: "chat",
          chatId: "chat-a",
          needsChatId: false,
          pendingToolInput: null,
        }),
      ),
    ).toBe(false);

    expect(
      isUnboundChatView(
        createInitialUiState({
          scope: "global",
          chatId: null,
          needsChatId: false,
          pendingToolInput: null,
        }),
      ),
    ).toBe(false);
  });

  it("maps run status strings safely to allowed CSS status classes", () => {
    expect(statusClass("running")).toBe("running");
    expect(statusClass("ok")).toBe("ok");
    expect(statusClass("failed")).toBe("failed");
    expect(statusClass("")).toBe("failed");
    expect(statusClass("unknown")).toBe("failed");
    expect(statusClass('ok" onclick="alert(1)')).toBe("failed");
    expect(statusClass("running extra-class")).toBe("failed");
    expect(statusClass("<script>alert(1)</script>")).toBe("failed");
  });

  it("preserves a verified chat binding when applyToolInput carries a foreign chatId", () => {
    const state = createInitialUiState();

    // Authoritative ontoolresult confirms chat-a and populates its runs
    const confirmRes = applyToolResult(state, {
      scope: "chat",
      chatId: "chat-a",
      needsChatId: false,
      runs: [sampleRunA],
      activePreset: "antigravity-20",
      presets: [],
    });
    expect(confirmRes.appliedSnapshot).toBe(true);
    expect(state.scope).toBe("chat");
    expect(state.chatId).toBe("chat-a");
    expect(state.hasVerifiedChatBinding).toBe(true);
    expect(state.runs.map((r) => r.id)).toEqual(["run_a"]);
    const genAfterConfirm = state.scopeGeneration;

    // Subsequent foreign/pre-rewrite ontoolinput with chat-b MUST NOT rebind, clear runs, or trigger fetch
    const foreignInputRes = applyToolInput(state, {
      chatId: "chat-b",
      task: "Foreign or pre-rewrite task",
      role: "coder_routine",
    });
    expect(foreignInputRes).toEqual({ changed: false, shouldFetch: false });
    expect(state.scope).toBe("chat");
    expect(state.chatId).toBe("chat-a");
    expect(state.hasVerifiedChatBinding).toBe(true);
    expect(state.scopeGeneration).toBe(genAfterConfirm);
    expect(state.runs.map((r) => r.id)).toEqual(["run_a"]);
    expect(state.pendingToolInput).toBeNull();

    // Same-chat ontoolinput still sets pendingToolInput and fetches
    const sameChatRes = applyToolInput(state, {
      chatId: "chat-a",
      task: "Legit follow-up in Chat A",
      role: "research",
    });
    expect(sameChatRes).toEqual({ changed: true, shouldFetch: true });
    expect(state.chatId).toBe("chat-a");
    expect(state.pendingToolInput?.task).toBe("Legit follow-up in Chat A");
    expect(state.runs.map((r) => r.id)).toEqual(["run_a"]);
  });

  it("uses fast polling right after chat binding so parallel subagent runs appear immediately", () => {
    const baseNow = 1_700_000_000_000;

    // Unbound chat view does not poll
    expect(computePollDelayMs(createInitialUiState(), baseNow)).toBeNull();

    // Freshly bound chat view with no runs yet polls fast during the burst window
    const boundIdle = createInitialUiState({
      scope: "chat",
      chatId: "chat-a",
      runs: [],
      fastPollUntil: baseNow + BIND_FAST_POLL_WINDOW_MS,
    });
    expect(computePollDelayMs(boundIdle, baseNow + 100)).toBe(FAST_POLL_DELAY_MS);
    expect(computePollDelayMs(boundIdle, baseNow + BIND_FAST_POLL_WINDOW_MS + 1)).toBe(
      IDLE_POLL_DELAY_MS,
    );

    // Running subagent always polls at running cadence
    const running = createInitialUiState({
      scope: "chat",
      chatId: "chat-a",
      runs: [{ ...sampleRunA, status: "running" }],
      fastPollUntil: 0,
    });
    expect(computePollDelayMs(running, baseNow)).toBe(RUNNING_POLL_DELAY_MS);
  });

  it("builds rename-chat args, formats tooltips, and renames/resets chats via mesh_app_rename_chat", async () => {
    expect(
      buildRenameChatArgs("chat-a", "Auth refactor", {
        scope: "global",
        selectedChatFilter: "chat-a",
      }),
    ).toEqual({
      chatId: "chat-a",
      title: "Auth refactor",
      scope: "global",
      selectedChatId: "chat-a",
    });

    expect(formatChatTooltip("chat-a", sampleChats)).toBe("repo-a · chat-a (chat-a)");
    expect(formatChatTooltip(null, sampleChats)).toBe("Unassigned / CLI");

    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-rename-test-"));
    try {
      const localStore: LiveRunsStoreOptions = {
        runsPath: join(dir, "state", "active-runs.json"),
        chatsDir: join(dir, "state", "chats"),
        logsDir: join(dir, "logs", "runs"),
      };
      createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "opencode",
          task: "Check dropdown",
          cwd: "/workspace/agent-mesh",
          chatId: "chat-rename-1",
        },
        localStore,
      );

      const hostFetch = async () =>
        new Response(
          JSON.stringify({
            conversations: [
              { id: "chat-rename-1", annotations: { title: "Host Sidebar Title" } },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );

      const srv = createAgentMeshServer({
        runsStore: localStore,
        chatTitlesSync: {
          env: {
            ANTIGRAVITY_LS_ADDRESS: "localhost:50004",
            ANTIGRAVITY_CSRF_TOKEN: "tok",
          },
          homeDir: dir,
          fetchFn: hostFetch,
        },
      }) as unknown as InspectableMcpServer;

      // Initial global snapshot picks up host sidebar title
      const snap1 = await srv._registeredTools.mesh_global_monitor!.handler({});
      const chats1 = snap1.structuredContent?.chats as ChatSummary[];
      expect(chats1[0]?.label).toBe("Host Sidebar Title · agent-mesh");
      expect(chats1[0]?.title).toBe("Host Sidebar Title");
      expect(chats1[0]?.titleSource).toBe("host");

      // Rename manually via app-only tool
      const snap2 = await srv._registeredTools.mesh_app_rename_chat!.handler({
        chatId: "chat-rename-1",
        title: "Custom Name",
        scope: "global",
        selectedChatId: "chat-rename-1",
      });
      const chats2 = snap2.structuredContent?.chats as ChatSummary[];
      expect(chats2[0]?.label).toBe("Custom Name · agent-mesh");
      expect(chats2[0]?.titleSource).toBe("manual");

      // Empty title resets manual override and re-syncs host title
      const snap3 = await srv._registeredTools.mesh_app_rename_chat!.handler({
        chatId: "chat-rename-1",
        title: "",
        scope: "global",
      });
      const chats3 = snap3.structuredContent?.chats as ChatSummary[];
      expect(chats3[0]?.label).toBe("Host Sidebar Title · agent-mesh");
      expect(chats3[0]?.titleSource).toBe("host");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports instant manual chat binding via app-only mesh_app_list_chats and protects against delayed unbound snapshots", async () => {
    // 1. State helpers: bindChatManually + busy-queue hint + delayed unbound snapshot guard
    const baseNow = 1_700_000_000_000;
    const state = createInitialUiState({
      scope: "chat",
      chatId: null,
      needsChatId: true,
      canSendMessage: true,
      statusMessage: BIND_WAITING_INITIAL_MESSAGE,
    });
    expect(isBindWaitingStatus(state.statusMessage)).toBe(true);
    expect(isBindWaitingStatus(formatBindWaitingHint(true))).toBe(true);
    expect(formatBindWaitingHint(true)).toContain("Pick a chat below");
    expect(formatBindWaitingHint(false)).toContain("left sidebar");

    // Ignores empty / unassigned sentinel
    expect(bindChatManually(state, "", baseNow)).toBe(false);
    expect(bindChatManually(state, UNASSIGNED_CHAT_FILTER, baseNow)).toBe(false);

    // Binds cleanly to concrete chatId, clears waiting notice, enables fast polling,
    // and keeps Attach-to-chat disabled until the host verifies the conversation binding.
    state.canUpdateContext = true;
    expect(bindChatManually(state, "chat-busy-1", baseNow)).toBe(true);
    expect(state.scope).toBe("chat");
    expect(state.chatId).toBe("chat-busy-1");
    expect(state.hasVerifiedChatBinding).toBe(true);
    expect(state.manualChatBinding).toBe(true);
    expect(canAttachRunToChat(state)).toBe(false);
    expect(state.needsChatId).toBe(false);
    expect(state.statusMessage).toBeNull();
    expect(state.fastPollUntil).toBe(baseNow + BIND_FAST_POLL_WINDOW_MS);

    // Delayed unbound mesh_monitor({}) result MUST NOT wipe the verified manual binding
    const delayedUnbound = applyToolResult(state, {
      scope: "chat",
      chatId: null,
      needsChatId: true,
      runs: [],
      activePreset: "antigravity-20",
      presets: [],
    });
    expect(delayedUnbound).toEqual({ appliedSnapshot: false, shouldFetch: false });
    expect(state.chatId).toBe("chat-busy-1");
    expect(state.hasVerifiedChatBinding).toBe(true);
    expect(canAttachRunToChat(state)).toBe(false);

    // Authoritative mesh_monitor({ chatId: "chat-real-2" }) rebinds cleanly and re-enables Attach-to-chat
    const authResult = applyToolResult(state, {
      scope: "chat",
      chatId: "chat-real-2",
      needsChatId: false,
      runs: [],
      activePreset: "antigravity-20",
      presets: [],
    });
    expect(authResult.appliedSnapshot).toBe(true);
    expect(state.chatId).toBe("chat-real-2");
    expect(state.manualChatBinding).toBe(false);
    expect(canAttachRunToChat(state)).toBe(true);

    // 2. App-only mesh_app_list_chats is hidden from models and filters out null / __unassigned__
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-list-chats-"));
    try {
      const localStore: LiveRunsStoreOptions = {
        runsPath: join(dir, "state", "active-runs.json"),
        chatsDir: join(dir, "state", "chats"),
        logsDir: join(dir, "logs", "runs"),
      };
      createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "opencode",
          task: "Running migration research",
          cwd: "/workspace/vpn_gateway",
          chatId: "chat-running",
        },
        localStore,
      );
      createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "opencode",
          task: "Unassigned sentinel run",
          cwd: "/workspace/agent-mesh",
          chatId: UNASSIGNED_CHAT_FILTER,
        },
        localStore,
      );
      createLiveRun(
        {
          op: "research",
          role: "research",
          runner: "opencode",
          task: "Unassigned CLI run",
          cwd: "/workspace/agent-mesh",
        },
        localStore,
      );

      const srv = createAgentMeshServer({ runsStore: localStore }) as unknown as InspectableMcpServer;
      const tool = srv._registeredTools.mesh_app_list_chats!;
      expect(tool).toBeDefined();
      expect((tool._meta as { ui?: { visibility?: string[] } })?.ui?.visibility).toEqual(["app"]);

      const res = await tool.handler({});
      const chats = res.structuredContent?.chats as ChatSummary[];
      expect(chats).toHaveLength(1);
      expect(chats[0]?.chatId).toBe("chat-running");
      expect(chats[0]?.runningCount).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-binds unbound side panes on unambiguous new MCP activity without false-binding on log streams", async () => {
    // 1. Delta detection helpers
    const existingChatA: UiChatSummary = {
      chatId: "chat-a",
      label: "Chat A",
      runningCount: 1,
      totalCount: 2,
      lastActivityAt: "2026-12-11T19:00:00.000Z",
      mcpActivitySeq: 4,
    };
    const baseline = captureUnboundBaseline([
      existingChatA,
      {
        chatId: null,
        label: "Unassigned / CLI",
        runningCount: 0,
        totalCount: 1,
        lastActivityAt: "2026-12-11T19:00:00.000Z",
      },
    ]);

    // Streaming logs in an already-running chat only bump lastActivityAt — MUST NOT auto-bind
    expect(
      detectAutoBindChatId(baseline, [
        { ...existingChatA, lastActivityAt: "2026-12-11T19:00:05.000Z" },
      ]),
    ).toBeNull();

    // Brand-new chat appearing after baseline auto-binds immediately
    const newChatB: UiChatSummary = {
      chatId: "chat-b",
      label: "Chat B",
      runningCount: 1,
      totalCount: 1,
      lastActivityAt: "2026-12-11T19:00:06.000Z",
      mcpActivitySeq: 5,
    };
    expect(detectAutoBindChatId(baseline, [existingChatA, newChatB])).toBe("chat-b");

    // Existing chat making a new MCP call (mcpActivitySeq bumped) auto-binds immediately
    expect(
      detectAutoBindChatId(baseline, [{ ...existingChatA, mcpActivitySeq: 5 }]),
    ).toBe("chat-a");

    // Existing chat starting a new run (totalCount bumped) auto-binds immediately
    expect(
      detectAutoBindChatId(baseline, [{ ...existingChatA, totalCount: 3 }]),
    ).toBe("chat-a");

    // Two chats becoming newly active in the same poll is ambiguous — MUST NOT guess
    const newChatC: UiChatSummary = {
      chatId: "chat-c",
      label: "Chat C",
      runningCount: 0,
      totalCount: 1,
      lastActivityAt: "2026-12-11T19:00:06.000Z",
      mcpActivitySeq: 6,
    };
    expect(detectAutoBindChatId(baseline, [existingChatA, newChatB, newChatC])).toBeNull();

    // 2. applyToolInput handles nested Arguments.chatId and lets host rebind provisional bindings
    const state = createInitialUiState({ scope: "chat", chatId: null, needsChatId: true });
    expect(bindChatManually(state, "chat-b")).toBe(true);
    expect(state.manualChatBinding).toBe(true);

    const nestedInput = applyToolInput(state, { Arguments: { chatId: "chat-real" } });
    expect(nestedInput.changed).toBe(true);
    expect(state.chatId).toBe("chat-real");
    expect(state.manualChatBinding).toBe(false);

    // Once host-verified via ontoolresult, cross-chat ontoolinput stays blocked
    applyToolResult(state, {
      scope: "chat",
      chatId: "chat-real",
      needsChatId: false,
      runs: [],
      activePreset: "antigravity-20",
      presets: [],
    });
    expect(state.hasVerifiedChatBinding).toBe(true);
    expect(state.manualChatBinding).toBe(false);
    expect(applyToolInput(state, { chatId: "chat-other" })).toEqual({
      changed: false,
      shouldFetch: false,
    });
    expect(state.chatId).toBe("chat-real");

    // 3. Server-side MCP activity tracking surfaces fresh chats in mesh_app_list_chats
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-auto-bind-"));
    try {
      const localStore: LiveRunsStoreOptions = {
        runsPath: join(dir, "state", "active-runs.json"),
        chatsDir: join(dir, "state", "chats"),
        logsDir: join(dir, "logs", "runs"),
      };
      const srv = createAgentMeshServer({ runsStore: localStore }) as unknown as InspectableMcpServer;

      // Baseline: no chats yet
      const listBefore = await srv._registeredTools.mesh_app_list_chats!.handler({});
      const chatsBefore = listBefore.structuredContent?.chats as UiChatSummary[];
      expect(chatsBefore).toEqual([]);
      const serverBaseline = captureUnboundBaseline(chatsBefore);

      // Calling mesh_monitor({ chatId }) on a brand-new chat with 0 runs records MCP activity
      await srv._registeredTools.mesh_monitor!.handler({ chatId: "chat-zero-runs" });
      const listAfterMonitor = await srv._registeredTools.mesh_app_list_chats!.handler({});
      const chatsAfterMonitor = listAfterMonitor.structuredContent?.chats as UiChatSummary[];
      const pane = createAgentMeshServer({ runsStore: localStore }) as unknown as InspectableMcpServer;
      const separate = await pane._registeredTools.mesh_app_list_chats!.handler({});
      expect(detectAutoBindChatId(null, separate.structuredContent?.chats as UiChatSummary[])).toBe("chat-zero-runs");
      expect(chatsAfterMonitor).toHaveLength(1);
      expect(chatsAfterMonitor[0]?.chatId).toBe("chat-zero-runs");
      expect(chatsAfterMonitor[0]?.totalCount).toBe(0);
      expect(chatsAfterMonitor[0]?.mcpActivitySeq).toBe(1);
      const recent = chatsAfterMonitor[0]!;
      const now = recent.mcpActivityAt!;
      expect(recent.monitorAt).toBeDefined();
      expect(detectAutoBindChatId(null, [recent], now + 500)).toBe("chat-zero-runs");
      expect(detectAutoBindChatId(null, [recent], now + 20_000)).toBe("chat-zero-runs");
      expect(detectAutoBindChatId(null, [recent], now + 31_000)).toBeNull();
      expect(detectAutoBindChatId(null, [{ ...recent, monitorAt: undefined }], now + 31_000)).toBeNull();
      expect(detectAutoBindChatId(null, [recent, { ...recent, chatId: "other" }], now)).toBeNull();
      expect(detectAutoBindChatId(serverBaseline, chatsAfterMonitor)).toBe("chat-zero-runs");

      // Subsequent mesh_wait increments mcpActivitySeq for that chat
      const baseline2 = captureUnboundBaseline(chatsAfterMonitor);
      await srv._registeredTools.mesh_wait!.handler({
        runId: "run_missing",
        chatId: "chat-zero-runs",
      });
      const listAfterWait = await srv._registeredTools.mesh_app_list_chats!.handler({});
      const chatsAfterWait = listAfterWait.structuredContent?.chats as UiChatSummary[];
      expect(chatsAfterWait[0]?.mcpActivitySeq).toBe(2);
      expect(detectAutoBindChatId(baseline2, chatsAfterWait)).toBe("chat-zero-runs");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prioritizes explicit monitorAt over parallel mcpActivityAt while failing closed on ambiguous monitorAt", () => {
    const now = 1_700_000_200_000;

    // 1. Initial poll (baseline === null): unique fresh monitorAt wins even when 2+ parallel chats have fresh mcpActivityAt
    const parallelChatA: UiChatSummary = {
      chatId: "chat-a",
      label: "Chat A",
      runningCount: 1,
      totalCount: 2,
      meshCount: 2,
      lastActivityAt: new Date(now - 1_000).toISOString(),
      mcpActivitySeq: 10,
      mcpActivityAt: now - 1_000,
    };
    const parallelChatB: UiChatSummary = {
      chatId: "chat-b",
      label: "Chat B",
      runningCount: 1,
      totalCount: 1,
      meshCount: 1,
      lastActivityAt: new Date(now - 2_000).toISOString(),
      mcpActivitySeq: 11,
      mcpActivityAt: now - 2_000,
    };
    const monitoredChatC: UiChatSummary = {
      chatId: "chat-c",
      label: "Chat C",
      runningCount: 0,
      totalCount: 0,
      meshCount: 0,
      lastActivityAt: new Date(now - 5_000).toISOString(),
      mcpActivitySeq: 12,
      mcpActivityAt: now - 5_000,
      monitorAt: now - 5_000,
    };
    expect(
      detectAutoBindChatId(null, [parallelChatA, parallelChatB, monitoredChatC], now),
    ).toBe("chat-c");

    // 2+ chats with fresh monitorAt on initial poll must fail closed (return null)
    const monitoredChatD: UiChatSummary = {
      ...monitoredChatC,
      chatId: "chat-d",
      label: "Chat D",
      monitorAt: now - 3_000,
    };
    expect(
      detectAutoBindChatId(null, [parallelChatA, monitoredChatC, monitoredChatD], now),
    ).toBeNull();

    // monitorAt 30s freshness window: 20s old still binds, 60s old expires and does NOT beat fresh mcpActivityAt
    const recentMonitorChat: UiChatSummary = {
      chatId: "chat-recent-mon",
      label: "Chat Recent",
      runningCount: 0,
      totalCount: 0,
      lastActivityAt: new Date(now - 20_000).toISOString(),
      mcpActivityAt: now - 20_000,
      monitorAt: now - 20_000,
    };
    expect(detectAutoBindChatId(null, [recentMonitorChat], now)).toBe("chat-recent-mon");

    const staleMonitorChat: UiChatSummary = {
      ...recentMonitorChat,
      chatId: "chat-stale-mon",
      label: "Chat Stale",
      lastActivityAt: new Date(now - 60_000).toISOString(),
      mcpActivityAt: now - 60_000,
      monitorAt: now - 60_000,
    };
    expect(detectAutoBindChatId(null, [staleMonitorChat], now)).toBeNull();

    // Stale monitorAt (60s old) must NOT beat a brand-new mcpActivityAt on initial OR subsequent poll
    const freshWorkerChat: UiChatSummary = {
      chatId: "chat-fresh-worker",
      label: "Chat Fresh Worker",
      runningCount: 1,
      totalCount: 1,
      meshCount: 1,
      lastActivityAt: new Date(now - 500).toISOString(),
      mcpActivitySeq: 5,
      mcpActivityAt: now - 500,
    };
    expect(detectAutoBindChatId(null, [staleMonitorChat, freshWorkerChat], now)).toBe(
      "chat-fresh-worker",
    );
    const emptyBaseline = captureUnboundBaseline([]);
    expect(
      detectAutoBindChatId(
        emptyBaseline,
        [
          { ...staleMonitorChat, meshCount: 0, mcpActivitySeq: 0, mcpActivityAt: 0 },
          freshWorkerChat,
        ],
        now,
      ),
    ).toBe("chat-fresh-worker");

    // 2. Multi-poll ambiguity regression:
    // Poll 1: Chats A & B both have fresh monitorAt -> null
    // Poll 2: Chat C does background mesh_wait while A & B remain fresh -> STILL null (must NOT bind to C!)
    // Poll 3: Chat B explicitly bumps monitorAt -> binds to B!
    const ambigA: UiChatSummary = {
      chatId: "chat-ambig-a",
      label: "Ambig A",
      runningCount: 0,
      totalCount: 0,
      meshCount: 0,
      lastActivityAt: new Date(now - 5_000).toISOString(),
      mcpActivitySeq: 1,
      mcpActivityAt: now - 5_000,
      monitorAt: now - 5_000,
    };
    const ambigB: UiChatSummary = {
      chatId: "chat-ambig-b",
      label: "Ambig B",
      runningCount: 0,
      totalCount: 0,
      meshCount: 0,
      lastActivityAt: new Date(now - 4_000).toISOString(),
      mcpActivitySeq: 2,
      mcpActivityAt: now - 4_000,
      monitorAt: now - 4_000,
    };
    expect(detectAutoBindChatId(null, [ambigA, ambigB], now)).toBeNull();
    const ambigBaseline1 = captureUnboundBaseline([ambigA, ambigB]);

    const poll2Now = now + 1_500;
    const backgroundC: UiChatSummary = {
      chatId: "chat-bg-c",
      label: "Background C",
      runningCount: 1,
      totalCount: 1,
      meshCount: 1,
      lastActivityAt: new Date(poll2Now).toISOString(),
      mcpActivitySeq: 3,
      mcpActivityAt: poll2Now,
    };
    expect(detectAutoBindChatId(ambigBaseline1, [ambigA, ambigB, backgroundC], poll2Now)).toBeNull();
    const ambigBaseline2 = captureUnboundBaseline([ambigA, ambigB, backgroundC]);

    const poll3Now = now + 3_000;
    const ambigBBumped: UiChatSummary = {
      ...ambigB,
      mcpActivitySeq: 4,
      mcpActivityAt: poll3Now,
      monitorAt: poll3Now,
    };
    expect(
      detectAutoBindChatId(ambigBaseline2, [ambigA, ambigBBumped, backgroundC], poll3Now),
    ).toBe("chat-ambig-b");

    // 3. Subsequent poll (baseline !== null): newly bumped monitorAt on Chat B wins
    // even when Chat A simultaneously bumps mcpActivitySeq / mcpActivityAt / meshCount
    const baseA: UiChatSummary = {
      chatId: "chat-a",
      label: "Chat A",
      runningCount: 1,
      totalCount: 1,
      meshCount: 1,
      lastActivityAt: new Date(now - 10_000).toISOString(),
      mcpActivitySeq: 20,
      mcpActivityAt: now - 10_000,
      monitorAt: now - 10_000,
    };
    const baseB: UiChatSummary = {
      chatId: "chat-b",
      label: "Chat B",
      runningCount: 0,
      totalCount: 0,
      meshCount: 0,
      lastActivityAt: new Date(now - 15_000).toISOString(),
      mcpActivitySeq: 18,
      mcpActivityAt: now - 15_000,
    };
    const baseline = captureUnboundBaseline([baseA, baseB]);
    expect(baseline["chat-a"]?.monitorAt).toBe(now - 10_000);
    expect(baseline["chat-b"]?.monitorAt).toBe(0);

    const nextA: UiChatSummary = {
      ...baseA,
      totalCount: 2,
      meshCount: 2,
      mcpActivitySeq: 21,
      mcpActivityAt: now,
    };
    const nextB: UiChatSummary = {
      ...baseB,
      mcpActivitySeq: 22,
      mcpActivityAt: now,
      monitorAt: now,
    };
    expect(detectAutoBindChatId(baseline, [nextA, nextB], now)).toBe("chat-b");

    // 2+ chats bumping monitorAt simultaneously must fail closed (return null)
    const nextABothMonitored: UiChatSummary = {
      ...nextA,
      monitorAt: now,
    };
    expect(detectAutoBindChatId(baseline, [nextABothMonitored, nextB], now)).toBeNull();
  });
});
