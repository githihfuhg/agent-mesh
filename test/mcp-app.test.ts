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
} from "../src/mcp/server.ts";
import { appendLiveRunChunk, createLiveRun, type LiveRunsStoreOptions } from "../src/runs.ts";
import type { ChatSummary, LiveRunRecord } from "../src/types.ts";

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
  it("loads the single-file bundled MCP App HTML document", () => {
    const html = loadSubagentsAppHtml();
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("<script type=\"module\">");
    expect(html.length).toBeGreaterThan(10_000);
    expect(html.length).toBeLessThan(10 * 1024 * 1024);
  });

  it("registers the UI resource, aux_pane monitor, hidden global monitor, inline tool metas, and app-only tools", () => {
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
    expect(globalMonitorMeta?.ui?.resourceUri).toBe(SUBAGENTS_APP_URI);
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
    expect(delegateMeta?.ui?.resourceUri).toBe(SUBAGENTS_APP_URI);
    expect(researchMeta?.ui?.resourceUri).toBe(SUBAGENTS_APP_URI);

    for (const appTool of ["mesh_app_snapshot", "mesh_app_run_log", "mesh_app_apply_preset"]) {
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

  beforeEach(() => {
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
    appendLiveRunChunk(chatARun.id, "codex", "Chat A secret log output", "stdout", runsStore);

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
    appendLiveRunChunk(chatBRun.id, "opencode", "Chat B secret log output", "stdout", runsStore);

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

  it("exposes optional chatId on mesh_research and mesh_delegate input schemas", () => {
    const inspectServer = server as unknown as {
      _registeredTools: Record<string, { inputSchema?: { shape?: Record<string, unknown> } }>;
    };
    expect(inspectServer._registeredTools.mesh_research?.inputSchema?.shape?.chatId).toBeDefined();
    expect(inspectServer._registeredTools.mesh_delegate?.inputSchema?.shape?.chatId).toBeDefined();
  });
});
