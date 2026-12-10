# Agent Mesh Global Routing Rules

`agent-mesh` is a **global** multi-model subagent orchestrator installed across all workspaces and projects. Whenever `agent-mesh` MCP tools are available (in ANY repository or task), route sub-tasks through `agent-mesh` to preserve main-context cleanliness, multi-model specialization, and quota resilience:

- **Research & Exploration (`brainstorming`, `writing-plans`, codebase tracing, cross-project context lookup):**
  Offload broad repository reading, log/dialog discovery, and dependency tracing to `mesh_research` (uses fast OpenCode Go models by default) instead of pulling large file contents into the main context.
- **Scoped Implementation (`subagent-driven-development`):**
  Delegate well-specified, independent implementation tasks to `mesh_delegate` with `role: "coder_routine"` (or `role: "ui_design"` for visual/UI tasks, or `autoRoute: true` to classify 1–5 complexity + UI category via the configured judge). Pass `skills: [...]` when specific host skills should be inlined and `worktree: true` whenever parallel branch isolation is helpful (worktree directories auto-clean on completion; use `mesh_cleanup_worktrees` if manual pruning is needed).
- **Review & Verification (`requesting-code-review`, spec compliance & code quality checks):**
  Delegate independent reviews and audits to `mesh_delegate` with `role: "checker"`. This role enforces `neverDowngrade: true` — never downgrade reviewers or checkers to fast/cheap tiers.
- **Live Subagent Monitor & Per-Chat Isolation (`mesh_monitor`):**
  Both `mesh_delegate` and `mesh_research` stream live execution state and logs into the native Agent Mesh panel (accessible in the side pane or in the sidebar via `mesh_monitor`, without rendering inline in chat). Always pass `chatId` (your `Conversation ID` / session ID) on `mesh_research`, `mesh_delegate`, and `mesh_monitor` calls — each chat only sees its own subagents and logs, while the global left-sidebar Agent Mesh panel shows all chats. On your first `mesh_research` or `mesh_delegate` call in a chat, also invoke `mesh_monitor` (with the same `chatId`) in parallel so the side pane opens and binds to this chat automatically without requiring a manual bind click.
- **Model Discovery, Presets & Explicit Overrides:**
  Use `mesh_list_models` to inspect configured roles, active preset, active rate-limit cooldowns, auth status, and available models across all discovered providers (`opencode`, `codex`, `antigravity`, `claude`, `ollama`). Use `mesh_presets` (`list` | `apply` | `save` | `delete`) to switch subscription presets (e.g. `antigravity-20`, `antigravity-100`). Pass explicit `model` and `variant` parameters whenever the user requests a specific model or reasoning level.
