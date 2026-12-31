---
name: agent-mesh
description: Use when the user requests Agent Mesh delegation, independent review, research, or monitoring of Agent Mesh workers in Codex.
---

# Agent Mesh

Act as a **thin orchestrator**: clarify intent, plan, split work into focused subagents, and synthesize concise results to keep the main context clean. Use the configured agent-mesh MCP server and the current conversation ID from the routing hook. Pass that ID as `chatId` to scoped tools. Use `mesh_monitor` to open the current chat monitor.

- **Thin Orchestrator Discipline:** Never read dozens of source files or implement multi-file fixes/features/debugging/builds inline in the main context. Even after inspecting 1–2 files or writing a plan, delegate actual implementation (`edit_file`/`write_file`/test runs) to `mesh_delegate` (`autoRoute: true`, `role: "coder_routine"`, or `role: "ui_design"`) — reserve inline edits for trivial 1–2 line single-file tweaks or plan/report artifacts.
- **Parallel narrow research & isolated edits:** Split broad exploration into narrow parallel `mesh_research` calls (one focused area/bug per worker, scaled to available provider slots; pass `background: true` or rely on ~1.5s auto-detach so multiple workers start concurrently without serializing the MCP connection or blocking parallel chats) instead of one monolithic 5+ minute query. Use isolated `worktree: true` branches for parallel `mesh_delegate` edits.
- For independent review pass only `role: "checker"` and the task, working directory and chat ID. Omit model, runner and variant so the live profile selects the chain. Set `overrideRole: true` only for an explicit user request to override it.
- **2-stage funnel for `architect` & `security`:** Gather verified `path:line` facts (or read-only host snapshots for live infra) with `mesh_research` first, then run `mesh_delegate` with `role: "architect"` (pre-implementation plan/ADR/NFR/migration challenge) or `role: "security"` (owner-authorized defensive InfoSec, auth, secrets, crypto, sandbox, infra, and public-release gates). Omit runner, model, and variant.
- Use `role: "manual_tester"` for interactive QA, local test servers, and pre-release NFR/smoke gates. Pass relevant user-provided files in `attachments`.
- Continue detached runs with `mesh_wait` using the same `chatId`; when waiting for multiple running subagents, pass `runIds: [...]` in ONE `mesh_wait` call instead of calling `mesh_wait` separately per run. `mesh_wait` uses short bounded 8s–15s slices so it avoids stalling parallel chats or the monitor UI — check `logTail` for active tool progress and keep calling `mesh_wait` until completion; never abandon running workers as "deadlocked" or fall back to inline reading/editing.
- Use `mesh_list_models` to check the current profile and quota. Report unavailable targets and fallback reasons.
