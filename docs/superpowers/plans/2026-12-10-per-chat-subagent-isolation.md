# Per-Chat Subagent Isolation & Global Sidebar Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce strict per-chat subagent and log isolation across Antigravity, Claude Code, Codex CLI, and OpenCode, while preserving the Antigravity left-sidebar global panel as a multi-chat dashboard with chat filtering.

**Architecture:** Store runs per chat under `~/.agent-mesh/state/chats/<prefix>-<sha256_12>.json` (keeping legacy `active-runs.json` for CLI/unscoped runs). Enforce `chatId` deterministically in `PreToolUse` / OpenCode `tool.execute.before` across all 4 harnesses (injecting/clamping `chatId` and denying direct model calls to `mesh_global_monitor` and `mesh_app_*`). Split MCP monitor entrypoints into chat-scoped `mesh_monitor` (`aux_pane`, fail-closed without `chatId`) and hidden `mesh_global_monitor` (`global`, `visibility: ["app"]`), and update the MCP App UI to render either a chat-locked view (with a "Bind to this chat" button when opened manually via `+`) or a global multi-chat dashboard.

**Tech Stack:** TypeScript, Bun (`bun test`, `tsc --noEmit`), `@modelcontextprotocol/sdk`, `@modelcontextprotocol/ext-apps`, `zod`.

**Spec:** `docs/superpowers/specs/2026-12-10-per-chat-subagent-isolation-design.md`

## Global Constraints

- Strict fail-closed chat isolation on server: never guess `chatId` from `cwd` or "most recent chat"; never expose an "All chats" toggle inside chat views.
- Antigravity `PreInvocation` and `PreToolUse` outputs must conform strictly to camelCase protojson with no unknown top-level keys.
- All `PreToolUse` hooks must be 100% deterministic (0ms, no LLM judge), bail out when `AGENT_MESH_SUBAGENT === "1"` or `AGENT_MESH_DISABLE_HOOKS === "1"`, and fail open on unexpected errors.
- Skip/opt-out prompt turns (`< 6` chars, opt-out phrase, judge `intent: "skip"`, Antigravity `invocationNum > 0`) stay silent (`{}`).
- MCP App UI must bundle to a single self-contained HTML file at `dist/mcp-app/subagents.html` via `bun run build:mcp-app` under `default-src 'none'` CSP.
- Local web dashboard (`src/web/server.ts`) calling `listLiveRuns()` with no scope must continue returning all runs across all chats plus legacy `active-runs.json`.

## Review Focus

- **Path-traversal / special characters in `chatId`** (e.g. `"../../etc/passwd"`, `"chat/a:b?c"`): `chatRunsFilePath` must confine all files inside `chatsDir` with zero collisions or directory escapes. (Pinned in Task 1)
- **Active-chat protection during pruning & per-chat stale recovery:** pruning chat files above `MAX_STORED_CHATS` must never delete a chat file with an active `running` run, and stale `running` runs (>30 min) inside chat files must still auto-recover to `failed`. (Pinned in Task 1)
- **Cross-chat smuggling on `mesh_monitor`, `mesh_app_run_log`, and `mesh_app_apply_preset`:** passing Chat B's `runId` or calling `mesh_app_apply_preset` in Chat A must never return or focus Chat B's run or log. (Pinned in Task 2)
- **Non-mesh `call_mcp_tool` pass-through & stringified/missing `Arguments` in Antigravity `PreToolUse`:** unrelated MCP server calls must pass through with `{ decision: "allow" }` and no `overwrite`; `agent-mesh` calls with missing or JSON-stringified `Arguments` must still inject `chatId` cleanly. (Pinned in Task 3)
- **Idempotent hook installation across repeated runs:** running `installHooks()` twice on `~/.claude/settings.json` and `~/.codex/hooks.json` must preserve unrelated user hooks and never duplicate `PreToolUse` or `UserPromptSubmit` entries. (Pinned in Task 4)

---

### Task 1: Per-Chat Live Run Store, Chat Summarization & Runner Propagation

**Files:**
- Modify: `src/types.ts:262-288`
- Modify: `src/paths.ts:21-32`
- Modify: `src/runs.ts:1-394`
- Modify: `src/runners/index.ts:40-85,155-345`
- Test: `test/runs.test.ts`

**Interfaces:**
- Consumes: existing `LiveRunRecord`, `RunnerKind`, `RunUsage`, `JudgeSummary`, `ErrorKind`, `activeRunsPath()`, `runLogsDir()`.
- Produces:
  - `LiveRunRecord` extended with `chatId?: string` and `harness?: "antigravity" | "claude" | "codex" | "opencode"`.
  - `ChatSummary` interface in `src/types.ts`: `{ chatId: string | null; label: string; cwd?: string; runningCount: number; totalCount: number; lastActivityAt: string; latestTask?: string }`.
  - `chatRunsDir(): string` in `src/paths.ts` (`join(meshHome(), "state", "chats")`).
  - `LiveRunsStoreOptions` in `src/runs.ts`: `{ runsPath?: string; chatsDir?: string; logsDir?: string; chatId?: string }`.
  - `chatRunsFilePath(chatId: string, chatsDir?: string): string`
  - `listLiveRuns(opts?: LiveRunsStoreOptions & { now?: number; scope?: "chat" | "global" }): LiveRunRecord[]`
  - `findLiveRun(id: string, opts?: LiveRunsStoreOptions & { scope?: "chat" | "global" }): LiveRunRecord | null`
  - `readScopedRunLog(id: string, opts: LiveRunsStoreOptions & { scope: "chat" | "global" }): { allowed: true; log: string | null } | { allowed: false; error: string }`
  - `summarizeChats(runs: LiveRunRecord[]): ChatSummary[]`
  - `executeWithFallback` accepts `chatId?: string` and `harness?: "antigravity" | "claude" | "codex" | "opencode"`, and `ExecuteResult` includes `chatId?: string`.

- [ ] **Step 1: Write failing tests in `test/runs.test.ts`**

Add tests covering:
1. `"isolates runs per chatId in separate chat files and enforces chat-scoped listing, lookup, and log access"`:
   - Create runs for `"chat-alpha"`, `"chat-beta"`, and an unscoped run (`chatId` omitted).
   - `listLiveRuns({ ...store, scope: "chat", chatId: "chat-alpha" })` returns only `chat-alpha`'s run.
   - `listLiveRuns({ ...store, scope: "chat" })` (no `chatId`) returns `[]` (fail-closed).
   - `listLiveRuns({ ...store, scope: "global" })` and unscoped `listLiveRuns(store)` return all 3 runs sorted newest-first.
   - `findLiveRun(beta.id, { ...store, scope: "chat", chatId: "chat-alpha" })` returns `null`.
   - `readScopedRunLog(beta.id, { ...store, scope: "chat", chatId: "chat-alpha" })` returns `{ allowed: false, error: expect.any(String) }`.
   - `readScopedRunLog(alpha.id, { ...store, scope: "chat", chatId: "chat-alpha" })` returns `{ allowed: true, log: expect.stringContaining(...) }`.
   - `readScopedRunLog(beta.id, { ...store, scope: "global" })` returns `{ allowed: true, log: expect.any(String) }`.
   - `summarizeChats(listLiveRuns({ ...store, scope: "global" }))` returns 3 entries (running chats first, unscoped labeled `"Unassigned / CLI"` with `chatId: null`).
2. `"sanitizes traversal/special-character chatIds into safe collision-free filenames inside chatsDir"`:
   - Call `chatRunsFilePath("../../etc/passwd", chatsDir)` and `chatRunsFilePath("chat/a:b?c", chatsDir)` and `chatRunsFilePath("chat_a_b_c", chatsDir)`.
   - Assert every resolved path starts with `chatsDir + sep`, contains no `..`, and `"chat/a:b?c"` vs `"chat_a_b_c"` produce distinct filenames.
3. `"recovers stale running runs inside per-chat files and never prunes chats with active running runs"`:
   - Create a stale run in `"chat-stale"` and call `listLiveRuns({ ...store, scope: "chat", chatId: "chat-stale", now: Date.now() + 31 * 60_000 })` → status flips to `"failed"`.
   - Create 1 active `"running"` chat + 45 completed chats (with older mtimes on the running chat via `utimesSync` or by creation order) and verify the active running chat file still exists while total inactive chat files are bounded to `<= 40`.
4. `"propagates chatId through executeWithFallback into per-chat storage and ExecuteResult"`:
   - Call `executeWithFallback({ ..., chatId: "conv-123", runsStore: store, trackLiveRun: true, runTargetFn })`.
   - Assert `res.chatId === "conv-123"`, `listLiveRuns({ ...store, scope: "chat", chatId: "conv-123" })` contains `res.runId`, and `listLiveRuns({ ...store, scope: "chat", chatId: "conv-other" })` is `[]`.

- [ ] **Step 2: Run `bun test test/runs.test.ts` to verify failure**

Run: `bun test test/runs.test.ts`
Expected: FAIL (missing `chatRunsFilePath`, `findLiveRun`, `readScopedRunLog`, `summarizeChats`, and `chatId` filtering).

- [ ] **Step 3: Implement types, paths, per-chat store, and runner propagation**

- In `src/types.ts`: add `chatId?: string` and `harness?: "antigravity" | "claude" | "codex" | "opencode"` to `LiveRunRecord`; export `ChatSummary`.
- In `src/paths.ts`: export `chatRunsDir(): string` returning `join(meshHome(), "state", "chats")`.
- In `src/runs.ts`:
  - Constants: `MAX_RUNS_PER_CHAT = 30`, `MAX_STORED_CHATS = 40`, `MAX_STORED_LOGS = 200`.
  - Resolve `chatsDir`: `opts?.chatsDir ?? (opts?.runsPath ? join(dirname(opts.runsPath), "chats") : chatRunsDir())` so isolated temp `runsPath` in tests stays isolated.
  - Implement `chatRunsFilePath(chatId, chatsDir)` using `sanitizePrefix(chatId)` (max 24 chars `[a-zA-Z0-9_-]`) + `-${sha256(chatId).slice(0, 12)}.json` inside `chatsDir`.
  - Update `createLiveRun`, `updateLiveRun`, `appendLiveRunChunk`, `finishLiveRun`: route to `chatRunsFilePath` when `chatId` is present; when `updateLiveRun`/`appendLiveRunChunk`/`finishLiveRun` is called without `opts.chatId`, scan `runsPath` then `chatsDir/*.json` to find the owning file.
  - Implement `pruneOldChatFiles(chatsDir)` skipping any file containing a run with `status === "running"`, keeping the `MAX_STORED_CHATS` newest inactive files. Update `pruneOldLogs` to retain `MAX_STORED_LOGS`.
  - Update `listLiveRuns`: fail-closed (`[]`) when `scope === "chat"` and `!chatId`; read only that chat's file (and assert `r.chatId === chatId`) when `chatId` is set; merge `chatsDir/*.json` + `runsPath` sorted by `startedAt` desc when unscoped or `scope === "global"`. Normalize stale runs per file.
  - Implement `findLiveRun`, `readScopedRunLog`, and `summarizeChats`.
- In `src/runners/index.ts`: thread `chatId` and `harness` into `createLiveRun`, `updateLiveRun`, `appendLiveRunChunk`, `finishLiveRun`, and return `chatId` on `ExecuteResult`.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test test/runs.test.ts test/web-server.test.ts && bun run typecheck`
Expected: PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/paths.ts src/runs.ts src/runners/index.ts test/runs.test.ts
git commit -m "feat(runs): store live subagent runs per chat with scoped access"
```

---

### Task 2: Scoped MCP Server Tools & Global Sidebar Dashboard Tool

**Files:**
- Modify: `src/mcp/server.ts:68-145,239-550`
- Test: `test/mcp-app.test.ts`

**Interfaces:**
- Consumes: `listLiveRuns`, `findLiveRun`, `readScopedRunLog`, `summarizeChats`, `LiveRunsStoreOptions` from Task 1; `executeWithFallback` `chatId` option from Task 1.
- Produces:
  - `createAgentMeshServer(opts?: { runsStore?: LiveRunsStoreOptions }): McpServer` (optional store injection for clean isolated unit tests, defaulting to standard paths).
  - `mesh_research` & `mesh_delegate` accept optional `chatId?: string`, resolve `effectiveChatId = extractChatIdFromExtra(extra) ?? normalizeChatId(chatId)`, pass it to `executeWithFallback` + post-worktree `updateLiveRun`, and include `chatId` in `structuredContent`.
  - `mesh_monitor`: `aux_pane`-only entrypoint (`[{ type: "aux_pane", title: "Agent Mesh" }]`), accepts `{ runId?: string, chatId?: string }`, strictly `scope: "chat"` (fail-closed `{ scope: "chat", chatId: null, needsChatId: true, runs: [], activePreset, presets }` when `effectiveChatId` is missing; rejects/ignores foreign `runId`).
  - `mesh_global_monitor`: `global`-only entrypoint (`[{ type: "global", title: "Agent Mesh" }]`) with `visibility: ["app"]` and `resourceUri: SUBAGENTS_APP_URI`, accepts `{ chatId?: string, runId?: string }`, returns `{ scope: "global", runs, chats, selectedChatId, activePreset, presets, focusedRunId? }`.
  - `mesh_app_snapshot({ scope?: "chat" | "global", chatId?: string })`: defaults to `scope: "chat"` (fail-closed without `chatId`); in `scope: "global"`, returns full `chats[]` and optionally filters `runs` by `chatId` (with `"__unassigned__"` matching `r.chatId == null`).
  - `mesh_app_run_log({ runId: string, scope?: "chat" | "global", chatId?: string })`: defaults to `scope: "chat"`; uses `readScopedRunLog`, returns `isError: true` when foreign/unscoped in chat mode.
  - `mesh_app_apply_preset({ preset: string, scope?: "chat" | "global", chatId?: string })`: defaults to `scope: "chat"`; returns a snapshot scoped to `{ scope, chatId }` (never leaks other chats).

- [ ] **Step 1: Write failing tests in `test/mcp-app.test.ts`**

Update the existing entrypoint assertion and add tests invoking registered tool handlers against an isolated temp `runsStore`:
1. Entrypoints & metadata:
   - `mesh_monitor` has `ui.resourceUri === SUBAGENTS_APP_URI` and `entrypoints === [{ type: "aux_pane", title: "Agent Mesh" }]` (NO `global` entrypoint).
   - `mesh_global_monitor` has `ui.resourceUri === SUBAGENTS_APP_URI`, `ui.visibility === ["app"]`, and `entrypoints === [{ type: "global", title: "Agent Mesh" }]`.
   - `mesh_app_snapshot`, `mesh_app_run_log`, `mesh_app_apply_preset` have `ui.visibility === ["app"]`.
2. Chat isolation on `mesh_monitor`:
   - Seed runs for `"chat-a"` and `"chat-b"`.
   - `mesh_monitor({})` (no `chatId`) returns `structuredContent.runs === []`, `scope === "chat"`, `needsChatId === true`.
   - `mesh_monitor({ chatId: "chat-a" })` returns only `"chat-a"`'s run.
   - `mesh_monitor({ chatId: "chat-a", runId: chatBRun.id })` returns only `"chat-a"`'s runs and `focusedRunId` is `undefined`.
   - `mesh_monitor({}, { _meta: { conversationId: "chat-a" } })` resolves `chatId` from `extra._meta` and returns `"chat-a"`'s run.
3. Global dashboard & `mesh_app_*` enforcement:
   - `mesh_global_monitor({})` returns `scope === "global"`, both runs, and `chats` with 2 chat summaries.
   - `mesh_app_snapshot({})` defaults to `scope: "chat"` and fails closed (`runs === []`).
   - `mesh_app_snapshot({ scope: "global", chatId: "chat-b" })` returns only `"chat-b"`'s run in `runs`, while `chats` still lists all chats for the dropdown.
   - `mesh_app_run_log({ runId: chatBRun.id, scope: "chat", chatId: "chat-a" })` returns `isError: true`.
   - `mesh_app_run_log({ runId: chatBRun.id })` (missing `chatId`, default `scope: "chat"`) returns `isError: true`.
   - `mesh_app_run_log({ runId: chatBRun.id, scope: "global" })` succeeds and returns log content.
   - `mesh_app_apply_preset({ preset: "antigravity-20", scope: "chat", chatId: "chat-a" })` (with isolated profiles or verifying `structuredContent.runs` only contains `"chat-a"`'s runs — mock or isolated `AGENT_MESH_HOME` in temp dir so real `~/.agent-mesh/profiles.json` is never touched!).

- [ ] **Step 2: Run `bun test test/mcp-app.test.ts` to verify failure**

Run: `bun test test/mcp-app.test.ts`
Expected: FAIL (`mesh_global_monitor` undefined, `mesh_monitor` still has `global` entrypoint and returns all runs).

- [ ] **Step 3: Implement scoped MCP server tools in `src/mcp/server.ts`**

- Split `MONITOR_PANE_META` into:
  - `MONITOR_PANE_META` (`aux_pane` only)
  - `GLOBAL_MONITOR_META` (`resourceUri: SUBAGENTS_APP_URI`, `visibility: ["app"]`, `entrypoints: [{ type: "global", title: "Agent Mesh" }]`)
- Add `extractChatIdFromExtra(extra: unknown): string | undefined` checking `_meta.conversationId`, `_meta["com.google.antigravity/conversationId"]`, `_meta.sessionId`.
- Implement `buildChatMonitorSnapshot(chatId, focusedRunId, runsStore)` (fail-closed when `!chatId`; verifies `focusedRunId` belongs to `chatId`) and `buildGlobalMonitorSnapshot(selectedChatId, focusedRunId, runsStore)` (computes `chats = summarizeChats(allRuns)`, supports `selectedChatId === "__unassigned__"` for `r.chatId == null`).
- Wire `chatId` into `mesh_research`, `mesh_delegate` (including post-worktree `updateLiveRun`), `mesh_monitor`, `mesh_global_monitor`, `mesh_app_snapshot`, `mesh_app_run_log`, and `mesh_app_apply_preset`.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test test/mcp-app.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/mcp/server.ts test/mcp-app.test.ts
git commit -m "feat(mcp): enforce per-chat isolation and add hidden global monitor tool"
```

---

### Task 3: Cross-Harness `PreToolUse` Enforcement & Prompt `chatId` Hints

**Files:**
- Modify: `src/hooks.ts:56-85,320-501`
- Modify: `src/cli.ts:260-290`
- Test: `test/hooks.test.ts`

**Interfaces:**
- Consumes: `HookHarness` (`"antigravity" | "claude" | "codex" | "opencode"`), `evaluateHookPayloadAsync` in `src/hooks.ts`.
- Produces:
  - `extractChatIdFromPayload(harness: HookHarness, payload: Record<string, unknown>): string | undefined` in `src/hooks.ts`.
  - `evaluatePreToolUseHook(harness: HookHarness, rawPayload: unknown, opts?: { env?: Record<string, string | undefined> }): Record<string, unknown>` in `src/hooks.ts` (synchronous, deterministic, 0ms).
  - CLI command `agent-mesh hook <harness> pre-tool` handled in `cmdHook(argv)` in `src/cli.ts` (also auto-routes to `evaluatePreToolUseHook` if `payload.hookEventName === "PreToolUse"` or `payload.hook_event_name === "PreToolUse"`).
  - Prompt-time directives from `evaluateHookPayloadAsync` append ` [chatId=<id>]` (or `Pass chatId: "<id>"` note) ONLY when a non-null directive is emitted AND host chat ID is present; skipped turns continue returning `{}`.

- [ ] **Step 1: Write failing tests in `test/hooks.test.ts`**

Add tests covering:
1. Antigravity `PreToolUse`:
   - `call_mcp_tool` to `agent-mesh_agent-mesh` / `mesh_research` with missing `chatId` → `{ decision: "allow", overwrite: { Arguments: { cwd: "/repo", query: "x", chatId: "conv-1" } } }`.
   - `call_mcp_tool` with spoofed `chatId: "conv-other"` → overwrites `Arguments.chatId` to `"conv-1"`.
   - `call_mcp_tool` with matching `chatId: "conv-1"` → `{ decision: "allow" }` (NO `overwrite` key).
   - `call_mcp_tool` with JSON-stringified `Arguments` or missing `Arguments` → still injects `chatId: "conv-1"` cleanly.
   - `call_mcp_tool` to another MCP server (`ServerName: "github"`) → `{ decision: "allow" }` (NO `overwrite`).
   - Eager tool call `toolCall: { name: "mesh_monitor", args: {} }` → `{ decision: "allow", overwrite: { chatId: "conv-1" } }`.
   - Blocked tool `mesh_global_monitor` or `mesh_app_snapshot` (via `call_mcp_tool` or eager) → `{ decision: "deny", reason: expect.stringContaining("per-chat isolation") }`.
2. Claude Code & Codex CLI `PreToolUse`:
   - `tool_name: "mcp__agent-mesh__mesh_delegate"`, `session_id: "sess-42"`, `tool_input: { cwd: "/repo", task: "x" }` → `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { cwd: "/repo", task: "x", chatId: "sess-42" } } }`.
   - Spoofed `chatId: "sess-other"` → clamped to `"sess-42"`.
   - Matching `chatId: "sess-42"` → `{}` (pass-through).
   - `mcp__agent-mesh__mesh_app_run_log` or `mcp__agent-mesh__mesh_global_monitor` → `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("per-chat isolation") } }`.
3. Subagent & disable guards:
   - `AGENT_MESH_SUBAGENT=1` or `AGENT_MESH_DISABLE_HOOKS=1` returns `{}` for `evaluatePreToolUseHook`.
4. Prompt-time `chatId` hint:
   - Non-skip `evaluateHookPayloadAsync("antigravity", { conversationId: "conv-9", lastUserInput: "Refactor auth module", invocationNum: 0, ... })` includes `conv-9` in the injected system message.
   - Non-skip `evaluateHookPayloadAsync("claude", { session_id: "sess-9", prompt: "Refactor auth module", ... })` includes `sess-9` in `additionalContext`.
   - Skip turn (`"ok"` or `"no mesh"`) STILL returns `{}`.

- [ ] **Step 2: Run `bun test test/hooks.test.ts` to verify failure**

Run: `bun test test/hooks.test.ts`
Expected: FAIL (`evaluatePreToolUseHook` not exported).

- [ ] **Step 3: Implement `extractChatIdFromPayload`, `evaluatePreToolUseHook`, prompt hint, and CLI dispatch**

- In `src/hooks.ts`:
  - Export `extractChatIdFromPayload(harness, payload)` reading `conversationId` (Antigravity), `session_id` (Claude/Codex), `sessionID` (OpenCode), with clean trimmed string validation.
  - Export `evaluatePreToolUseHook(harness, rawPayload, opts)`:
    - Classify target tool base name: scoped (`mesh_research`, `mesh_delegate`, `mesh_monitor`) vs blocked (`mesh_global_monitor`, `mesh_app_snapshot`, `mesh_app_run_log`, `mesh_app_apply_preset`, or any `^mesh_app_`).
    - Implement exact wire contracts for Antigravity (`call_mcp_tool` + eager), Claude Code, and Codex CLI per Spec Section 4.
    - Never invoke `loadProfiles` or any LLM judge.
  - In `evaluateHookPayloadAsync`: when `advice.directive` is non-null and `extractChatIdFromPayload` returns a `chatId`, append ` Pass \`chatId: "${chatId}"\` on mesh_* tool calls.` (keep skip turns returning `{}`).
- In `src/cli.ts`: in `cmdHook(argv)`, check `argv[1] === "pre-tool"` (or `payload.hookEventName === "PreToolUse"` / `payload.hook_event_name === "PreToolUse"`) and dispatch synchronously to `evaluatePreToolUseHook(harness, payload)`.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test test/hooks.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hooks.ts src/cli.ts test/hooks.test.ts
git commit -m "feat(hooks): add deterministic PreToolUse chatId enforcement across harnesses"
```

---

### Task 4: Cross-Harness Hook Installer, OpenCode Plugin & Adapter Docs

**Files:**
- Modify: `src/installer.ts:152-345`
- Modify: `adapters/antigravity/hooks.json`
- Modify: `adapters/antigravity/rules/AGENTS.md`
- Modify: `adapters/antigravity/skills/agent-mesh/SKILL.md`
- Modify: `adapters/opencode/AGENTS.mesh-bridge.md`
- Test: `test/installer.test.ts`

**Interfaces:**
- Consumes: `agent-mesh hook <harness> pre-tool` CLI contract from Task 3.
- Produces:
  - `installHooks()` writes:
    - Antigravity `hooks.json`: `PreInvocation` + grouped `PreToolUse` (`matcher: "call_mcp_tool|.*mesh_(research|delegate|monitor|global_monitor|app_.*)"`, `command: "<bin> hook antigravity pre-tool"`, `timeout: 5`).
    - Codex `~/.codex/hooks.json`: `UserPromptSubmit` + `PreToolUse` (`matcher: ".*mesh_(research|delegate|monitor|global_monitor|app_.*)"`, `command: "<bin> hook codex pre-tool"`, `timeout: 5`).
    - Claude `~/.claude/settings.json`: `UserPromptSubmit` + `PreToolUse` (`matcher: ".*mesh_(research|delegate|monitor|global_monitor|app_.*)"`, `command: "<bin> hook claude pre-tool"`, `timeout: 5`).
    - OpenCode `~/.config/opencode/plugins/agent-mesh-hook.js`: adds `"tool.execute.before"` injecting `output.args.chatId = input.sessionID` for `mesh_research`/`mesh_delegate`/`mesh_monitor` and throwing an Error for `mesh_global_monitor` / `mesh_app_*`.

- [ ] **Step 1: Write failing tests in `test/installer.test.ts`**

Add tests covering:
1. `"installs PreToolUse hooks for Antigravity, Claude Code, Codex CLI, and OpenCode tool.execute.before"`:
   - Run `installHooks({ homeDir: tempHome, binPath: "/tmp/bin/agent-mesh" })`.
   - Assert Antigravity `hooks.json` has `agent-mesh-router.PreToolUse` with grouped `{ matcher, hooks }` calling `hook antigravity pre-tool`.
   - Assert Codex `hooks.json` and Claude `settings.json` each have `hooks.PreToolUse` with matcher covering `mesh_research`, `mesh_delegate`, `mesh_monitor`, `mesh_global_monitor`, `mesh_app_snapshot`, calling `hook codex pre-tool` / `hook claude pre-tool`.
   - Dynamically `import()` the generated OpenCode plugin file (`agent-mesh-hook.js`), invoke its `"tool.execute.before"` hook:
     - `mesh_research` with `{ args: { cwd: "/repo", query: "hi" } }` and `sessionID: "ses_123"` mutates `output.args.chatId` to `"ses_123"`.
     - `agent-mesh_mesh_monitor` with spoofed `chatId: "ses_evil"` overwrites it to `"ses_123"`.
     - `mesh_global_monitor` and `mesh_app_snapshot` reject/throw an error mentioning `"per-chat isolation"`.
     - Unrelated tool `"bash"` is untouched.
2. `"is idempotent on repeated installHooks calls and preserves existing user PreToolUse hooks"`:
   - Pre-populate `~/.claude/settings.json` and `~/.codex/hooks.json` with a custom user `PreToolUse` hook entry.
   - Run `installHooks` twice.
   - Assert the custom user entry is preserved and there is exactly 1 managed `agent-mesh` `PreToolUse` entry (and 1 `UserPromptSubmit` entry) in each file.

- [ ] **Step 2: Run `bun test test/installer.test.ts` to verify failure**

Run: `bun test test/installer.test.ts`
Expected: FAIL (`PreToolUse` missing in generated configs; OpenCode plugin lacks `tool.execute.before`).

- [ ] **Step 3: Update `src/installer.ts` and `adapters/` files**

- In `src/installer.ts`:
  - Update `buildOpenCodeHookPluginSource` to add `"tool.execute.before"` handler per Spec Section 4.
  - Update `installHooks` for Antigravity, Codex, and Claude to install `PreToolUse` using `upsertManagedHookEntry` (keyed by `"agent-mesh hook codex pre-tool"` / `"agent-mesh hook claude pre-tool"`).
- Update `adapters/antigravity/hooks.json` to include the matching `PreToolUse` group.
- Update `adapters/antigravity/rules/AGENTS.md`, `adapters/antigravity/skills/agent-mesh/SKILL.md`, and `adapters/opencode/AGENTS.mesh-bridge.md` with concise guidance to pass `chatId` (your `Conversation ID` / session ID) on `mesh_research`, `mesh_delegate`, and `mesh_monitor`, noting that each chat only sees its own subagents while the left-sidebar panel shows all chats.

- [ ] **Step 4: Run tests and typecheck**

Run: `bun test test/installer.test.ts test/hooks.test.ts && bun run typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/installer.ts adapters/ test/installer.test.ts
git commit -m "feat(installer): install PreToolUse chat isolation hooks across all 4 harnesses"
```

---

### Task 5: Chat-Locked & Global Dashboard MCP App UI, Bundle Build & End-to-End Verification

**Files:**
- Modify: `src/mcp/app/subagents-app.ts`
- Modify (generated): `dist/mcp-app/subagents.html`
- Test: `test/mcp-app.test.ts`

**Interfaces:**
- Consumes: `mesh_monitor`, `mesh_global_monitor`, `mesh_app_snapshot`, `mesh_app_run_log`, `mesh_app_apply_preset` structured payloads (`scope`, `chatId`, `needsChatId`, `chats`, `selectedChatId`, `runs`, `focusedRunId`, `activePreset`, `presets`) from Task 2.
- Produces:
  - Pure exported state/filter helpers (or testable module if split into `src/mcp/app/state.ts`, imported by `subagents-app.ts` and `test/mcp-app.test.ts`) for surface scope detection, snapshot application, chat-filter dropdown payload building, and unbound state handling.
  - Rebuilt single-file bundle `dist/mcp-app/subagents.html` via `bun run build:mcp-app`.

- [ ] **Step 1: Write failing tests for UI scope state & bundle in `test/mcp-app.test.ts`**

Create pure UI state helper tests (import from `src/mcp/app/state.ts`):
1. Surface detection: `detectInitialScope({ updateModelContext: false, message: false })` → `"global"`; `detectInitialScope({ updateModelContext: true, message: true })` → `"chat"`.
2. Snapshot request argument builder:
   - In `"chat"` mode with `chatId: "chat-a"` → `{ scope: "chat", chatId: "chat-a" }`.
   - In `"chat"` mode with `chatId: null` → `null` (do not poll while unbound).
   - In `"global"` mode with `selectedChatFilter: null` → `{ scope: "global" }`.
   - In `"global"` mode with `selectedChatFilter: "chat-b"` → `{ scope: "global", chatId: "chat-b" }`.
3. `applyToolInput` / `applyToolResult`:
   - `ontoolinput` with `{ chatId: "chat-a", task: "x" }` locks `scope = "chat"`, `chatId = "chat-a"`, `needsChatId = false`.
   - `ontoolresult` with `{ scope: "chat", chatId: null, needsChatId: true, runs: [] }` sets `needsChatId = true`, `runs = []`.
   - `ontoolresult` with `{ scope: "global", runs: [...], chats: [...] }` sets `scope = "global"`, populates `chats`.
4. Bundle assertions in `test/mcp-app.test.ts`:
   - Rebuilt `loadSubagentsAppHtml()` contains `"Bind to this chat"` and `"All chats"` (confirming both chat-unbound binding and global chat filter are bundled).

- [ ] **Step 2: Run `bun test test/mcp-app.test.ts` to verify failure**

Run: `bun test test/mcp-app.test.ts`
Expected: FAIL (`src/mcp/app/state.ts` does not exist yet / bundle missing new UI).

- [ ] **Step 3: Implement `src/mcp/app/state.ts`, update `src/mcp/app/subagents-app.ts`, and build bundle**

- Create `src/mcp/app/state.ts` holding pure state types (`MonitorScope`, `ChatSummary`, `SnapshotPayload`, `MonitorUiState`) and pure helpers (`detectInitialScope`, `buildSnapshotArgs`, `buildLogArgs`, `buildPresetArgs`, `formatChatBadge`).
- Update `src/mcp/app/subagents-app.ts`:
  - Read `caps.updateModelContext` (`canUpdateContext`) and `caps.message` (`canSendMessage`); initialize `state.scope = detectInitialScope(caps)`.
  - Pass scoped args to `mesh_app_snapshot`, `mesh_app_run_log`, `mesh_app_apply_preset`; skip polling when `buildSnapshotArgs(state)` is `null`.
  - In **Chat View** (`state.scope === "chat"`):
    - Never render chat dropdown / "All chats".
    - When `!state.chatId && state.needsChatId`: render clean empty state with **"Bind to this chat"** button (when `state.canSendMessage`) calling `app.sendMessage({ role: "user", content: [{ type: "text", text: "Open Agent Mesh monitor for this chat (call mesh_monitor)." }] })`; disable Refresh while unbound.
  - In **Global View** (`state.scope === "global"`):
    - Render `<select id="chat-filter">` with `All chats (N)` + each `ChatSummary` entry (`label`, total & running counts). Changing selection updates `state.selectedChatFilter` and immediately calls `fetchSnapshot()`.
    - When `selectedChatFilter === null` ("All chats"), show a subtle chat badge (`formatChatBadge(run.chatId)`) on each run card.
    - Hide `Attach to chat` button (`!state.canUpdateContext || state.scope === "global"`).
- Run `bun run build:mcp-app` to regenerate `dist/mcp-app/subagents.html`.

- [ ] **Step 4: Run full test suite, typecheck, and sync local harness installations**

Run:
```bash
bun run build:mcp-app && bun run typecheck && bun test
```
Expected: ALL tests pass across all test files, 0 TypeScript errors.

Then run the local setup/hook sync (`bun run src/cli.ts setup`) and verify the two Antigravity runtime checks from the spec:
1. Refresh the `agent-mesh_agent-mesh` MCP server (via `RefreshMcpServers` if env is available, or instruct user to refresh in MCP Servers settings) and verify `mesh_global_monitor` renders in the left sidebar while hidden from the model (falling back to non-app-visibility + `PreToolUse` deny if Antigravity skips `visibility: ["app"]` for global entrypoints).
2. Verify `PreToolUse` fires on `call_mcp_tool` for `agent-mesh_agent-mesh` and enforces `chatId`.

- [ ] **Step 5: Commit**

```bash
git add src/mcp/app/state.ts src/mcp/app/subagents-app.ts dist/mcp-app/subagents.html test/mcp-app.test.ts
git commit -m "feat(mcp-app): lock chat views to own chatId and add global chat filter"
```
