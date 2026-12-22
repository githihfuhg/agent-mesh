import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearManualChatTitle,
  extractPromptSnippetTitle,
  loadChatTitles,
  normalizeChatTitle,
  readClaudeSessionTitles,
  readCodexSessionTitles,
  readOpenCodeSessionTitles,
  recordChatTitle,
  resetHostTitleSyncCache,
  setManualChatTitle,
  syncHostChatTitles,
} from "../src/chat-titles.ts";
import { formatChatLabel, summarizeChats } from "../src/runs.ts";
import type { LiveRunRecord } from "../src/types.ts";

function makeRun(overrides: Partial<LiveRunRecord>): LiveRunRecord {
  return {
    id: `run_${Math.random().toString(36).slice(2, 8)}`,
    status: "ok",
    op: "research",
    role: "research",
    runner: "opencode",
    task: "Inspect code",
    cwd: "/workspace/agent-mesh",
    startedAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:01:00.000Z",
    attempt: 1,
    fallbackUsed: false,
    logTail: "",
    ...overrides,
  };
}

describe("chat titles store, priority, host resolvers, and chat label formatting", () => {
  let tempDir: string;
  let titlesPath: string;

  beforeEach(() => {
    resetHostTitleSyncCache();
    tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-titles-test-"));
    titlesPath = join(tempDir, "state", "chat-titles.json");
  });

  afterEach(() => {
    resetHostTitleSyncCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("normalizes and truncates chat titles cleanly across languages", () => {
    expect(normalizeChatTitle('  "## Мапинг ID\n  на   имена чатов"  ')).toBe(
      "Мапинг ID на имена чатов",
    );
    expect(normalizeChatTitle("<USER_REQUEST>Fix auth bug</USER_REQUEST>")).toBe("Fix auth bug");
    expect(normalizeChatTitle("   ")).toBeUndefined();

    const longTitle =
      "Refactor the multi-provider streaming parser and add retry backoff with jitter for rate limited API calls";
    const normalized = normalizeChatTitle(longTitle, 40);
    expect(normalized).toBeDefined();
    expect(normalized!.length).toBeLessThanOrEqual(40);
    expect(normalized!.endsWith("…")).toBe(true);

    expect(extractPromptSnippetTitle("```ts\nconst x = 1;\n```\nFix sidebar dropdown")).toBe(
      "const x = 1;",
    );
    expect(extractPromptSnippetTitle("\n  # Add chat title mapping\nMore details here")).toBe(
      "Add chat title mapping",
    );
  });

  it("enforces priority: manual > host > judge > prompt and preserves opening topic across turns", () => {
    const id = "7d70f68e-5fe9-4ddc-b7c3-66054562025a";

    // Turn 1: initial prompt snippet captured
    const p1 = recordChatTitle(id, "мб сделаем мапинг id на имена чатов", "prompt", {
      titlesPath,
      harness: "antigravity",
    });
    expect(p1?.source).toBe("prompt");

    // Follow-up turn prompt must NOT overwrite existing prompt title
    recordChatTitle(id, "3 го", "prompt", { titlesPath });
    expect(loadChatTitles(titlesPath)[id]?.title).toBe("мб сделаем мапинг id на имена чатов");

    // Judge title upgrades prompt -> judge
    const j1 = recordChatTitle(id, "Мапинг ID на имена чатов", "judge", { titlesPath });
    expect(j1?.source).toBe("judge");
    expect(loadChatTitles(titlesPath)[id]?.title).toBe("Мапинг ID на имена чатов");

    // Subsequent judge verdict must NOT clobber established opening judge title
    recordChatTitle(id, "Подтверждение выбора", "judge", { titlesPath });
    expect(loadChatTitles(titlesPath)[id]?.title).toBe("Мапинг ID на имена чатов");

    // Host sidebar title upgrades judge -> host and tracks sidebar renames
    recordChatTitle(id, "Мапинг ID На Имена Чатов", "host", { titlesPath });
    expect(loadChatTitles(titlesPath)[id]?.source).toBe("host");
    expect(loadChatTitles(titlesPath)[id]?.title).toBe("Мапинг ID На Имена Чатов");

    recordChatTitle(id, "Чат-маппинг (переименовано)", "host", { titlesPath });
    expect(loadChatTitles(titlesPath)[id]?.title).toBe("Чат-маппинг (переименовано)");

    // Manual override wins over host and stays pinned until cleared
    setManualChatTitle(id, "Мой главный чат", { titlesPath });
    expect(loadChatTitles(titlesPath)[id]?.source).toBe("manual");
    recordChatTitle(id, "Host attempted overwrite", "host", { titlesPath });
    expect(loadChatTitles(titlesPath)[id]?.title).toBe("Мой главный чат");

    expect(clearManualChatTitle(id, { titlesPath })).toBe(true);
    expect(loadChatTitles(titlesPath)[id]).toBeUndefined();
  });

  it("formats chat labels with titles and disambiguates colliding labels", () => {
    expect(formatChatLabel(null, "/tmp/repo")).toBe("Unassigned / CLI");
    expect(formatChatLabel("1a46893a-1111-2222-3333-444455556666", "/tmp/agent-mesh")).toBe(
      "agent-mesh · 1a46893a",
    );
    expect(
      formatChatLabel(
        "1a46893a-1111-2222-3333-444455556666",
        "/tmp/agent-mesh",
        "Мапинг ID На Имена Чатов",
      ),
    ).toBe("Мапинг ID На Имена Чатов · agent-mesh");
    expect(formatChatLabel("chat-1", "/tmp/agent-mesh", "agent-mesh")).toBe("agent-mesh");

    const runs = [
      makeRun({ id: "r1", chatId: "aaaa1111-0000-0000-0000-000000000001", cwd: "/tmp/repo" }),
      makeRun({ id: "r2", chatId: "bbbb2222-0000-0000-0000-000000000002", cwd: "/tmp/repo" }),
      makeRun({ id: "r3", chatId: "cccc3333-0000-0000-0000-000000000003", cwd: "/tmp/other" }),
    ];

    const summaries = summarizeChats(runs, {
      "aaaa1111-0000-0000-0000-000000000001": {
        title: "Auth refactor",
        source: "host",
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
      "bbbb2222-0000-0000-0000-000000000002": {
        title: "Auth refactor",
        source: "judge",
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
      "cccc3333-0000-0000-0000-000000000003": {
        title: "Unique chat",
        source: "manual",
        updatedAt: "2026-12-10T10:00:00.000Z",
      },
    });

    const byId = new Map(summaries.map((s) => [s.chatId, s]));
    expect(byId.get("aaaa1111-0000-0000-0000-000000000001")?.label).toBe(
      "Auth refactor · repo · aaaa1111",
    );
    expect(byId.get("bbbb2222-0000-0000-0000-000000000002")?.label).toBe(
      "Auth refactor · repo · bbbb2222",
    );
    expect(byId.get("cccc3333-0000-0000-0000-000000000003")?.label).toBe("Unique chat · other");
    expect(byId.get("cccc3333-0000-0000-0000-000000000003")?.titleSource).toBe("manual");
  });

  it("syncs Antigravity ConversationService titles with TTL caching and GetConversation fallback", async () => {
    const rpcCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      rpcCalls.push({ url, body });

      if (url.endsWith("/ListConversations")) {
        return new Response(
          JSON.stringify({
            conversations: [
              {
                id: "conv-1",
                annotations: { title: "Мапинг ID На Имена Чатов" },
                state: { summary: "fallback summary" },
              },
              {
                id: "conv-2",
                annotations: {},
                state: { summary: "Fix polling jitter" },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.endsWith("/GetConversation") && body.conversationId === "conv-3") {
        return new Response(
          JSON.stringify({
            id: "conv-3",
            annotations: { title: "Archived sidebar chat" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("not found", { status: 404 });
    };

    const env = {
      ANTIGRAVITY_LS_ADDRESS: "localhost:50004",
      ANTIGRAVITY_CSRF_TOKEN: "secret-token",
    };

    const res1 = await syncHostChatTitles(["conv-1", "conv-2", "conv-3"], {
      titlesPath,
      env,
      homeDir: tempDir,
      fetchFn: mockFetch,
      nowMs: 1_000_000,
    });
    expect(res1.updated).toBe(3);
    expect(res1.titles["conv-1"]?.title).toBe("Мапинг ID На Имена Чатов");
    expect(res1.titles["conv-2"]?.title).toBe("Fix polling jitter");
    expect(res1.titles["conv-3"]?.title).toBe("Archived sidebar chat");
    expect(rpcCalls.length).toBe(2); // 1 ListConversations + 1 GetConversation for conv-3

    // Second call within TTL with same IDs makes zero RPC calls
    const res2 = await syncHostChatTitles(["conv-1", "conv-2", "conv-3"], {
      titlesPath,
      env,
      homeDir: tempDir,
      fetchFn: mockFetch,
      nowMs: 1_005_000,
    });
    expect(res2.updated).toBe(0);
    expect(rpcCalls.length).toBe(2);
  });

  it("reads local session titles from Claude, OpenCode, and Codex directories", () => {
    const fakeHome = join(tempDir, "home");

    // Claude Code sessions-index.json
    const claudeProj = join(fakeHome, ".claude", "projects", "-tmp-repo");
    mkdirSync(claudeProj, { recursive: true });
    writeFileSync(
      join(claudeProj, "sessions-index.json"),
      JSON.stringify({
        entries: [
          {
            sessionId: "claude-1",
            customTitle: "Claude Custom Title",
            summary: "Ignored summary",
          },
          {
            sessionId: "claude-2",
            summary: "Claude Summary Title",
          },
        ],
      }),
      "utf8",
    );

    // OpenCode storage/session/<proj>/<id>.json
    const ocDir = join(fakeHome, ".local", "share", "opencode", "storage", "session", "proj-1");
    mkdirSync(ocDir, { recursive: true });
    writeFileSync(
      join(ocDir, "ses_oc123.json"),
      JSON.stringify({ id: "ses_oc123", title: "OpenCode Session Title" }),
      "utf8",
    );

    // Codex history.jsonl
    const codexDir = join(fakeHome, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "history.jsonl"),
      [
        JSON.stringify({ session_id: "codex-1", ts: 1, text: "Add unit tests for chat titles" }),
        JSON.stringify({ session_id: "codex-1", ts: 2, text: "Follow-up message" }),
      ].join("\n"),
      "utf8",
    );

    const claudeRes = readClaudeSessionTitles(new Set(["claude-1", "claude-2"]), {
      homeDir: fakeHome,
    });
    expect(claudeRes.get("claude-1")).toBe("Claude Custom Title");
    expect(claudeRes.get("claude-2")).toBe("Claude Summary Title");

    const ocRes = readOpenCodeSessionTitles(new Set(["ses_oc123"]), { homeDir: fakeHome });
    expect(ocRes.get("ses_oc123")).toBe("OpenCode Session Title");

    const codexRes = readCodexSessionTitles(new Set(["codex-1"]), { homeDir: fakeHome });
    expect(codexRes.get("codex-1")).toBe("Add unit tests for chat titles");
  });

  it("preserves concurrent manual chat renames made while syncHostChatTitles RPC is in flight", async () => {
    let releaseRpc!: () => void;
    let rpcStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      rpcStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRpc = resolve;
    });

    const mockFetch = async () => {
      rpcStarted();
      await gate;
      return new Response(
        JSON.stringify({
          conversations: [
            { id: "conv-race-1", annotations: { title: "Host Title Attempt" } },
            { id: "conv-race-2", annotations: { title: "Host Title Two" } },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const env = {
      ANTIGRAVITY_LS_ADDRESS: "localhost:50004",
      ANTIGRAVITY_CSRF_TOKEN: "secret-token",
    };

    const syncPromise = syncHostChatTitles(["conv-race-1", "conv-race-2"], {
      titlesPath,
      env,
      homeDir: tempDir,
      fetchFn: mockFetch,
      nowMs: 2_000_000,
    });

    await startedPromise;
    // User manually renames conv-race-1 while the host RPC is still in flight
    setManualChatTitle("conv-race-1", "Pinned Manual Title", { titlesPath });
    releaseRpc();

    const result = await syncPromise;
    expect(result.updated).toBe(1);
    expect(result.titles["conv-race-1"]?.title).toBe("Pinned Manual Title");
    expect(result.titles["conv-race-1"]?.source).toBe("manual");
    expect(result.titles["conv-race-2"]?.title).toBe("Host Title Two");
    expect(result.titles["conv-race-2"]?.source).toBe("host");

    const persisted = loadChatTitles(titlesPath);
    expect(persisted["conv-race-1"]?.title).toBe("Pinned Manual Title");
    expect(persisted["conv-race-1"]?.source).toBe("manual");
    expect(persisted["conv-race-2"]?.title).toBe("Host Title Two");
    expect(persisted["conv-race-2"]?.source).toBe("host");
  });
});
