# Agent Mesh + Superpowers Routing Bridge

When Superpowers workflow skills are active alongside `agent-mesh`, route sub-tasks through the MCP tools below to preserve main-context cleanliness, multi-model flexibility, and quota resilience:

- **Research & Exploration (`brainstorming`, `writing-plans`, codebase tracing):**
  Offload broad repository reading and dependency tracing to `mesh_research` (uses fast/cheap OpenCode models by default) instead of pulling large file contents into the main context.
- **Scoped Implementation (`subagent-driven-development`):**
  Delegate well-specified, independent implementation tasks to `mesh_delegate` with `role: "coder_routine"` (or `role: "ui_design"` for visual/UI tasks, or `autoRoute: true` to classify 1–5 complexity + UI category via the configured judge). Pass `skills: [...]` when specific host skills should be inlined and `worktree: true` whenever parallel branch isolation is helpful (worktree directories auto-clean on completion; use `mesh_cleanup_worktrees` if manual pruning is needed).
- **Review & Verification (`requesting-code-review`, spec compliance & code quality checks):**
  Delegate independent reviews and audits to `mesh_delegate` with `role: "checker"`. This role enforces `neverDowngrade: true` — never downgrade reviewers or checkers to fast/cheap tiers.
- **Model Discovery & Explicit Overrides:**
  Use `mesh_list_models` to inspect configured roles, active rate-limit cooldowns, auth status, and available models across all discovered providers (`opencode`, `codex`, `claude`, `ollama`). Pass explicit `model` and `variant` parameters whenever the user requests a specific model or reasoning level.
