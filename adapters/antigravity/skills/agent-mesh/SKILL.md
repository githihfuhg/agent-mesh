---
name: agent-mesh
description: Delegate read-only codebase research, routine implementation in isolated worktrees, and independent code review to any model configured in OpenCode (with automatic quota fallback) via the agent-mesh MCP server.
---

# Agent Mesh Delegation

Use the `agent-mesh` MCP tools whenever offloading work to external/cheaper models or running an independent reviewer keeps the main conversation context clean and cost-effective.

## Available Tools

- `mesh_list_models`: Inspect configured roles (`research`, `coder_routine`, `ui_design`, `checker`, `manual_tester`), active preset, complexity router (`1..5`), active cooldowns/auth blocks, and auto-discovered models across `opencode`, `codex`, `antigravity`, `claude`, and `ollama`.
- `mesh_presets`: List, apply, or save model/role presets (e.g. `antigravity-20`, `antigravity-100`) to switch subscription tiers in one call.
- `mesh_research`: Run read-only exploration on fast/cheap models (or pass explicit `model` + `variant`). Supports `attachments` (images/files) and `background`. Returns concise `path:line` citations.
- `mesh_delegate`: Delegate implementation (`role: "coder_routine"`, `role: "ui_design"`, or `autoRoute: true` / `role: "auto"` for 1–5 complexity + UI scoring; supports `attachments` for screenshots/files, `worktree: true` for isolated parallel branches, and `background: true`), independent verification/review (`role: "checker"`), or manual QA / test-environment work (`role: "manual_tester"` — a cheap DeepSeek model by default in shipped presets (DeepSeek V4.1 Flash) — for Playwright / Chrome DevTools verification, spinning up test servers, and routine test setup).
- `mesh_wait`: Continue waiting on a long-running or background `mesh_delegate`/`mesh_research` run by `runId` (scoped to `chatId`) without hitting the host's 3-minute MCP call timeout.
- `mesh_monitor`: Inspect live and recent subagents scoped to the current chat (pass `chatId`).

## Rules

1. Call `mesh_list_models` if you need to check which models are configured or currently cooling down from a rate limit.
2. Always pass `chatId` (your `Conversation ID` / session ID) on `mesh_research`, `mesh_delegate`, `mesh_wait`, and `mesh_monitor`. Each chat only sees its own subagents; use the global left-sidebar Agent Mesh panel to view all chats. On your first `mesh_research` or `mesh_delegate` call in an Antigravity chat, also call `mesh_monitor` in parallel (with the same `chatId`) so the side pane binds automatically.
3. **Same-model priority (per subtask, never whole-session):** If a single scoped subtask resolves to the exact same harness and model as your own active session, prefer the host's native subagent (`invoke_subagent`) instead of spawning a redundant nested MCP subprocess (unless `worktree: true` is needed). In multi-step, handoff, or migration sessions, NEVER let a top-level same-model match suppress `agent-mesh`: still route multi-file/diff exploration to `mesh_research`, scoped coding subtasks whose routed tier/role uses a different model (`role: "coder_routine"` or `autoRoute: true`) to `mesh_delegate`, and independent reviews (`role: "checker"`) to `mesh_delegate`. Whenever a subtask's target model/tier/provider differs, delegate via `mesh_delegate` (including for `subagent-driven-development` tasks).
4. Forward user screenshots, UI mockups, PDFs, or reference files via `attachments: ["/abs/path/..."]` on `mesh_delegate` and `mesh_research`.
5. If `mesh_delegate` or `mesh_research` returns `status: "running"` with a `runId`, call `mesh_wait({ runId, chatId })` until completion instead of abandoning or redoing the work inline.
6. Prefer `mesh_research` for broad repository searches or multi-file tracing so raw file noise stays out of the main context.
7. For parallel code changes, pass `worktree: true` to `mesh_delegate` so each worker edits an isolated branch under `~/.agent-mesh/worktrees`.
8. Use the saved `role: "checker"` chain. Omit runner, model and variant. Only set `overrideRole: true` for an explicit one-off override requested by the user.
9. Route Playwright / Chrome DevTools verification, local test-environment setup, and routine manual QA flows to `mesh_delegate` (`role: "manual_tester"`, which uses a cheap DeepSeek model by default in shipped presets — DeepSeek V4.1 Flash); keep complex debugging, architecture, and feature work on `coder_routine`/`autoRoute` and independent code reviews on `checker`.

## Pairing with Superpowers Skills

This bundle ships with curated Superpowers workflow skills (`brainstorming` -> `writing-plans` -> `subagent-driven-development` -> `requesting-code-review`). Use `mesh_research` during discovery/planning, `mesh_delegate` (`autoRoute: true` or `role: "coder_routine"` / `role: "ui_design"`, `worktree: true`) for scoped subagent tasks whenever the target model differs from your own (or native `invoke_subagent` if identical), and `mesh_delegate` (`role: "checker"`) for independent spec and code quality reviews.
