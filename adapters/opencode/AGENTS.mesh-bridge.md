# Agent Mesh + Superpowers Routing Bridge (OpenCode)

When using Superpowers workflow skills (`brainstorming`, `writing-plans`, `subagent-driven-development`, `requesting-code-review`) inside OpenCode with the `agent-mesh` MCP server enabled:

- **Research & Tracing:** Prefer `mesh_research` for broad codebase discovery so raw file scans stay out of the primary session context and run on fast/cheap configured models.
- **Implementation & UI Tasks:** Use `mesh_delegate` with `role: "coder_routine"` (or `role: "ui_design"` for visual/UI tasks, or `autoRoute: true` for complexity + UI routing). Pass `skills: [...]` to inline host skills and `worktree: true` for isolated branches (worktree directories auto-clean on completion; use `mesh_cleanup_worktrees` if needed).
- **Independent Review & Audit:** Use `mesh_delegate` with `role: "checker"` (`neverDowngrade: true`) for spec compliance and code quality reviews rather than downgrading reviewers to fast models.
- **Model Selection:** Run `mesh_list_models` to inspect active cooldowns and available models, and supply `model` / `variant` overrides when needed.
