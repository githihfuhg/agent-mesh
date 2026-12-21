# agent-mesh

**English** | [Русский](README.ru.md)

A portable TypeScript/Bun core, a stdio MCP server, a set of hooks, and an engineering skills pack for multi-agent delegation that is not tied to any single host client.

`agent-mesh` lets you use your chosen client (for example, **Antigravity**, **Codex**, **OpenCode**, or **Claude Code**) as a "thin orchestrator" and delegate research, implementation, UI tasks, manual QA, and independent review to any installed providers (`opencode`, `codex`, `antigravity` via the `agy` CLI, `claude`, `ollama`) with isolation of auth and quota errors, a complexity router (`1..5`), isolated `git worktree`s, quota pools, a local Web UI, and a TUI.

---

## Quick start and installation

### 1. Install dependencies and build the interfaces

```bash
bun install
```

If you need the local Web UI (`agent-mesh ui`), the MCP App monitoring panels, or the OpenCode Monitor plugin, install the frontend dependencies and build the bundles:

```bash
cd web && bun install && cd ..
bun run build:ui
bun run build:mcp-app
bun run build:opencode-monitor
```

To install the monitor directly into OpenCode, use:

```bash
bun run install:opencode-monitor
```

### 2. Initial setup (`setup`)

```bash
bun src/cli.ts setup
```

The `setup` command does the following:

1. Creates `~/.agent-mesh/profiles.json` from `config/profiles.example.json` (if the file does not exist yet).
2. Installs the global shim `/opt/homebrew/bin/agent-mesh` (or `~/.local/bin/agent-mesh` if `/opt/homebrew/bin` is not writable), so the `agent-mesh` command works from any directory.
3. Installs the adapters:
   - **Antigravity**: the `agent-mesh` plugin (MCP config, `rules/AGENTS.md` rules, and 10 skills: `agent-mesh` + 9 vendored skills from `obra/superpowers`).
   - **OpenCode**: agents, native `@mesh-*` subagents, 10 skills, global `AGENTS.agent-mesh.md` instructions, and OpenCode config merging (CLI + Desktop).
4. Installs hooks for all four clients (`antigravity`, `opencode`, `codex`, `claude`). For **Codex** and **Claude**, `setup` only installs hooks — the local Codex plugin is connected separately (see below).

---

## CLI commands (`src/cli.ts`)

| Command | Purpose |
| --- | --- |
| `agent-mesh ui [--port <n>] [--no-open]` | Local Web UI (defaults to `http://127.0.0.1:4173`) |
| `agent-mesh tui` | Terminal dashboard built on Ink |
| `agent-mesh setup [--antigravity] [--opencode] [--codex] [--claude] [--force]` | Full setup: config, global shim, adapters, and hooks |
| `agent-mesh status` | Roles, detected providers, auth status, active cooldowns, skills, and worktrees |
| `agent-mesh quota [--refresh] [--json]` | Quota pools and active limits summary |
| `agent-mesh models` | List of available models across all detected providers |
| `agent-mesh presets [list\|use <id>\|save <id> [--name <n>] [--description <d>]\|delete <id>]` | Manage built-in and user presets (the `preset` alias is also available) |
| `agent-mesh chats [list\|rename <chatId\|prefix> "<title>"\|reset <chatId\|prefix>\|sync]` | List chats, rename manually, reset, and sync titles with hosts |
| `agent-mesh hook <antigravity\|claude\|codex\|opencode> [pre-tool]` | Client hook handler |
| `agent-mesh install-hooks [--antigravity] [--opencode] [--codex] [--claude]` | Install hooks only for the selected (or all) clients |
| `agent-mesh route [--role <r>] "<task>"` | Inspect the complexity router decision (`1..5`) without running the task |
| `agent-mesh sync-context` | Sync skills between clients |
| `agent-mesh worktrees [list\|clean] [--branches] [--older-than <hours>]` | View and clean up managed `git worktree`s |
| `agent-mesh init-config [--force]` | Create/overwrite `~/.agent-mesh/profiles.json` |
| `agent-mesh install-adapters [--antigravity] [--opencode] [--codex] [--claude] [--force]` | Install adapters (Antigravity / OpenCode) and hooks |
| `agent-mesh sync-superpowers [--ref <branch-or-tag>]` | Update the vendored `obra/superpowers` skills |
| `agent-mesh research --cwd <dir> [--role <r>] [--runner <runner>] [--model <p/m>] [--variant <v>] [--skill <name>] [--no-inherit] "<query>"` | Run a read-only research subagent from the CLI |
| `agent-mesh delegate --cwd <dir> [--role <r\|auto\|ui_design>] [--auto-route] [--runner <runner>] [--model <p/m>] [--variant <v>] [--skill <name>] [--no-inherit] [--worktree] [--keep-worktree] "<task>"` | Delegate a task to a subagent from the CLI |

---

## Integrations and plugins

### Antigravity

- The plugin is installed automatically via `bun src/cli.ts setup` (or `install-adapters --antigravity`).
- Registers the `agent-mesh` MCP server, the global orchestration rules in `AGENTS.md`, 10 skills, and hooks.
- Supports built-in MCP App monitoring panels: a sidebar for the current chat (`ui://agent-mesh/subagents.html`) and a global panel for all chats (`ui://agent-mesh/global.html`).

### Codex

The local Codex plugin (version `0.3.2`, directory `adapters/codex`) uses the same `agent-mesh` MCP server and the hooks installed by `setup`. Run the following from the repository root:

```bash
codex mcp get agent-mesh || codex mcp add agent-mesh -- "$(command -v bun)" "$PWD/src/mcp/server.ts"
codex plugin marketplace add "$PWD/adapters/codex"
codex plugin add agent-mesh@agent-mesh-local
codex plugin list --marketplace agent-mesh-local --json
```

- Saved profiles apply to new calls without restarting the config. Protected roles (such as `checker`) keep their model chain even with auto-routing; for an explicit one-off override in MCP, pass `overrideRole: true` along with the target model.
- The judge fallback chain is edited in the Web UI on the **Router** tab.
- After updating the source code, rebuild the interfaces and reconnect active MCP clients:
  ```bash
  bun run build:ui && bun run build:mcp-app && bun run build:opencode-monitor
  ```
- [OpenAI MCP entrypoints](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md) open the **Agent Mesh** panel in the thread and the global navigation on supported hosts. If the host does not pass the thread ID, call `mesh_monitor` in the chat or select a chat manually in the panel. Local Codex builds may show only MCP tools without the embedded UI.

### OpenCode

- Working with **Google AI Ultra** models through OpenCode requires CLI version `2.5.1` or newer (`MIN_GOOGLE_ULTRA_OPENCODE_VERSION` in `src/providers.ts`).
- To install the monitoring plugin, run the following from the repository root:
  ```bash
  bun run install:opencode-monitor
  ```
  The plugin is built and installed into `~/.config/opencode/plugins/agent-mesh-monitor`. Re-run the command after code updates or after moving the repository directory (preset switching calls the CLI of this checkout). If the plugin is not picked up right away, open a new session or restart OpenCode.
- **OpenCode Desktop**: uses an experimental GUI API; open **Agent Mesh** in the session sidebar. Run rows expand to show the latest output, and the **All chats** tab includes local runs from other clients.
- **OpenCode TUI**: shows a session summary in the sidebar and provides the slash commands `/mesh` (current session details), `/mesh-all` (all chats), and `/mesh-preset` (switch the global preset).
- Both modes read only local Agent Mesh state with a **2-second** polling interval: cached quotas, active runs, and up to **100** recent completed runs in the current session (**12** in **All chats** mode), with output previews up to **3,500** characters. Remote OpenCode server state is not mirrored.

### Native subagents in monitoring panels

Agent Mesh panels show child runs created by the host itself alongside Mesh runs:

- The **Native** label marks host child records with `op === "native"`. Their lifecycle is fully managed by the host (they are shown read-only) and they do not occupy Agent Mesh slots.
- Arrows (`↳`) show nesting depth; expanding a row reveals output, token counters, and generation speed (`tok/s`). A missing turn status is shown as **Unknown**.
- For **Codex** and **OpenCode**, child sessions and turn history are read directly from local SQLite databases (in the global overview, up to 100 recent child records per local host).
- For **Antigravity**, detection uses the `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` environment variables (calling `ConversationService`, which returns the parent ID and timestamps). Unavailable or incompatible sources are skipped safely.
- The response of the model-facing MCP tool `mesh_monitor` remains strictly **Mesh-only** — native subagents are shown only in the UI panels when the snapshot refreshes.

---

## Key features

### Providers, auth, and error isolation

- Automatic detection (`src/providers.ts`, `src/quota.ts`):
  - `opencode` (`opencode models`, including the `>= 2.5.1` OpenCode version check for Google AI Ultra),
  - `codex` (`codex login status` + `~/.codex/models_cache.json`),
  - `antigravity` (`agy models`),
  - `claude`,
  - local `ollama`.
- Error classification (`ErrorKind`): `not_installed`, `auth_error`, `rate_limited`, `timeout`, `execution_error` (and `none` on success).
  - `auth_error` (`401`/`403`/expired session) triggers an immediate fallback and suggests a fix command (`codex login`, `opencode auth login`, `claude auth login`, `agy`, `ollama serve`).
  - For `opencode`, auth errors are isolated per sub-provider (`opencode-provider:<subprovider>`), without blocking the other OpenCode models.
  - `rate_limited` (`429`/quota limit) moves the target into an exponential cooldown along the `5 → 15 → 30 → 60` minute ladder; if the provider explicitly returns a reset time (`Resets in ...`, `Retry-After`, ISO time), that value is used (clamped between 30 seconds and 24 hours).
  - For pooled providers (`antigravity`, `codex`, `claude`, and whenever there are explicit pool-exhaustion messages), a pool-wide quota cooldown is applied.

### Complexity router (`1..5`) and UI routing

Configured in `profiles.json -> router` (`src/router.ts`):

- `router.enabled`, `router.judge`, and `router.judgeFallback` — the fast judge model and its fallback chain.
- `router.uiRoute` — a separate branch for visual/frontend tasks (`ui_design`).
- `scoreMap` (`1..5`) — maps each complexity level to a target model, `variant`, and fallbacks. The reasoning level for `score 5` depends on the selected preset:
  - `opencode-ultra` uses `variant: "max"` (`google/gemini-4-neon`),
  - `antigravity-20` and `antigravity-100` use `gemini-4-neon-xhigh`,
  - the base `config/profiles.example.json` uses `variant: "high"` (`codex` / `gpt-6.2-sol`).
- Guards and policies:
  - `minDowngradeConfidence` — keeps the current/requested level when the judge's confidence is low;
  - `minCodingScore`, `minCheckerScore`, `riskEscalationThreshold` — minimum thresholds and high-risk escalation;
  - `neverDowngrade` (enabled for `checker`) — prevents downgrading the role to cheaper levels;
  - preserving the `manual_tester` role during auto-routing (except high-risk escalation);
  - reusing the cached judge verdict from the hook (`hook-judge-cache.json`).

### Roles and built-in presets

Standard roles: `research` (read-only), `coder_routine`, `ui_design`, `manual_tester`, `checker` (read-only, `neverDowngrade: true`).

Built-in presets live in `config/presets/`:
- `antigravity-20` — conserves Antigravity $20 quota (OpenCode Go for research, judge, and Score 1–2; Antigravity for Score 3–5 and UI; Codex read-only for `checker`);
- `antigravity-100` — maximum quality on Gemini/Opus for Antigravity $100 (OpenCode Go stays read-only; Gemini Helium/Neon + Opus on Score 2–5; Codex for `checker`);
- `opencode-ultra` — a native OpenCode CLI + Desktop configuration with Google AI Ultra and OpenCode Go (compiles roles and levels into `@mesh-*` subagents).

User presets are stored in `~/.agent-mesh/presets/` and can override built-in ones.

### Quota pools, slots, queue, and usage accounting

- Quota pool monitoring (`src/quota-monitor.ts`, `src/quota-pools.ts`), burn-rate scaling, and reserve floors.
- Cross-process file locks and concurrency slot leasing (`src/slots.ts`) with queueing and spillover to fallback targets.
- Run ledger (`logs/ledger.jsonl`) tracking tokens, cost, and output speed (`tok/s`, `src/ledger.ts`, `src/speed.ts`).

### Hooks and "thin orchestrator" guards

`src/hooks.ts` provides pre-tool and routing hooks for `antigravity`, `opencode`, `codex`, and `claude`:
- routing hints from the judge and quota state, with caching and a judge call budget;
- automatic `chatId` binding to the current session;
- blocking direct model calls to app-only (`mesh_app_*`) and global UI tools.

### Isolation, context, and background runs

- **Git worktrees** (`src/worktree.ts`): optional per-run branch isolation (`worktree: true`) with automatic cleanup of directories and empty branches.
- **Attachments** (`src/attachments.ts`): passing screenshots, mockups, PDFs, and reference files to subagents.
- **Context inheritance** (`src/context.ts`): automatically conveying the skills index, relevant skills, project rules, and MCP server bridges to target runners.
- **Auto-detach and `mesh_wait`**: long-running subagents automatically move to the background before the MCP call times out and are awaited via `mesh_wait({ runId, chatId })`.
- **Per-chat isolation**: each chat sees only its own subagents and logs; the global panel combines all chats.

---

## MCP tools and resources (`src/mcp/server.ts`)

### Agent tools

| Tool | Description |
| --- | --- |
| `mesh_list_models` | Roles, router config, inheritance policy, skills, worktrees, cooldowns, auth errors, and the provider model list |
| `mesh_research` | Read-only research subagent for analyzing code, logs, and dependencies |
| `mesh_delegate` | Delegate implementation, UI, QA, or review with support for `role`, `autoRoute`, `worktree`, `skills`, `attachments` |
| `mesh_wait` | Wait for a background run to finish by `runId` and `chatId`, with a log tail |
| `mesh_monitor` | State of the current chat's subagents (Mesh-only) and sidebar binding |
| `mesh_global_monitor` | Entry point for the all-chats global monitor |
| `mesh_presets` | View, apply, save, and delete presets (`list` / `apply` / `save` / `delete`) |
| `mesh_cleanup_worktrees` | Clean up leftover `git worktree`s under `~/.agent-mesh/worktrees` |

### App-only tools and UI resources

Used by the built-in monitoring panels (not intended for direct model invocation):

- Tools: `mesh_app_snapshot`, `mesh_app_list_chats`, `mesh_app_run_log`, `mesh_app_apply_preset`, `mesh_app_rename_chat`.
- MCP App resources: `ui://agent-mesh/subagents.html` (chat panel) and `ui://agent-mesh/global.html` (global panel).

---

## Local Web UI and TUI

### Web UI (`agent-mesh ui`)

Built from `web/src` into `web/dist` (`bun run build:ui`) and served by `src/web/server.ts` (defaults to `http://127.0.0.1:4173`). It contains **6 tabs**:

1. **Providers** — detected providers, auth status, models, and rescanning.
2. **Roles** — managing roles, model chains, presets, and concurrency settings.
3. **Router** — judge settings, fallbacks, `scoreMap` (`1..5`), `uiRoute`, and a live prompt tester.
4. **Context** — skills/rules/MCP inheritance policy and syncing between clients.
5. **Quota** — quota pools, active cooldowns/locks, and resetting limits.
6. **Activity** — run history, usage ledger, active worktrees, and cleanup.

### TUI (`agent-mesh tui`)

A keyboard-driven terminal interface on Ink (`src/tui/App.tsx`) with **3 tabs** (switch with `1`–`3` or `Tab`, quit with `q`):

1. **Roles & Models**
2. **Quota & Cooldowns**
3. **Ledger & Stats**

---

## Configuration and state storage

The base data directory is `~/.agent-mesh` (can be overridden with the `AGENT_MESH_HOME` environment variable). An example configuration lives in `config/profiles.example.json`.

Main files and directories inside `AGENT_MESH_HOME`:

- `profiles.json` — active profile for roles, router, inheritance, and worktree policy;
- `presets/` — user presets;
- `state/quota.json`, `state/quota-history.jsonl`, `state/quota-budget.json`, `state/quota-refresh.lock` — cooldown state, history, and quota pool budget;
- `state/slots.json`, `state/slots.lock` — cross-process concurrency slot leasing;
- `state/active-runs.json`, `state/chats/`, `state/chat-titles.json` — active/recent runs, per-chat slices, and chat titles;
- `state/hook-judge-cache.json`, `state/hook-turn-state.json` — judge cache and hook turn state;
- `logs/ledger.jsonl`, `logs/runs/` — usage ledger and full run logs;
- `worktrees/`, `worktrees-meta.json` — managed `git worktree`s and their metadata.

---

## Repository structure

```text
agent-mesh/
├── src/
│   ├── cli.ts                  # CLI interface (agent-mesh)
│   ├── mcp/                    # stdio MCP server and MCP App UI
│   ├── runners/                # Runners: opencode, codex, antigravity, claude, ollama
│   ├── tui/                    # Terminal dashboard (Ink)
│   ├── web/                    # HTTP server and API for the local Web UI
│   ├── router.ts               # Complexity router 1..5 and UI routing
│   ├── quota*.ts, slots.ts     # Quotas, pools, cooldowns, concurrency slots
│   ├── hooks.ts                # Thin orchestrator hooks and guards
│   ├── installer.ts            # setup, adapters, hooks, and global shim
│   ├── opencode-sync.ts        # Generation of native OpenCode @mesh-* agents
│   ├── opencode-monitor.ts     # OpenCode Monitor plugin logic
│   ├── native-monitor.ts       # Detection of native host subagents
│   ├── context.ts, worktree.ts # Context inheritance and git worktree
│   └── ledger.ts, runs.ts      # Usage ledger, speed, and run tracking
├── web/                        # React + Vite + Tailwind sources for the Web UI (web/src -> web/dist)
├── adapters/                   # Adapters for antigravity, codex (plugin), and opencode
├── config/                     # profiles.example.json and built-in presets (config/presets/)
├── scripts/                    # MCP App build and OpenCode Monitor build/install
├── skills/superpowers/         # Vendored engineering skills from obra/superpowers
└── test/                       # Automated tests (bun test)
```

---

## Development and verification

```bash
bun run typecheck
bun test
bun run build:ui
bun run build:mcp-app
bun run build:opencode-monitor
```

---

## License and third-party components

The project is distributed under the **MIT** license — see [LICENSE](LICENSE).

The `skills/superpowers/` directory contains a vendored set of engineering skills from `obra/superpowers` (MIT license — see [skills/superpowers/LICENSE](skills/superpowers/LICENSE)).
