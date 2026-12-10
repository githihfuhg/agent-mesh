---
name: agent-mesh
description: Delegate read-only codebase research, routine implementation in isolated worktrees, and independent code review to any model configured in OpenCode (with automatic quota fallback) via the agent-mesh MCP server.
---

# Agent Mesh Delegation

Use the `agent-mesh` MCP tools whenever offloading work to external/cheaper models or running an independent reviewer keeps the main conversation context clean and cost-effective.

## Available Tools

- `mesh_list_models`: Inspect configured roles (`research`, `coder_routine`, `ui_design`, `checker`), active preset, complexity router (`1..5`), active cooldowns/auth blocks, and auto-discovered models across `opencode`, `codex`, `antigravity`, `claude`, and `ollama`.
- `mesh_presets`: List, apply, or save model/role presets (e.g. `antigravity-20`, `antigravity-100`) to switch subscription tiers in one call.
- `mesh_research`: Run read-only exploration on fast/cheap models (or pass explicit `model` + `variant`). Returns concise `path:line` citations.
- `mesh_delegate`: Delegate implementation (`role: "coder_routine"`, or `autoRoute: true` / `role: "auto"` for 1–5 complexity scoring; set `worktree: true` for isolated parallel branches) or independent verification/review (`role: "checker"`).
- `mesh_monitor`: Inspect live and recent subagents scoped to the current chat (pass `chatId`).

## Rules

1. Call `mesh_list_models` if you need to check which OpenCode models are configured or currently cooling down from a rate limit.
2. Always pass `chatId` (your `Conversation ID` / session ID) on `mesh_research`, `mesh_delegate`, and `mesh_monitor`. Each chat only sees its own subagents; use the global left-sidebar Agent Mesh panel to view all chats. On your first `mesh_research` or `mesh_delegate` call in an Antigravity chat, also call `mesh_monitor` in parallel (with the same `chatId`) so the side pane binds automatically.
3. Prefer `mesh_research` for broad repository searches or multi-file tracing so raw file noise stays out of the main context.
4. For parallel code changes, pass `worktree: true` to `mesh_delegate` so each worker edits an isolated branch under `~/.agent-mesh/worktrees`.
5. Never downgrade `role: "checker"` to a fast/cheap tier; keep verification on strong models.

## Pairing with Superpowers Skills

This bundle ships with curated Superpowers workflow skills (`brainstorming` -> `writing-plans` -> `subagent-driven-development` -> `requesting-code-review`). Use `mesh_research` during discovery/planning, `mesh_delegate` (`role: "coder_routine"`, `worktree: true`) for scoped subagent tasks, and `mesh_delegate` (`role: "checker"`) for independent spec and code quality reviews.
