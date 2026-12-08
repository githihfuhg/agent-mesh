# agent-mesh

Переносимое TypeScript/Bun-ядро и stdio MCP-сервер для мультиагентного делегирования, не привязанное к одному главному агенту.

Сейчас можно использовать **Antigravity** (по подписке Google) как главный мозг, делегируя ресёрч, рутинный кодинг и независимое ревью в **любые модели, настроенные в OpenCode** (а также `claude` / `codex`) с авто-фолбэком по квотам и изолированными `git worktree`. При переезде на **OpenCode** в будущем ядро остаётся тем же — меняется только тонкий адаптер хоста.

## Архитектура

- `src/config.ts` — загрузка и Zod-валидация профилей (`~/.agent-mesh/profiles.json` → fallback `config/profiles.example.json`), резолв ролей (`research`, `coder_routine`, `checker`) и защита `neverDowngrade`.
- `src/quota.ts` — персистентный трекинг `429`/лимитов (`~/.agent-mesh/state/quota.json`), экспоненциальный cooldown (`5 → 15 → 30 → 60` мин) и выбор доступных целей.
- `src/runners/` — адаптеры под `opencode run --format json --model ... --variant ... --agent ...`, `claude`, `codex` + оркестратор `executeWithFallback`.
- `src/worktree.ts` — изолированные `git worktree` под `~/.agent-mesh/worktrees/` для параллельных задач.
- `src/mcp/server.ts` — MCP-сервер (`mesh_list_models`, `mesh_research`, `mesh_delegate`).
- `src/cli.ts` — CLI (`status`, `models`, `init-config`, `install-adapters`, `research`, `delegate`).
- `adapters/antigravity/` — готовый плагин для Antigravity (`plugin.json`, `mcp_config.json`, `SKILL.md`).
- `adapters/opencode/` — профили агентов (`research.md`, `coder.md`, `checker.md`) и пример MCP-подключения для OpenCode.

## Быстрый старт

```bash
bun install

# 1. Скопировать пример конфига в ~/.agent-mesh/profiles.json и при желании поправить модели
bun src/cli.ts init-config

# 2. Проверить статус ролей и доступные модели OpenCode
bun src/cli.ts status

# 3. Установить адаптеры (symlink плагина в Antigravity + агенты в ~/.config/opencode/agents)
bun src/cli.ts install-adapters
```

## Переезд с Antigravity на OpenCode

Ядро (`~/.agent-mesh/profiles.json`, `state/quota.json`, `logs/ledger.jsonl`, `src/mcp/server.ts`) переписывать не нужно:
1. Подключите `agent-mesh` в `opencode.json` по примеру из [adapters/opencode/opencode.mcp.example.json](adapters/opencode/opencode.mcp.example.json).
2. Добавьте `google/...` модели в `~/.agent-mesh/profiles.json` по мере появления поддержки в OpenCode.

## Разработка

```bash
bun run typecheck
bun test
```
