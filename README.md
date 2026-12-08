# agent-mesh

Переносимое TypeScript/Bun-ядро, stdio MCP-сервер и готовый пакет инженерных скиллов для мультиагентного делегирования, не привязанный к одному главному агенту.

Сейчас можно использовать **Antigravity** (по подписке Google) как главный мозг, делегируя ресёрч, рутинный кодинг и независимое ревью в **любые модели, настроенные в OpenCode** (а также `claude` / `codex`) с авто-фолбэком по квотам и изолированными `git worktree`. При переезде на **OpenCode** в будущем ядро и набор скиллов остаются теми же — меняется только тонкий адаптер хоста.

## Что внутри

- `src/config.ts` — загрузка и Zod-валидация профилей (`~/.agent-mesh/profiles.json` → fallback `config/profiles.example.json`), резолв ролей (`research`, `coder_routine`, `checker`) и защита `neverDowngrade`.
- `src/quota.ts` — персистентный трекинг `429`/лимитов (`~/.agent-mesh/state/quota.json`), экспоненциальный cooldown (`5 → 15 → 30 → 60` мин) и выбор доступных целей.
- `src/runners/` — адаптеры под `opencode run --format json --model ... --variant ... --agent ...`, `claude`, `codex` + оркестратор `executeWithFallback`.
- `src/worktree.ts` — изолированные `git worktree` под `~/.agent-mesh/worktrees/` для параллельных задач.
- `src/mcp/server.ts` — MCP-сервер (`mesh_list_models`, `mesh_research`, `mesh_delegate`).
- `src/installer.ts` & `src/cli.ts` — развёртывание 1 командой (`setup`) без внешних зависимостей и офлайн.
- `skills/superpowers/` — завендоренный проверенный срез скиллов из [`obra/superpowers`](https://github.com/obra/superpowers) (`brainstorming`, `writing-plans`, `subagent-driven-development`, `test-driven-development`, `systematic-debugging`, `requesting-code-review`, `receiving-code-review`, `verification-before-completion`, `finishing-a-development-branch`).
- `adapters/antigravity/` — плагин для Antigravity (`plugin.json`, `mcp_config.json`, `rules/AGENTS.md` мост к `mesh_*`, `skills/agent-mesh/SKILL.md`).
- `adapters/opencode/` — профили агентов (`research.md`, `coder.md`, `checker.md`), мост `AGENTS.mesh-bridge.md` и пример MCP-подключения для OpenCode.

## Установка 1 командой (офлайн, без внешних зависимостей)

```bash
bun install

# Развернуть конфиг, плагин Antigravity (MCP + мост + все скиллы) и агентов/скиллы OpenCode
bun src/cli.ts setup

# Проверить статус ролей, завендоренные скиллы и доступные модели OpenCode
bun src/cli.ts status
```

По умолчанию `setup` не перезаписывает уже существующий `~/.agent-mesh/profiles.json` (если нужно сбросить — передай `--force`).

## Интерактивный TUI (`bun src/cli.ts tui`)

Полноэкранный терминальный дашборд на Ink (переносимый — не зависит от Antigravity/OpenCode):

```bash
bun src/cli.ts tui
```

- **`[1] Roles & Models`** — правка `~/.agent-mesh/profiles.json` на лету: приоритет цепочки (`[` / `]`), переключение `variant` (`v`, с защитой `neverDowngrade`), добавление любой модели из `opencode models` с живым поиском (`a`), удаление (`x`), флаги `readOnly` (`o`) и `neverDowngrade` (`n`).
- **`[2] Quota & Cooldowns`** — активные лимиты из `~/.agent-mesh/state/quota.json`, сброс одного (`r`) или всех (`R`) cooldown-ов.
- **`[3] Ledger & Stats`** — агрегаты по вызовам, токенам, стоимости и задержкам из `~/.agent-mesh/logs/ledger.jsonl` (авто-обновление каждые 2.5 сек).

## Мост между Superpowers и `agent-mesh`

Правило [adapters/antigravity/rules/AGENTS.md](adapters/antigravity/rules/AGENTS.md) (и [adapters/opencode/AGENTS.mesh-bridge.md](adapters/opencode/AGENTS.mesh-bridge.md) для OpenCode) стыкует этапы Superpowers с ролями `agent-mesh`:
- **Исследование (`brainstorming`, `writing-plans`):** уходит в `mesh_research` на быстрые/дешёвые модели OpenCode.
- **Реализация (`subagent-driven-development`):** уходит в `mesh_delegate` (`role: "coder_routine"`, `worktree: true`).
- **Ревью (`requesting-code-review`):** уходит в `mesh_delegate` (`role: "checker"`, `neverDowngrade: true`).

## Ручное обновление Superpowers (опционально)

Скиллы завендорены в репо и не тянут ничего на лету. Если когда-нибудь захочешь подтянуть свежий срез из `obra/superpowers`:

```bash
bun src/cli.ts sync-superpowers
git diff skills/superpowers
```

## Переезд с Antigravity на OpenCode

Ядро (`~/.agent-mesh/profiles.json`, `state/quota.json`, `logs/ledger.jsonl`, `src/mcp/server.ts`) и скиллы в `~/.config/opencode/skills/` уже готовы:
1. Подключите `agent-mesh` в `opencode.json` по примеру из [adapters/opencode/opencode.mcp.example.json](adapters/opencode/opencode.mcp.example.json).
2. Добавьте `google/...` модели в `~/.agent-mesh/profiles.json` по мере появления поддержки в OpenCode.

## Разработка

```bash
./node_modules/.bin/tsc --noEmit
bun test
```
