# Routing Priority, Attachments & Detached Async Wait Plan

> **For agentic workers:** Implement task-by-task using TDD (`bun test`, `./node_modules/.bin/tsc --noEmit`), followed by independent `checker` review.

**Goal:** Prioritize native subagents when the resolved target matches the caller's model, enforce `mesh_delegate` when models differ, forward image/file attachments across MCP/CLI/runners, and decouple long-running subagents (15m default timeout) from Antigravity's 3m MCP call cutoff via auto-detach + `mesh_wait`.

**Architecture:** Three cohesive additions: (1) caller-model extraction and same-model routing in `src/hooks.ts` plus updated Antigravity/OpenCode rules; (2) `src/attachments.ts` wired through `RunRequest`, all 5 runners, MCP tools, and CLI; (3) `src/mcp/jobs.ts` + `mesh_wait` + `PreToolUse` registration + raised 900s subagent timeouts.

**Tech Stack:** TypeScript, Bun, Zod, `@modelcontextprotocol/sdk`.

**Spec:** `docs/superpowers/specs/2026-12-11-routing-attachments-async-wait-design.md`

## Global Constraints
- Strict per-chat isolation on `mesh_wait` (match `chatId` via `_meta` / `PreToolUse` / arg; fail closed on foreign `runId`).
- Strict Antigravity protojson hook shapes (no unknown top-level keys).
- Vendored `skills/superpowers/*` remain untouched.
- Default subagent timeout raised to `900_000` ms (15m); judge timeouts remain fast (`25_000` / `12_000`).
- MCP wait window defaults to `150_000` ms (`DEFAULT_MCP_WAIT_WINDOW_MS`).

## Review Focus
- `attachments` passed with `worktree: true`: relative paths must resolve against the **original `cwd`** before creating the worktree, and external directories (including original `cwd` or `.user_uploaded/`) must be passed via `--add-dir` where applicable.
- Non-existent or directory attachment paths must fail cleanly with an actionable error before spawning a runner or leaking an orphan worktree.
- Same-model matching must NOT conflate different tiers (`gemini-4-neon-high` vs `gemini-4-neon-medium`) or different harnesses (`antigravity` vs `opencode`).
- `mesh_wait` must enforce strict chat scoping: Chat A must never receive status, logs, or outputs from Chat B's `runId`, and `PreToolUse` across all 4 harnesses must inject `chatId` into `mesh_wait`.
- Auto-detached jobs with `worktree: true` must still finalize/clean up the worktree when the background execution finishes (even if the caller detaches before completion) and clean up on thrown error.

---

### Task 1: Same-Model Native Priority, Hook Matchers & Adapter Rules

**Files:**
- Modify: `src/hooks.ts`
- Modify: `src/installer.ts`
- Modify: `adapters/antigravity/hooks.json`
- Modify: `adapters/antigravity/rules/AGENTS.md`
- Modify: `adapters/antigravity/skills/agent-mesh/SKILL.md`
- Modify: `adapters/opencode/AGENTS.mesh-bridge.md`
- Test: `test/hooks.test.ts`, `test/installer.test.ts`

**Interfaces:**
- Produces in `src/hooks.ts`:
  - `extractModelFromPayload(harness: HookHarness, payload: Record<string, unknown>): string | undefined`
  - `isSameExecutorModel(harness: HookHarness, callerModel: string | undefined, target: RunnerTarget | undefined): boolean`
  - `HookRoutingAdvice.preferNativeSubagent?: boolean`
  - `mesh_wait` recognized in `SCOPED_MESH_TOOLS` and `BARE_MESH_TOOL_RE` / prefixed regexes.

- [ ] **Step 1:** Add failing tests in `test/hooks.test.ts` and `test/installer.test.ts` covering:
  - Antigravity `PreInvocation` with `modelName: "gemini-4-neon-high"` + UI/coding target `antigravity:gemini-4-neon-high` → recommends native `invoke_subagent` (`preferNativeSubagent: true`), does NOT push redundant MCP subprocess.
  - Antigravity `PreInvocation` with `modelName: "gemini-4-neon-high"` + target `antigravity:gemini-4-neon-medium` or `opencode:opencode-go/deepseek-v4.1-flash#high` or `codex:gpt-6.2-sol` → strongly directs `mesh_delegate` (including SDD override + `attachments` hint).
  - Antigravity `PreInvocation` with `modelName: "auto"` or omitted → includes target model and self-check same-model rule.
  - `PreToolUse` injects `chatId` into `mesh_wait` across Antigravity, Claude, Codex, and OpenCode plugin.
- [ ] **Step 2:** Implement `extractModelFromPayload`, `isSameExecutorModel`, updated `buildHookAdviceFromVerdict`, and `mesh_wait` in `src/hooks.ts`, `src/installer.ts`, and adapter files.
- [ ] **Step 3:** Run `bun test test/hooks.test.ts test/installer.test.ts test/opencode-native.test.ts` → PASS.

---

### Task 2: Image & File Attachments (`src/attachments.ts`, Runners, MCP & CLI)

**Files:**
- Create: `src/attachments.ts`
- Modify: `src/types.ts`
- Modify: `src/runners/opencode.ts`
- Modify: `src/runners/codex.ts`
- Modify: `src/runners/antigravity.ts`
- Modify: `src/runners/claude.ts`
- Modify: `src/runners/ollama.ts`
- Modify: `src/runners/index.ts`
- Modify: `src/cli.ts`
- Test: `test/attachments.test.ts`

**Interfaces:**
- Produces in `src/types.ts`: `ResolvedAttachment`, `RunRequest.attachments?: ResolvedAttachment[]`.
- Produces in `src/attachments.ts`:
  - `resolveAttachments(rawPaths: string[] | undefined, baseCwd: string): ResolvedAttachment[]`
  - `collectExternalAttachmentDirs(attachments: ResolvedAttachment[] | undefined, cwd: string): string[]`
  - `formatAttachmentsPromptBlock(attachments: ResolvedAttachment[] | undefined, opts?: { inlineTextFiles?: boolean; maxTextBytes?: number }): string`
  - `readImageBase64(attachment: ResolvedAttachment, maxBytes?: number): string | null`
- Produces in runners: exported arg builders `buildOpenCodeRunArgs`, `buildCodexExecArgs`, `buildAntigravityRunArgs`, `buildClaudeRunArgs` and Ollama multimodal payload builder `buildOllamaChatPayload`.

- [ ] **Step 1:** Create `test/attachments.test.ts` testing:
  - Relative/absolute resolution, deduplication, MIME/kind classification (`image` vs `file`), missing file & directory error rejection.
  - `collectExternalAttachmentDirs` excludes files inside `cwd` and includes external parent directories.
  - Per-runner arg/payload generation: OpenCode `-f`, Codex `-i` (images only) + `--add-dir`, Antigravity `--add-dir`, Claude `--add-dir`, Ollama base64 `images[]` + inline text excerpt.
  - `executeWithFallback` forwards `attachments` to `runTargetFn`.
- [ ] **Step 2:** Implement `src/attachments.ts`, update `src/types.ts`, all 5 runners, `src/runners/index.ts`, and CLI `--file`/`-f` flags in `src/cli.ts`.
- [ ] **Step 3:** Run `bun test test/attachments.test.ts test/opencode-parser.test.ts test/providers-router.test.ts` → PASS.

---

### Task 3: Raised Timeouts (15m), Detached Job Registry & `mesh_wait`

**Files:**
- Create: `src/mcp/jobs.ts`
- Modify: `src/runs.ts`
- Modify: `src/runners/index.ts`
- Modify: `src/mcp/server.ts`
- Modify: `config/profiles.example.json`
- Modify: `config/presets/antigravity-20.json`
- Modify: `config/presets/antigravity-100.json`
- Modify: `config/presets/opencode-ultra.json`
- Test: `test/mcp-jobs.test.ts`, `test/mcp-app.test.ts`, `test/presets.test.ts`

**Interfaces:**
- Produces in `src/runs.ts`: `createLiveRun` accepts optional `id?: string` to pre-bind `runId`; `STALE_RUNNING_MS = 45 * 60_000`.
- Produces in `src/runners/index.ts`: `executeWithFallback` accepts optional `runId?: string` and `attachments?: ResolvedAttachment[]`.
- Produces in `src/mcp/jobs.ts`:
  - `DEFAULT_MCP_WAIT_WINDOW_MS = 150_000`
  - `McpJobRegistry` with `startJob(...)`, `waitForJob(runId, opts)`, `getJob(runId)`
- Produces in `src/mcp/server.ts`:
  - `createAgentMeshServer(opts?: { runsStore?: LiveRunsStoreOptions; profilesPath?: string; titlesPath?: string; titlesSyncOpts?: SyncHostChatTitlesOptions; waitWindowMs?: number; runTargetFn?: RunTargetFn })`
  - `mesh_delegate` & `mesh_research` gain `attachments?: string[]` and `background?: boolean`, auto-detaching at `waitWindowMs` cleanly with `{ status: "running", runId, ... }`.
  - New tool `mesh_wait({ runId, chatId?, waitMs? })` with strict per-chat isolation and persisted fallback.

- [ ] **Step 1:** Write failing tests in `test/mcp-jobs.test.ts` and update `test/mcp-app.test.ts` covering:
  - Fast run completes within `waitWindowMs` and returns final output directly in one call.
  - Slow run exceeds `waitWindowMs` → returns `{ status: "running", runId, nextAction }` without killing work; subsequent `mesh_wait` waits and returns final completed output.
  - `background: true` returns immediately; `mesh_wait` retrieves result.
  - Strict per-chat isolation on `mesh_wait`: foreign `chatId` is denied (`isError: true`), matching `chatId` succeeds.
  - `mesh_delegate` with `attachments` + `worktree: true` resolves relative attachments against original `cwd` before switching to worktree, and cleans up worktree on completion or error.
  - Built-in presets and `profiles.example.json` have `defaultTimeoutMs: 900000`.
- [ ] **Step 2:** Implement `src/mcp/jobs.ts`, update `src/runs.ts`, `src/runners/index.ts`, `src/mcp/server.ts`, and config/preset JSON files.
- [ ] **Step 3:** Run full `bun test` and `./node_modules/.bin/tsc --noEmit` → ALL PASS.

---

### Task 4: Verification, Independent Checker Review & Plugin Sync

- [ ] Run full test suite (`bun test`), typecheck (`./node_modules/.bin/tsc --noEmit`), and `bun scripts/build-mcp-app.ts`.
- [ ] Run independent `mesh_delegate(role: "checker")` review over all changes.
- [ ] Update `~/.agent-mesh/profiles.json` `defaultTimeoutMs` to `900000`, run `bun src/cli.ts setup --antigravity`, and refresh Antigravity MCP server if needed.
