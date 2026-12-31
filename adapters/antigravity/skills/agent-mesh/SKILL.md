---
name: agent-mesh
description: Delegate read-only codebase research, routine implementation in isolated worktrees, and independent code review to any model configured in OpenCode (with automatic quota fallback) via the agent-mesh MCP server.
---

# Agent Mesh Delegation

Use the `agent-mesh` MCP tools whenever offloading work to external/cheaper models or running an independent reviewer keeps the main conversation context clean and cost-effective.

## Thin Orchestrator Discipline (Strict)

- **Stay thin in the main context:** Your job as the main agent is clarifying intent, planning, splitting work into focused subagents, and synthesizing concise results — keeping the main conversation context clean.
- **Never implement multi-file work inline:** **NEVER read dozens of source files or implement multi-file fixes/features/debugging/builds inline** in the main context. Even after inspecting 1–2 files or writing a plan, delegate actual implementation (`edit_file`/`write_file`/test runs) to executor subagents (`mesh_delegate` with `autoRoute: true` / `role: "coder_routine"` / `role: "ui_design"`, or native `invoke_subagent` only for a single subtask whose target matches your active model). Only trivial 1–2 line single-file tweaks or plan/report artifacts belong inline.
- **Fan out narrow research in parallel:** **Split broad exploration into narrow parallel `mesh_research` calls** (one focused area or bug per worker, scaled to available provider slots; pass `background: true` or rely on ~1.5s auto-detach so parallel workers start concurrently without serializing the MCP connection) instead of sending one monolithic query that runs for 5+ minutes.
- **Do not abandon detached workers:** **Never abandon a running `mesh_research` or `mesh_delegate` as "deadlocked"** just because it auto-detached or is still running on `mesh_wait` — batch multiple runs in ONE `mesh_wait({ runIds: [...], chatId })` call (short 8s default / 15s max wait slice so other chats and the monitor UI stay responsive; or use `schedule` on Antigravity for long tasks), check `logTail` for active tool progress, and keep calling `mesh_wait` until completion instead of falling back to inline reading/editing.

## Available Tools

- `mesh_list_models`: Inspect configured roles (`research`, `coder_routine`, `ui_design`, `checker`, `architect`, `security`, `manual_tester`), active preset, complexity router (`1..5`), active cooldowns/auth blocks, and auto-discovered models across `opencode`, `codex`, `antigravity`, `claude`, and `ollama`.
- `mesh_presets`: List, apply, or save model/role presets (e.g. `antigravity-20`, `antigravity-100`) to switch subscription tiers in one call.
- `mesh_research`: Run read-only exploration on fast/cheap models (or pass explicit `model` + `variant`). Supports `attachments` (images/files) and `background`. Returns concise `path:line` citations.
- `mesh_delegate`: Delegate implementation (`role: "coder_routine"`, `role: "ui_design"`, or `autoRoute: true` / `role: "auto"` for 1–5 complexity + UI scoring; supports `attachments` for screenshots/files, `worktree: true` for isolated parallel branches, and `background: true`), independent verification/review (`role: "checker"`), pre-implementation architecture/plan challenge (`role: "architect"`), owner-authorized defensive security audits (`role: "security"`), or manual QA / NFR smoke verification (`role: "manual_tester"` — Playwright / Chrome DevTools, local test servers, and routine QA).
- `mesh_wait`: Wait on one (`runId`) or multiple (`runIds: [...]`) running/background `mesh_delegate`/`mesh_research` runs in a single call (scoped to `chatId`), using short bounded 8s–15s slices so it avoids stalling parallel chats or the monitor UI.
- `mesh_monitor`: Inspect live and recent subagents scoped to the current chat (pass `chatId`).

## Rules

1. Call `mesh_list_models` if you need to check which models are configured or currently cooling down from a rate limit.
2. Always pass `chatId` (your `Conversation ID` / session ID) on `mesh_research`, `mesh_delegate`, `mesh_wait`, and `mesh_monitor`. Each chat only sees its own subagents; use the global left-sidebar Agent Mesh panel to view all chats. On your first `mesh_research` or `mesh_delegate` call in an Antigravity chat, also call `mesh_monitor` in parallel (with the same `chatId`) so the side pane binds automatically.
3. **Same-model priority (per subtask, never whole-session):** If a single scoped subtask resolves to the exact same harness and model as your own active session, prefer the host's native subagent (`invoke_subagent`) instead of spawning a redundant nested MCP subprocess (unless `worktree: true` is needed). In multi-step, handoff, or migration sessions, NEVER let a top-level same-model match suppress `agent-mesh`: still route multi-file/diff exploration to `mesh_research`, scoped coding subtasks whose routed tier/role uses a different model (`role: "coder_routine"` or `autoRoute: true`) to `mesh_delegate`, and independent reviews (`role: "checker"`) to `mesh_delegate`. Whenever a subtask's target model/tier/provider differs, delegate via `mesh_delegate` (including for `subagent-driven-development` tasks).
4. Forward user screenshots, UI mockups, PDFs, or reference files via `attachments: ["/abs/path/..."]` on `mesh_delegate` and `mesh_research`.
5. Parallel `mesh_research` / `mesh_delegate` calls can pass `background: true` (and auto-detach quickly after ~1.5s by default) so multiple workers start concurrently without serializing the MCP connection or blocking parallel chats. When waiting for multiple runs, pass `runIds: [...]` in ONE `mesh_wait({ runIds: [...], chatId })` call (`mesh_wait` uses a short 8s default / 15s max wait slice so other chats and the monitor UI stay responsive; or use `schedule` on Antigravity for long-running tasks). Never abandon running workers as "deadlocked" — check `logTail` for active tool progress and keep calling `mesh_wait` until completion instead of falling back to inline reading/editing.
6. Split broad repository searches or multi-file tracing into narrow parallel `mesh_research` calls (one area/bug per worker, scaled to available provider slots) so raw file noise stays out of the main context and queries finish quickly.
7. For parallel code changes, pass `worktree: true` to `mesh_delegate` so each worker edits an isolated branch under `~/.agent-mesh/worktrees`.
8. Use the saved `role: "checker"`, `role: "architect"`, and `role: "security"` chains. Omit runner, model and variant so live `profiles.json` applies. Only set `overrideRole: true` for an explicit one-off override requested by the user.
9. **2-stage funnel for `architect` & `security`:** Gather concrete `path:line` facts (or main-agent read-only SSH snapshots for live infra) with `mesh_research` first, then pass the distilled brief to `mesh_delegate` (`role: "architect"` for pre-implementation plan/ADR/migration/NFR challenges; `role: "security"` for owner-authorized defensive InfoSec, auth, secrets, crypto, sandbox, infra, and public-release gates). Both are strictly `readOnly` and `neverDowngrade`.
10. Route Playwright / Chrome DevTools verification, local test-environment setup, routine manual QA, and pre-release NFR/smoke gates to `mesh_delegate` (`role: "manual_tester"`); keep complex debugging, architecture, and feature work on `coder_routine`/`autoRoute` and independent code reviews on `checker`.

## Pairing with Superpowers Skills

This bundle ships with curated Superpowers workflow skills (`brainstorming` -> `writing-plans` -> `subagent-driven-development` -> `requesting-code-review`). Use `mesh_research` during discovery/planning, `mesh_delegate` (`role: "architect"`) to challenge non-trivial plans before execution, `mesh_delegate` (`autoRoute: true` or `role: "coder_routine"` / `role: "ui_design"`, `worktree: true`) for scoped subagent tasks whenever the target model differs from your own (or native `invoke_subagent` if identical), `mesh_delegate` (`role: "manual_tester"`) for pre-release NFR/smoke checks, and `mesh_delegate` (`role: "checker"` / `role: "security"`) for independent spec, code quality, and security reviews.
