# agent-mesh

Переносимое TypeScript/Bun-ядро, stdio MCP-сервер и пакет инженерных скиллов для мультиагентного делегирования, не привязанный к одному главному агенту.

Сейчас можно использовать **Antigravity** (по подписке Google) как главный мозг, делегируя ресёрч, кодинг и ревью в **любые установленные провайдеры** (`opencode`, `codex`, `antigravity` через `agy` CLI, `claude`, `ollama`) с раздельной обработкой `429`/ошибок авторизации, настраиваемым роутером сложности (`1..5`), изолированными `git worktree` и локальным Web UI.

## Установка 1 командой (и глобальная команда `agent-mesh` в `PATH`)

```bash
bun install
bun src/cli.ts setup
```

`setup` автоматически:
1. Создаёт `~/.agent-mesh/profiles.json` (если ещё нет).
2. Ставит глобальный шим `/opt/homebrew/bin/agent-mesh` (или `~/.local/bin/agent-mesh`), чтобы из любой папки работали команды:
   - `agent-mesh ui` — локальный Web UI с мышкой (`http://127.0.0.1:4173`)
   - `agent-mesh status` — роли, автоопределённые провайдеры (`opencode`, `codex`, `antigravity`, `claude`, `ollama`), статус авторизации, cooldowns и скиллы
   - `agent-mesh models` — все доступные модели по каждому провайдеру
   - `agent-mesh route "описание задачи"` — тест судьи сложности на шкале `1..5`
   - `agent-mesh tui` — опциональный клавиатурный терминальный дашборд
3. Устанавливает плагин `agent-mesh` (MCP + мост `AGENTS.md` + 9 завендоренных скиллов `obra/superpowers`) в Antigravity и агентов/скиллы в OpenCode.

### Codex

The local plugin uses the existing Agent Mesh MCP server and the hooks installed by `setup`.
Run these commands from the repository root.

```bash
codex mcp get agent-mesh || codex mcp add agent-mesh -- "$(command -v bun)" "$PWD/src/mcp/server.ts"
codex plugin marketplace add "$PWD/adapters/codex"
codex plugin add agent-mesh@agent-mesh-local
codex plugin list --marketplace agent-mesh-local --json
```

Saved profiles apply to new calls. Checker and other protected roles keep their configured
chain even with automatic routing. For an explicit one-off MCP override, pass
`overrideRole: true` together with the requested target. Edit the judge chain under
**Router → Router fallback chain**. After source updates, rebuild both interfaces with
`bun run build:ui && bun run build:mcp-app` and reconnect existing MCP clients.

## Ключевые возможности

- **Автоопределение провайдеров и auth-ошибок** (`src/providers.ts`, `src/quota.ts`):
  - Сканирует `opencode` (`opencode models`), `codex` (`codex login status` + `~/.codex/models_cache.json`), `antigravity` (`agy models`), `claude` и локальный `ollama`.
  - Отделяет `not_installed`, `auth_error` (`401`/`403`/expired login → мгновенный фолбэк + команда починки вроде `codex login`), `rate_limited` (`429` → экспоненциальный cooldown `5 → 15 → 30 → 60` мин) и `execution_error`.
  - Для `opencode` auth-ошибки изолируются по суб-провайдеру (`opencode-provider:openai`), не блокируя бесплатные/альтернативные модели в OpenCode.
- **Настраиваемый роутер сложности `1..5`** (`src/router.ts`, `profiles.json -> router`):
  - Любая быстрая модель может быть судьёй (`router.judge`).
  - `scoreMap` (`1..5`) задаёт модель и степень рассуждения (`variant`) под каждый уровень сложности (по умолчанию даже на `5` используется `high`, а не `max`).
  - Гарды: `minDowngradeConfidence`, `minCodingScore`, `minCheckerScore` (для `checker` с `neverDowngrade`), `riskEscalationThreshold`.
- **Локальный Web UI (`agent-mesh ui`)** (`src/web/server.ts`, `src/web/ui.html`):
  - 4 вкладки: **Providers & Auth**, **Roles & Chains**, **Complexity Router (1–5) + Live Prompt Tester**, **Quota & Ledger**.

## Разработка

```bash
./node_modules/.bin/tsc --noEmit
bun test
```
