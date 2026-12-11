# Same-Model Native Priority, Attachments & Detached Async Wait Design

**Date:** 2026-12-11  
**Status:** Approved

## Intent & Problem

Investigation of historical `agent-mesh` runs and Antigravity conversation transcripts showed:
1. `coder_routine` and `ui_design` were invoked 0 times despite accurate `PreInvocation` judge verdicts.
2. When `ui_design` or score-4 coding resolves to the **exact same model** as the host executor (e.g. `antigravity:gemini-4-neon-high`), spawning a nested MCP subprocess is redundant — the host's native subagent (`invoke_subagent` / `task`) should take priority instead.
3. Conversely, when the target model/tier/provider differs (e.g. `opencode:deepseek-v4.1-flash`, `antigravity:gemini-4-neon-medium`, `claude-opus-5-5-high`, `codex:gpt-6.2-sol`), soft rule wording and missing SDD routing allowed the agent to skip `mesh_delegate` or fall back to native `invoke_subagent`.
4. Many UI/bugfix chats include user screenshots or reference files that `mesh_delegate`/`mesh_research` could not forward to workers.
5. Antigravity enforces a hard 3-minute (`3m0s`) per-MCP-tool-call timeout, cutting off long-running subagents and fallbacks, while `defaultTimeoutMs` (`180000`) was too low for longer autonomous runs.

## Design

### 1. Same-Model Native Subagent Priority & Stronger Cross-Model Routing
- Parse executor model from hook payloads (`modelName`, `model`, `model_name`, `modelId`, `model_id`), ignoring empty/`"auto"`/`"default"`/`"inherit"` values.
- Normalize and compare `(harness, callerModel)` against the resolved primary `RunnerTarget`:
  - **Same harness + matching model:** set `preferNativeSubagent: true` and instruct the host to prefer its native subagent (`invoke_subagent` in Antigravity, `task` in OpenCode, native subagent in Claude/Codex) unless isolated `worktree: true` or another model is explicitly needed.
  - **Different model, tier, or provider:** emit a clear, mandatory directive to delegate via `mesh_delegate` (including for `subagent-driven-development` tasks) and pass any screenshots/files via `attachments`.
  - **Unknown / `"auto"` caller model:** include the resolved target in the directive and instruct the agent to compare with its active model (native subagent if identical, `mesh_delegate` otherwise).
- Update `adapters/antigravity/rules/AGENTS.md`, `adapters/antigravity/skills/agent-mesh/SKILL.md`, and `adapters/opencode/AGENTS.mesh-bridge.md` (keeping vendored `skills/superpowers/*` untouched so `sync-superpowers` stays clean).

### 2. Image & File Attachments (`attachments?: string[]`)
- New module `src/attachments.ts` resolving and validating caller-provided paths against the **original `cwd`** (before `worktree` creation), classifying `image` vs `file` + MIME type, deduplicating, and computing external parent directories outside `cwd`.
- Expose `attachments?: string[]` on `mesh_delegate` and `mesh_research`, and repeatable `-f`/`--file` on CLI `delegate` and `research`.
- Per-runner delivery:
  - **OpenCode:** `-f <path>` per attachment + `<attached_files>` prompt block (preserved across retries).
  - **Codex:** `-i <path>` for raster images + `--add-dir <dir>` for external directories + `<attached_files>` block.
  - **Antigravity (`agy`) & Claude:** `--add-dir <dir>` for external directories (e.g. `.user_uploaded/`, original repo when in worktree) + `<attached_files>` block instructing inspection with native file reader.
  - **Ollama:** base64 `images[]` on `/api/chat` message for images + bounded UTF-8 text excerpts for small text files.

### 3. Raised Subagent Timeouts & Auto-Detach + `mesh_wait`
- Raise `defaultTimeoutMs` from `180_000` (3m) to **`900_000` (15m)** across built-in presets, `config/profiles.example.json`, runner fallbacks, and user `~/.agent-mesh/profiles.json`. Raise `STALE_RUNNING_MS` in `src/runs.ts` to `45 * 60_000`. Keep judge timeouts fast (`25_000` router judge, `12_000` hook judge).
- New module `src/mcp/jobs.ts` (`McpJobRegistry`) managing detached in-process execution of `mesh_delegate` and `mesh_research` with a default MCP wait window of **`150_000` ms** (safely under Antigravity's `180_000` ms RPC timeout):
  - Fast runs (`<= 150s`) return the completed result in one call as before.
  - Long runs (`> 150s`) stay alive in the background (streaming live logs to the monitor) and return `{ status: "running", runId, chatId, elapsedMs, logTail, nextAction }` without error.
  - Optional `background?: boolean` returns `status: "running"` immediately for parallel fan-out.
  - New `mesh_wait({ runId, chatId?, waitMs? })` waits up to `150s` (or returns immediately if settled), enforces strict per-chat isolation (`chatId` match + `PreToolUse` hook injection across all 4 harnesses), and falls back to persisted `LiveRunRecord` if already completed outside memory.

## Global Constraints
- Preserve strict per-chat isolation (`PreToolUse` + server-side `chatId` ownership) including on `mesh_wait`.
- Preserve Antigravity strict camelCase protojson hook contracts (zero unknown top-level keys).
- Do not modify vendored files under `skills/superpowers/`.
- All existing and new unit tests (`bun test`) and `tsc --noEmit` must pass; rebuild `dist/mcp-app/subagents.html` and re-run `setup --antigravity`.
