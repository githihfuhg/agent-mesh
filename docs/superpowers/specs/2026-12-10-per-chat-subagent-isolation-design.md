# Per-Chat Subagent Isolation & Global Sidebar Dashboard — Design Spec

**Date:** 2026-12-10
**Status:** Approved

## Intent & Why

Currently, `agent-mesh` stores all live subagent runs in a single global `~/.agent-mesh/state/active-runs.json` without any chat/session ownership. As a result, when multiple chats run concurrently, every chat's monitor tool (`mesh_monitor`), inline card, side pane, and log viewer (`mesh_app_run_log`) expose subagents and logs from *other* chats — causing cross-chat noise, wrong-chat context attachment via "Attach to chat", and concurrent state-file overwrite races.

Each chat must only see and access its **own** subagents and logs across all supported harnesses (Antigravity, Claude Code, Codex CLI, OpenCode), while keeping the global left-sidebar panel in Antigravity as an operator dashboard across all chats with chat filtering/grouping.

## Goals, Non-Goals, and Anti-Goals

### Goals
- **Strict per-chat isolation on the server:** Every chat-scoped tool (`mesh_monitor`, `mesh_app_snapshot` in chat mode, `mesh_app_run_log` in chat mode, `mesh_app_apply_preset` in chat mode) returns only runs belonging to that chat and rejects foreign `runId` log/focus requests.
- **Platform-enforced `chatId` across all 4 harnesses:** Pre-tool hooks automatically inject and enforce the real session/conversation ID on `mesh_research`, `mesh_delegate`, and `mesh_monitor` calls in Antigravity, Claude Code, Codex CLI, and OpenCode — so models cannot forget `chatId` or spoof another chat's `chatId`.
- **Per-chat state storage:** Persist each chat's runs in its own file under `~/.agent-mesh/state/chats/` so parallel chats cannot clobber each other's run state or evict each other's run history.
- **Global sidebar dashboard:** Keep the Antigravity left-sidebar `global` entrypoint as a multi-chat dashboard (hidden from models) with a chat filter dropdown and per-chat grouping/badges.
- **Local web UI compatibility:** Keep `agent-mesh ui` (`src/web/server.ts`) working as a global local dashboard showing runs across all chats.

### Non-Goals
- Multi-user OS-level authentication or cryptographic signing between local processes on the same machine.
- Migrating or backfilling historical pre-change runs into specific chats (legacy unscoped runs remain visible only in the Global sidebar dashboard and local Web UI under "Unassigned / CLI").
- Changing OpenCode's native `task` subagent isolation (already natively scoped per OpenCode session).

### Anti-Goals
- **Never fall back to "most recent chat" or `cwd`-based guessing** when `chatId` is missing in a chat view — multiple chats routinely share the same workspace `cwd` and run concurrently; guessing would leak runs across chats.
- **Never show an "All chats" toggle inside a chat's inline card or side pane.**
- **Never add LLM latency to `PreToolUse` hooks** — pre-tool hooks must be 100% deterministic, synchronous, and sub-50ms.

## Constraints

- **Antigravity MCP App surfaces:**
  - Inline views and `aux_pane` (side pane) belong to a conversation (`caps.updateModelContext === true`).
  - `global` sidebar view has no conversation (`caps.updateModelContext === false`, `caps.message === false`).
  - Manual side-pane launch from `+` calls `mesh_monitor({})` with empty arguments; Antigravity's documented `hostContext` does not include `conversationId`.
- **Strict hook output contracts:**
  - Antigravity `PreInvocation` and `PreToolUse` use strict protojson schemas (unknown top-level keys cause deserialization failure and fail-open).
  - Claude Code and Codex CLI `PreToolUse` use `hookSpecificOutput` (`hookEventName: "PreToolUse"`, `permissionDecision: "allow"`, `updatedInput`).
  - OpenCode plugins mutate `output.args` synchronously in `"tool.execute.before"` using `input.sessionID`.
  - All hooks must fail open on unexpected errors so host agents are never broken, and must bail out when `AGENT_MESH_SUBAGENT === "1"` or `AGENT_MESH_DISABLE_HOOKS === "1"`.
- **Single-file MCP App bundle:** `src/mcp/app/subagents-app.ts` builds to a single self-contained HTML file (`dist/mcp-app/subagents.html`) via `bun run build:mcp-app`, respecting default CSP (`default-src 'none'`).

## Approaches Considered

1. **Approach 1 (Selected): Hook-enforced `chatId` via `PreToolUse` across all 4 harnesses + per-chat state files + dedicated hidden `global` dashboard tool.**
   - *Pros:* True enforcement (models cannot omit or spoof `chatId`), eliminates concurrent write races on `active-runs.json`, clean separation between chat-locked panes and the global sidebar dashboard.
   - *Trade-offs:* Touches all 4 harness installers/hooks; requires verifying two Antigravity runtime details (see Open Verification Checks below), both with clean fallbacks.
2. **Approach 2 (Rejected): Prompt/PreInvocation-driven `chatId` only + single `active-runs.json`.**
   - *Pros:* Smaller hook diff.
   - *Trade-offs:* Relies on LLM compliance ("honor system"); forgotten `chatId` drops runs into unscoped limbo, spoofed/confused `chatId` leaks another chat's runs, and concurrent chats still race on `active-runs.json`.

## Architecture & Design

### 1. Data Model & Per-Chat Storage (`src/types.ts`, `src/paths.ts`, `src/runs.ts`)

- **`LiveRunRecord`** (`src/types.ts`):
  - Add optional `chatId?: string` (the host's raw conversation/session ID, e.g., Antigravity UUID, Claude UUID, Codex `thr_...`, OpenCode `ses_...`).
  - Add optional `harness?: HookHarness` (inferred or passed when known; optional metadata only).
- **Paths (`src/paths.ts`):**
  - Add `chatRunsDir(): string` → `join(meshHome(), "state", "chats")`.
  - Keep `activeRunsPath()` → `join(meshHome(), "state", "active-runs.json")` for unscoped/CLI runs and legacy reads.
- **Storage layout (`src/runs.ts`):**
  - Deterministic, traversal-safe filename for a `chatId`: `chatRunsFilePath(chatId, chatsDir)` = `<chatsDir>/<sanitizedPrefix>-<sha256_12>.json` (e.g. `2ab9148b-a1b2c3d4e5f6.json`). Using a hash suffix guarantees zero collisions and zero path traversal regardless of characters in `chatId`.
  - `LiveRunsStoreOptions` keeps `runsPath?: string; logsDir?: string;` and adds `chatsDir?: string` (defaulting to `chatRunsDir()`, or if a test passes a custom `runsPath` without `chatsDir`, deriving `join(dirname(runsPath), "chats")` so isolated test temp dirs stay completely isolated without touching `~/.agent-mesh`).
  - Limits:
    - `MAX_RUNS_PER_CHAT = 30` (per chat file)
    - `MAX_STORED_CHATS = 40` (prune oldest inactive chat files by mtime; never delete a chat file containing a `running` run)
    - `MAX_STORED_LOGS = 200` (increased from 30 so active chats do not delete each other's log files)
  - Store APIs:
    - `createLiveRun(input, opts)`: writes into `chatRunsFilePath(input.chatId)` when `input.chatId` is non-empty, else `runsPath`.
    - `updateLiveRun(id, patch, opts)` / `appendLiveRunChunk(id, chunk, stream, opts)` / `finishLiveRun(id, outcome, opts)`: accept optional `chatId` in `opts` for direct O(1) file lookup; if `chatId` is omitted, locate the run across `chatsDir` and `runsPath` (preserving backward compatibility with existing callers/tests).
    - `listLiveRuns(opts)`:
      - When `opts?.chatId` is provided: reads ONLY that chat's file, normalizes stale `running` entries, filters strictly to `r.chatId === opts.chatId`, returns sorted by `startedAt` desc.
      - When `opts?.scope === "chat"` and `opts?.chatId` is empty/missing: **fail closed**, returns `[]`.
      - When unscoped / `opts?.scope === "global"` (used by `mesh_global_monitor` and `src/web/server.ts`): reads all chat files in `chatsDir` + legacy `active-runs.json`, normalizes stale runs, merges and sorts by `startedAt` desc.
    - `findLiveRun(id, opts)`:
      - If `opts?.scope === "chat"`: requires non-empty `opts.chatId`, reads ONLY that chat's file, and returns the record only if `r.id === id && r.chatId === opts.chatId`; otherwise `null`.
      - If `opts?.scope === "global"` (or omitted for internal use): searches `chatsDir` and `runsPath`.
    - `summarizeChats(runs)`: groups global runs into `ChatSummary[]`:
      ```ts
      export interface ChatSummary {
        chatId: string | null; // null represents legacy/CLI unscoped runs
        label: string;         // e.g. "agent-mesh · 2ab9148b" or "Unassigned / CLI"
        cwd?: string;
        runningCount: number;
        totalCount: number;
        lastActivityAt: string;
        latestTask?: string;
      }
      ```
      Sorted by: chats with `runningCount > 0` first, then `lastActivityAt` descending.
    - `readRunLog(id, opts)`: remains low-level file reader, plus add `readScopedRunLog(id, opts: LiveRunsStoreOptions & { scope: "chat" | "global"; chatId?: string })`:
      - In `scope: "chat"`: calls `findLiveRun(id, { ...opts, scope: "chat", chatId })`; if not found, returns `{ allowed: false, error: "Run not found in this chat." }` without touching disk logs.
      - In `scope: "global"`: reads log for `id` directly.

### 2. Runner Propagation (`src/runners/index.ts`)

- Add `chatId?: string` (and optional `harness?: HookHarness`) to `executeWithFallback` options.
- Pass `chatId` to `createLiveRun`, `updateLiveRun`, `appendLiveRunChunk`, and `finishLiveRun`.
- Return `chatId` (when set) in `ExecuteResult` so MCP tools can include it in `structuredContent`.

### 3. MCP Server Tools & Strict Scoping (`src/mcp/server.ts`)

- **Host-provided metadata extraction:** Helper `extractChatIdFromExtra(extra)` inspects `extra?._meta` for standard/Antigravity conversation ID keys (`conversationId`, `com.google.antigravity/conversationId`, `sessionId`) as a defensive priority source if a host ever provides it natively. Effective `chatId = extractChatIdFromExtra(extra) ?? normalizeChatId(args.chatId)`.
- **`mesh_research` & `mesh_delegate`:**
  - Add optional `chatId: z.string().optional()` to `inputSchema`.
  - Pass `chatId` to `executeWithFallback` and post-worktree `updateLiveRun`.
  - Include `chatId` in `structuredContent` (alongside `runId`) so the inline MCP App card immediately binds to `chatId` on `ontoolinput` / `ontoolresult`.
- **`mesh_monitor` (Chat-scoped monitor + `aux_pane` entrypoint ONLY):**
  - Remove `{ type: "global", title: "Agent Mesh" }` from `MONITOR_PANE_META` — keep only `{ type: "aux_pane", title: "Agent Mesh" }`.
  - Add `chatId: z.string().optional()` to `inputSchema`.
  - Always executes with `scope: "chat"`:
    - If `effectiveChatId` is missing: returns `{ scope: "chat", chatId: null, needsChatId: true, runs: [], activePreset, presets }` and text instructing the caller to pass `chatId`. Never returns other chats' runs.
    - If `effectiveChatId` is present: returns only runs for `effectiveChatId`. If `runId` is specified, sets `focusedRunId` only if `runId` belongs to `effectiveChatId` (otherwise ignores `focusedRunId` and notes it is not in this chat).
- **`mesh_global_monitor` (Global left-sidebar dashboard ONLY):**
  - Registered with:
    ```ts
    _meta: {
      ui: { resourceUri: SUBAGENTS_APP_URI, visibility: ["app"] },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "global", title: "Agent Mesh" }],
      },
    }
    ```
  - Hidden from models (`visibility: ["app"]`).
  - Accepts optional `{ chatId?: string, runId?: string }`.
  - Returns `scope: "global"` snapshot: `{ scope: "global", runs, chats, selectedChatId: chatId ?? null, activePreset, presets, focusedRunId? }`.
- **App-only tools (`APP_ONLY_META`):**
  - `mesh_app_snapshot({ scope?: "chat" | "global", chatId?: string })`:
    - Default `scope = "chat"`.
    - `scope === "chat"`: strict per-chat snapshot (fail-closed if `chatId` missing).
    - `scope === "global"`: returns all chats in `chats[]`, and `runs` filtered by optional `chatId` (or `"__unassigned__"` for legacy/CLI runs, or all runs when omitted).
  - `mesh_app_run_log({ runId: string, scope?: "chat" | "global", chatId?: string })`:
    - Default `scope = "chat"`.
    - Uses `readScopedRunLog` — rejects foreign `runId` in chat mode with `isError: true`.
  - `mesh_app_apply_preset({ preset: string, scope?: "chat" | "global", chatId?: string })`:
    - Applies preset and returns a snapshot using the same `{ scope, chatId }` (default `scope: "chat"`, preventing cross-chat leakage on preset change).
  - *Cross-harness protection for `visibility: ["app"]` tools:* Non-MCP-App hosts (Claude Code, Codex CLI, OpenCode) do not hide `visibility: ["app"]` tools from `tools/list`. Therefore, all 4 harnesses' `PreToolUse` / `tool.execute.before` hooks explicitly **deny** any model invocation of `mesh_global_monitor` or `mesh_app_*` (see Section 4). In Antigravity, MCP App iframe calls (`app.callServerTool`) and sidebar entrypoint launches bypass model `PreToolUse`, so UI functionality is unaffected.

### 4. Cross-Harness Hooks & Enforcement (`src/hooks.ts`, `src/cli.ts`, `src/installer.ts`, `adapters/`)

All 4 harnesses get **two layers**: (1) prompt-time hint with the chat's `chatId` embedded inside non-null routing directives, and (2) deterministic pre-tool enforcement injecting/clamping `chatId` on `mesh_research`, `mesh_delegate`, and `mesh_monitor` — plus blocking model access to `mesh_global_monitor` and `mesh_app_*`.

**Prompt-time hook behavior (Layer 1 — builder call):**
- Skipped/opt-out turns (`< 6` chars, explicit opt-out, judge `intent: "skip"`, Antigravity `invocationNum > 0`) stay silent (`{}`) to avoid polluting casual turns and preserve existing skip-turn tests.
- Whenever a non-null routing directive IS emitted (`PreInvocation` / `UserPromptSubmit` / OpenCode `system.transform`), include `chatId=<id>` in the directive.
- Additionally, `AGENTS.md` instructs models (especially Antigravity, which already exposes `Conversation ID` in `<user_information>`) to pass `chatId` on every `mesh_research`, `mesh_delegate`, and `mesh_monitor` call. Even if a turn was skipped by Layer 1, Layer 2 (`PreToolUse`) unconditionally enforces `chatId`.

| Harness | Prompt-time hook | Pre-tool enforcement hook | Host ID field | Tool matcher |
| --- | --- | --- | --- | --- |
| **Antigravity** | `PreInvocation` (`invocationNum === 0`) includes `chatId=<conversationId>` in directive | `PreToolUse` grouped entry (`{ matcher, hooks }`) running `agent-mesh hook antigravity pre-tool` | `payload.conversationId` | `call_mcp_tool\|.*mesh_(research\|delegate\|monitor\|global_monitor\|app_.*)` |
| **Claude Code** | `UserPromptSubmit` includes `chatId=<session_id>` in `additionalContext` | `PreToolUse` running `agent-mesh hook claude pre-tool` | `payload.session_id` | `.*mesh_(research\|delegate\|monitor\|global_monitor\|app_.*)` |
| **Codex CLI** | `UserPromptSubmit` includes `chatId=<session_id>` in `additionalContext` | `PreToolUse` running `agent-mesh hook codex pre-tool` | `payload.session_id` | `.*mesh_(research\|delegate\|monitor\|global_monitor\|app_.*)` |
| **OpenCode** | `experimental.chat.system.transform` passes `sessionID` into `agent-mesh hook opencode` | In-process plugin hook `"tool.execute.before"` mutating `output.args.chatId = input.sessionID` (or throwing on blocked tools) | `input.sessionID` | `/(?:^\|[:_/.])mesh_(research\|delegate\|monitor\|global_monitor\|app_[a-z_]+)$/` |

**Exact wire contracts for `PreToolUse` (deterministic, 0ms judge-free path):**

1. **Antigravity (`hooks.json` + stdin/stdout — strict camelCase protojson):**
   - Registration in `hooks.json` (grouped `{ matcher, hooks }` wrapper per Antigravity Hooks spec):
     ```json
     {
       "agent-mesh-router": {
         "PreInvocation": [
           { "type": "command", "command": "<bin> hook antigravity", "timeout": 15 }
         ],
         "PreToolUse": [
           {
             "matcher": "call_mcp_tool|.*mesh_(research|delegate|monitor|global_monitor|app_.*)",
             "hooks": [
               { "type": "command", "command": "<bin> hook antigravity pre-tool", "timeout": 5 }
             ]
           }
         ]
       }
     }
     ```
   - Stdin payload: `{ conversationId, hookEventName: "PreToolUse", stepIdx, cwd, toolCall: { id, name, args } }`.
     - For `toolCall.name === "call_mcp_tool"`: inspect `args.ServerName` (match `agent-mesh`, e.g. `agent-mesh_agent-mesh` or `agent-mesh`) and `args.ToolName`. Parse `args.Arguments` whether it arrives as a plain object or JSON string.
     - For eager tool names matching `mesh_*`: inspect `toolCall.name` and `toolCall.args` directly.
   - Blocked tools (`mesh_global_monitor`, `mesh_app_*`):
     ```json
     { "decision": "deny", "reason": "Direct model access to agent-mesh global/app tools is blocked to enforce per-chat isolation." }
     ```
   - Scoped tools (`mesh_research`, `mesh_delegate`, `mesh_monitor`):
     - If `chatId === conversationId`: `{ "decision": "allow" }` (no `overwrite`, avoiding rewrite notices).
     - If `chatId` missing or `!== conversationId`:
       - For `call_mcp_tool`: `{ "decision": "allow", "overwrite": { "Arguments": { "...origArgs", "chatId": "<conversationId>" } } }`.
       - For eager tool call: `{ "decision": "allow", "overwrite": { "chatId": "<conversationId>" } }`.
   - Non-mesh `call_mcp_tool` calls (other MCP servers): `{ "decision": "allow" }` immediately.

2. **Claude Code (`~/.claude/settings.json`) & Codex CLI (`~/.codex/hooks.json`):**
   - Stdin payload: `{ session_id, hook_event_name: "PreToolUse", tool_name, tool_input, cwd }`.
   - Blocked tools (`mesh_global_monitor`, `mesh_app_*`):
     ```json
     {
       "hookSpecificOutput": {
         "hookEventName": "PreToolUse",
         "permissionDecision": "deny",
         "permissionDecisionReason": "Direct model access to agent-mesh global/app tools is blocked to enforce per-chat isolation."
       }
     }
     ```
   - Scoped tools (`mesh_research`, `mesh_delegate`, `mesh_monitor`):
     - If `tool_input.chatId === session_id`: `{}` (clean pass-through).
     - If missing or `!== session_id`:
       ```json
       {
         "hookSpecificOutput": {
           "hookEventName": "PreToolUse",
           "permissionDecision": "allow",
           "updatedInput": { "...tool_input", "chatId": "<session_id>" }
         }
       }
       ```

3. **OpenCode (`~/.config/opencode/plugins/agent-mesh-hook.js`):**
   - `"tool.execute.before": async (input, output) => { ... }` (zero subprocess overhead):
     - If `input.tool` matches `mesh_global_monitor` or `mesh_app_*`: `throw new Error("Direct model access to agent-mesh global/app tools is blocked to enforce per-chat isolation.")`.
     - If `input.tool` matches `mesh_research`, `mesh_delegate`, or `mesh_monitor` and `input.sessionID` is a non-empty string: ensure `output.args` is an object and set `output.args.chatId = input.sessionID`.

- **Fail-open & Subagent guards:** All pre-tool hooks bail out cleanly (`{}`) if `AGENT_MESH_SUBAGENT === "1"`, `AGENT_MESH_DISABLE_HOOKS === "1"`, or `conversationId`/`session_id`/`sessionID` is missing on scoped tools.
- **Rules & Docs update:** Update `adapters/antigravity/rules/AGENTS.md` and `adapters/antigravity/skills/agent-mesh/SKILL.md` (and OpenCode bridge docs) to document passing `chatId` (and re-run installer during verification so `~/.gemini/config/plugins/agent-mesh/hooks.json`, `~/.claude/settings.json`, `~/.codex/hooks.json`, and `~/.config/opencode/plugins/agent-mesh-hook.js` stay in sync).

### 5. MCP App UI (`src/mcp/app/subagents-app.ts`)

- **Surface & Scope detection:**
  - Track `state.scope: "chat" | "global"`, `state.chatId: string | null`, `state.selectedChatFilter: string | null` (global only), `state.chats: ChatSummary[]`, `state.needsChatId: boolean`, `state.canSendMessage: boolean`.
  - On `init()`: check `caps = app.getHostCapabilities()`. Set `state.canUpdateContext = Boolean(caps?.updateModelContext)` and `state.canSendMessage = Boolean(caps?.message)`. When `!state.canUpdateContext && !state.canSendMessage`, default `state.scope = "global"`; otherwise `state.scope = "chat"`.
  - On `ontoolinput`: if `args.chatId` is a non-empty string, lock `state.scope = "chat"` and `state.chatId = args.chatId`.
  - On `ontoolresult`:
    - If `data.scope === "global"`, set `state.scope = "global"`, apply `runs` and `chats`.
    - If `data.scope === "chat"` or `data.chatId` is present, lock `state.scope = "chat"` and `state.chatId = data.chatId ?? state.chatId`, clearing `state.needsChatId` once `state.chatId` is set.
- **Chat View (Inline & Side Pane `aux_pane`):**
  ```text
  ┌──────────────────────────────────────────────────────────┐
  │ Agent Mesh  [1 running]  [antigravity-20 ▾]   [Refresh]  │
  │──────────────────────────────────────────────────────────│
  │ [All] [Running] [Done] [Failed]                          │
  │                                                          │
  │ (Strictly runs for state.chatId; NO "All chats" toggle)  │
  │                                                          │
  │ When opened manually via "+" with no chatId bound yet:   │
  │   "This side pane isn't bound to the current chat yet."  │
  │   [ Bind to this chat ]   (calls app.sendMessage ->      │
  │                            triggers mesh_monitor in chat │
  │                            and pushes result into pane)  │
  └──────────────────────────────────────────────────────────┘
  ```
  - Polls `mesh_app_snapshot({ scope: "chat", chatId: state.chatId })` only when `state.chatId` is non-null (pauses polling and disables `Refresh` while unbound so it never makes pointless empty requests).
  - **Manual `+` binding flow (builder call):** Because Antigravity pushes subsequent `mesh_monitor` tool results into the open `aux_pane` (whereas `mesh_research`/`mesh_delegate` render inline), an unbound `aux_pane` (`state.scope === "chat" && !state.chatId`) displays a **"Bind to this chat"** button (when `state.canSendMessage`) that calls `app.sendMessage` asking the active chat to invoke `mesh_monitor`. Once `mesh_monitor` runs (with `chatId` enforced by `PreToolUse`), Antigravity updates the open `aux_pane` via `ontoolresult` and locks it to `state.chatId`.
  - Loads logs via `mesh_app_run_log({ runId, scope: "chat", chatId: state.chatId })`.
  - Switches preset via `mesh_app_apply_preset({ preset, scope: "chat", chatId: state.chatId })`.
  - Keeps `Attach to chat` button visible (when `state.canUpdateContext`).
- **Global Sidebar View (`global`):**
  ```text
  ┌──────────────────────────────────────────────────────────┐
  │ Agent Mesh  [2 running]  [antigravity-20 ▾]   [Refresh]  │
  │──────────────────────────────────────────────────────────│
  │ [All chats (4) ▾]  [All] [Running] [Done] [Failed]       │
  │   • All chats (12)                                       │
  │   • agent-mesh · 2ab9148b (3 · 1 running)                │
  │   • quota-ui · 9f41c02a (4)                              │
  │   • Unassigned / CLI (5)                                 │
  │                                                          │
  │ Run cards show a compact chat badge when "All chats" is  │
  │ selected. "Attach to chat" is hidden in global mode.     │
  └──────────────────────────────────────────────────────────┘
  ```
  - Polls `mesh_app_snapshot({ scope: "global", ...(selectedChatFilter ? { chatId: selectedChatFilter } : {}) })`.
  - Loads logs via `mesh_app_run_log({ runId, scope: "global" })`.
  - Switches preset via `mesh_app_apply_preset({ preset, scope: "global", ...(selectedChatFilter ? { chatId: selectedChatFilter } : {}) })`.

## Open Verification Checks (During Implementation)

1. **Antigravity `visibility: ["app"]` on `global` entrypoint:** Verify after building and refreshing the `agent-mesh` MCP server that the left sidebar still lists "Agent Mesh" via `mesh_global_monitor`. *Fallback if Antigravity ignores `visibility: ["app"]` for `global` entrypoints:* omit `visibility: ["app"]` on `mesh_global_monitor` and rely on the `PreToolUse` deny rule so chat models still cannot invoke it.
2. **Antigravity `PreToolUse` `overwrite` on `call_mcp_tool`:** Verify that `overwrite: { Arguments: { ...origArgs, chatId } }` cleanly rewrites nested `Arguments` on `call_mcp_tool` when a model omits `chatId`. (Already verified in Antigravity hook docs that `overwrite` merges top-level keys of `toolCall.args`, and `Arguments` is a top-level key of `call_mcp_tool`.)

## What's Left to the Builder

- Exact CSS styling and layout polish for the chat dropdown and chat badge in `src/mcp/app/subagents-app.ts` (matching existing theme variables and compact density).
- Exact unit/integration test organization across `test/runs.test.ts`, `test/hooks.test.ts`, `test/mcp-app.test.ts`, and `test/installer.test.ts`.
- Updating `adapters/antigravity/hooks.json` in-repo to stay consistent with `installHooks()`.
