---
name: agent-mesh
description: Use when the user requests Agent Mesh delegation, independent review, research, or monitoring of Agent Mesh workers in Codex.
---

# Agent Mesh

Use the configured agent-mesh MCP server and the current conversation ID from the routing hook. Pass that ID as `chatId` to scoped tools. Use `mesh_monitor` to open the current chat monitor.

- Use `mesh_research` for read-only exploration and `mesh_delegate` with `autoRoute: true` for implementation. Use isolated worktrees for parallel edits.
- For independent review pass only `role: "checker"` and the task, working directory and chat ID. Omit model, runner and variant so the live profile selects the chain. Set `overrideRole: true` only for an explicit user request to override it.
- Use `role: "manual_tester"` for interactive QA. Pass relevant user-provided files in `attachments`.
- Continue detached runs with `mesh_wait` using the returned run ID and the same chat ID.
- Use `mesh_list_models` to check the current profile and quota. Report unavailable targets and fallback reasons.
