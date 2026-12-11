# Agent Mesh — Native OpenCode Routing (CLI & Desktop)

When running inside OpenCode (CLI or Desktop App):
- Prefer OpenCode's **native `task` tool** with the auto-synced `@mesh-*` subagents (`mesh-research`, `mesh-coder-s2`, `mesh-coder-s3`, `mesh-coder-s4`, `mesh-coder-s5`, `mesh-ui`, `mesh-checker`) for all models hosted in OpenCode (Google AI Ultra Gemini 4, OpenCode Go, etc.). They execute as first-class native OpenCode child sessions with live progress and diffs in both CLI and Desktop.
- Use MCP `mesh_delegate` only when delegating to an external CLI harness outside OpenCode (e.g. Codex CLI `gpt-6.2-sol#max`, Antigravity, Claude Code) or when isolated `worktree: true` branch execution is needed. Pass screenshots/files via `attachments: [...]`, and use `mesh_wait` if a long-running call detaches with `status: "running"`.
- Pass `chatId` (your session ID) when calling MCP `mesh_research`, `mesh_delegate`, `mesh_wait`, or `mesh_monitor` (also enforced automatically by the OpenCode hook plugin). Each chat only sees its own subagents, while the left-sidebar/global Agent Mesh dashboard shows all chats.
- Use MCP `mesh_presets` (`list` | `apply` | `save` | `delete`) to switch presets (e.g. `opencode-ultra`, `antigravity-20`, `antigravity-100`); switching automatically regenerates all `~/.config/opencode/agents/mesh-*.md` native subagents.
