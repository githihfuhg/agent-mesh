# agent-mesh

[English](README.md) | **Русский**

Переносимое TypeScript/Bun-ядро, stdio MCP-сервер, набор хуков и пакет инженерных скиллов для мультиагентного делегирования, не привязанный к одному главному клиенту.

`agent-mesh` позволяет использовать выбранный клиент (например, **Antigravity**, **Codex**, **OpenCode** или **Claude Code**) как «тонкий оркестратор» и делегировать ресёрч, реализацию, UI-задачи, ручное QA и независимое ревью в любые установленные провайдеры (`opencode`, `codex`, `antigravity` через `agy` CLI, `claude`, `ollama`) с изоляцией ошибок авторизации и квот, роутером сложности (`1..5`), изолированными `git worktree`, пулами квот, локальным Web UI и TUI.

---

## Быстрый старт и установка

### 1. Установка зависимостей и сборка интерфейсов

```bash
bun install
```

Если нужны локальный Web UI (`agent-mesh ui`), MCP App-панели мониторинга или плагин OpenCode Monitor, установите зависимости фронтенда и соберите бандлы:

```bash
cd web && bun install && cd ..
bun run build:ui
bun run build:mcp-app
bun run build:opencode-monitor
```

Для установки монитора непосредственно в OpenCode используется:

```bash
bun run install:opencode-monitor
```

### 2. Первичная настройка (`setup`)

```bash
bun src/cli.ts setup
```

Команда `setup` выполняет следующие действия:

1. Создаёт `~/.agent-mesh/profiles.json` из `config/profiles.example.json` (если файл ещё отсутствует).
2. Устанавливает глобальный шим `/opt/homebrew/bin/agent-mesh` (или `~/.local/bin/agent-mesh`, если `/opt/homebrew/bin` недоступен для записи), чтобы команда `agent-mesh` работала из любой директории.
3. Устанавливает адаптеры:
   - **Antigravity**: плагин `agent-mesh` (MCP-конфиг, правила `rules/AGENTS.md` и 10 скиллов: `agent-mesh` + 9 завендоренных скиллов из `obra/superpowers`).
   - **OpenCode**: агенты, нативные субагенты `@mesh-*`, 10 скиллов, глобальные инструкции `AGENTS.agent-mesh.md` и слияние конфигурации OpenCode (CLI + Desktop).
4. Устанавливает хуки для всех четырёх клиентов (`antigravity`, `opencode`, `codex`, `claude`). Для **Codex** и **Claude** команда `setup` ставит только хуки — локальный плагин Codex подключается отдельно (см. ниже).

---

## Команды CLI (`src/cli.ts`)

| Команда | Назначение |
| --- | --- |
| `agent-mesh ui [--port <n>] [--no-open]` | Локальный Web UI (по умолчанию `http://127.0.0.1:4173`) |
| `agent-mesh tui` | Терминальный дашборд на Ink |
| `agent-mesh setup [--antigravity] [--opencode] [--codex] [--claude] [--force]` | Полная настройка: конфиг, глобальный шим, адаптеры и хуки |
| `agent-mesh status` | Роли, обнаруженные провайдеры, статус авторизации, активные cooldowns, скиллы и worktree |
| `agent-mesh quota [--refresh] [--json]` | Сводка по пулам квот и активным ограничениям |
| `agent-mesh models` | Список доступных моделей по всем обнаруженным провайдерам |
| `agent-mesh presets [list\|use <id>\|save <id> [--name <n>] [--description <d>]\|delete <id>]` | Управление встроенными и пользовательскими пресетами (также доступен алиас `preset`) |
| `agent-mesh chats [list\|rename <chatId\|prefix> "<title>"\|reset <chatId\|prefix>\|sync]` | Список чатов, ручное переименование, сброс и синхронизация заголовков с хостами |
| `agent-mesh hook <antigravity\|claude\|codex\|opencode> [pre-tool]` | Обработчик хуков клиентов |
| `agent-mesh install-hooks [--antigravity] [--opencode] [--codex] [--claude]` | Установка только хуков для выбранных (или всех) клиентов |
| `agent-mesh route [--role <r>] "<task>"` | Проверка решения роутера сложности (`1..5`) без запуска задачи |
| `agent-mesh sync-context` | Синхронизация скиллов между клиентами |
| `agent-mesh worktrees [list\|clean] [--branches] [--older-than <hours>]` | Просмотр и очистка управляемых `git worktree` |
| `agent-mesh init-config [--force]` | Создание/перезапись `~/.agent-mesh/profiles.json` |
| `agent-mesh install-adapters [--antigravity] [--opencode] [--codex] [--claude] [--force]` | Установка адаптеров (Antigravity / OpenCode) и хуков |
| `agent-mesh sync-superpowers [--ref <branch-or-tag>]` | Обновление завендоренных скиллов `obra/superpowers` |
| `agent-mesh research --cwd <dir> [--role <r>] [--runner <runner>] [--model <p/m>] [--variant <v>] [--skill <name>] [--no-inherit] "<query>"` | Запуск read-only ресёрч-субагента из CLI |
| `agent-mesh delegate --cwd <dir> [--role <r\|auto\|ui_design>] [--auto-route] [--runner <runner>] [--model <p/m>] [--variant <v>] [--skill <name>] [--no-inherit] [--worktree] [--keep-worktree] "<task>"` | Делегирование задачи субагенту из CLI |

---

## Интеграции и плагины

### Antigravity

- Плагин устанавливается автоматически через `bun src/cli.ts setup` (или `install-adapters --antigravity`).
- Подключает MCP-сервер `agent-mesh`, глобальные правила оркестрации `AGENTS.md`, 10 скиллов и хуки.
- Поддерживает встроенные MCP App-панели мониторинга: боковую панель текущего чата (`ui://agent-mesh/subagents.html`) и глобальную панель всех чатов (`ui://agent-mesh/global.html`).

### Codex

Локальный плагин Codex (версия `0.3.2`, каталог `adapters/codex`) использует тот же MCP-сервер `agent-mesh` и хуки, установленные командой `setup`. Выполните из корня репозитория:

```bash
codex mcp get agent-mesh || codex mcp add agent-mesh -- "$(command -v bun)" "$PWD/src/mcp/server.ts"
codex plugin marketplace add "$PWD/adapters/codex"
codex plugin add agent-mesh@agent-mesh-local
codex plugin list --marketplace agent-mesh-local --json
```

- Сохранённые профили применяются к новым вызовам без перезапуска конфигурации. Защищённые роли (например, `checker`) сохраняют свою цепочку моделей даже при авто-роутинге; для явного разового переопределения в MCP передавайте `overrideRole: true` вместе с целевой моделью.
- Цепочка фолбэков судьи редактируется в Web UI во вкладке **Router**.
- После обновлений исходного кода пересобирайте интерфейсы и переподключайте активные MCP-клиенты:
  ```bash
  bun run build:ui && bun run build:mcp-app && bun run build:opencode-monitor
  ```
- [OpenAI MCP entrypoints](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md) открывают панель **Agent Mesh** в треде и глобальной навигации на поддерживаемых хостах. Если хост не передаёт ID треда, вызовите `mesh_monitor` в чате или выберите чат в панели вручную. Локальные сборки Codex могут показывать только MCP-инструменты без встроенного UI.

### OpenCode

- Для работы с моделями **Google AI Ultra** через OpenCode требуется версия CLI не ниже `2.5.1` (`MIN_GOOGLE_ULTRA_OPENCODE_VERSION` в `src/providers.ts`).
- Для установки плагина мониторинга выполните из корня репозитория:
  ```bash
  bun run install:opencode-monitor
  ```
  Плагин собирается и устанавливается в `~/.config/opencode/plugins/agent-mesh-monitor`. Повторяйте команду после обновлений кода или переноса директории репозитория (переключение пресетов обращается к CLI этого чекаута). Если плагин не подхватился сразу, откройте новую сессию или перезапустите OpenCode.
- **OpenCode Desktop**: использует экспериментальный GUI API; откройте **Agent Mesh** в боковой панели сессии. Строки запусков раскрываются для просмотра последнего вывода, а вкладка **All chats** включает локальные запуски других клиентов.
- **OpenCode TUI**: показывает сводку по сессии в сайдбаре и предоставляет слэш-команды `/mesh` (детали текущей сессии), `/mesh-all` (все чаты) и `/mesh-preset` (переключение глобального пресета).
- Оба режима читают только локальное состояние Agent Mesh с интервалом опроса **2 секунды**: кэшированные квоты, активные запуски и до **100** недавних завершённых запусков в текущей сессии (**12** в режиме **All chats**), с превью вывода до **3 500** символов. Состояние удалённых серверов OpenCode не зеркалируется.

### Нативные субагенты в панелях мониторинга

Панели Agent Mesh отображают дочерние запуски, созданные самим хостом, рядом с запусками Mesh:

- Метка **Native** обозначает дочерние записи хоста с `op === "native"`. Их жизненный цикл полностью управляется хостом (отображаются только на чтение), и они не занимают слоты Agent Mesh.
- Стрелки (`↳`) показывают глубину вложенности; при раскрытии строки доступны вывод, счётчики токенов и скорость генерации (`tok/s`). Отсутствующий статус хода отображается как **Unknown**.
- Для **Codex** и **OpenCode** дочерние сессии и история ходов читаются напрямую из локальных SQLite-баз (в глобальном обзоре — до 100 последних дочерних записей на каждый локальный хост).
- Для **Antigravity** обнаружение использует переменные окружения `ANTIGRAVITY_LS_ADDRESS` и `ANTIGRAVITY_CSRF_TOKEN` (обращение к `ConversationService`, возвращающему родительский ID и временные метки). Недоступные или несовместимые источники безопасно пропускаются.
- Ответ модельного MCP-инструмента `mesh_monitor` остаётся строго **Mesh-only** — нативные субагенты отображаются только в UI-панелях при обновлении снимка.

---

## Ключевые возможности

### Провайдеры, авторизация и изоляция ошибок

- Автоматическое обнаружение (`src/providers.ts`, `src/quota.ts`):
  - `opencode` (`opencode models`, включая проверку версии OpenCode `>= 2.5.1` для Google AI Ultra),
  - `codex` (`codex login status` + `~/.codex/models_cache.json`),
  - `antigravity` (`agy models`),
  - `claude`,
  - локальный `ollama`.
- Классификация ошибок (`ErrorKind`): `not_installed`, `auth_error`, `rate_limited`, `timeout`, `execution_error` (и `none` при успехе).
  - `auth_error` (`401`/`403`/истёкшая сессия) вызывает мгновенный фолбэк и подсказывает команду починки (`codex login`, `opencode auth login`, `claude auth login`, `agy`, `ollama serve`).
  - Для `opencode` ошибки авторизации изолируются по суб-провайдеру (`opencode-provider:<subprovider>`), не блокируя остальные модели OpenCode.
  - `rate_limited` (`429`/лимит квоты) переводит цель в экспоненциальный cooldown по лестнице `5 → 15 → 30 → 60` минут; если провайдер явно вернул время сброса (`Resets in ...`, `Retry-After`, ISO-время), используется оно (в пределах от 30 секунд до 24 часов).
  - Для пуловых провайдеров (`antigravity`, `codex`, `claude`, а также при явных сообщениях об исчерпании пула) применяется cooldown уровня всего пула квот.

### Роутер сложности (`1..5`) и маршрутизация UI

Настраивается в `profiles.json -> router` (`src/router.ts`):

- `router.enabled`, `router.judge` и `router.judgeFallback` — быстрая модель-судья и её резервная цепочка.
- `router.uiRoute` — отдельная ветка для визуальных/фронтенд-задач (`ui_design`).
- `scoreMap` (`1..5`) — привязка каждого уровня сложности к целевой модели, `variant` и фолбэкам. Уровень рассуждения для `score 5` зависит от выбранного пресета:
  - в `opencode-ultra` используется `variant: "max"` (`google/gemini-4-neon`),
  - в `antigravity-20` и `antigravity-100` используется `gemini-4-neon-xhigh`,
  - в базовом `config/profiles.example.json` используется `variant: "high"` (`codex` / `gpt-6.2-sol`).
- Гарды и политики:
  - `minDowngradeConfidence` — удержание текущего/запрошенного уровня при низкой уверенности судьи;
  - `minCodingScore`, `minCheckerScore`, `riskEscalationThreshold` — минимальные пороги и эскалация при высоком риске;
  - `neverDowngrade` (включено для `checker`) — запрещает понижение роли до дешёвых уровней;
  - сохранение роли `manual_tester` при авто-роутинге (кроме эскалации по высокому риску);
  - переиспользование кэшированного вердикта судьи из хука (`hook-judge-cache.json`).

### Роли и встроенные пресеты

Стандартные роли: `research` (read-only), `coder_routine`, `ui_design`, `manual_tester`, `checker` (read-only, `neverDowngrade: true`).

Встроенные пресеты лежат в `config/presets/`:
- `antigravity-20` — экономия квоты Antigravity $20 (OpenCode Go для ресёрча, судьи и Score 1–2; Antigravity для Score 3–5 и UI; Codex read-only для `checker`);
- `antigravity-100` — максимальное качество на Gemini/Opus для Antigravity $100 (OpenCode Go остаётся read-only; Gemini Helium/Neon + Opus на Score 2–5; Codex для `checker`);
- `opencode-ultra` — нативная конфигурация OpenCode CLI + Desktop с Google AI Ultra и OpenCode Go (компилирует роли и уровни в `@mesh-*` субагенты).

Пользовательские пресеты сохраняются в `~/.agent-mesh/presets/` и могут переопределять встроенные.

### Пулы квот, слоты, очередь и учёт расхода

- Мониторинг пулов квот (`src/quota-monitor.ts`, `src/quota-pools.ts`), масштабирование по скорости расхода (burn-rate) и резервные пороги (reserve floors).
- Межпроцессные файловые блокировки и аренда слотов параллелизма (`src/slots.ts`) с очередью и переливом (spillover) на резервные цели.
- Журнал запусков (`logs/ledger.jsonl`) с учётом токенов, стоимости и скорости вывода (`tok/s`, `src/ledger.ts`, `src/speed.ts`).

### Хуки и гарды «тонкого оркестратора»

`src/hooks.ts` предоставляет pre-tool и маршрутизирующие хуки для `antigravity`, `opencode`, `codex` и `claude`:
- подсказки по маршрутизации от судьи и состоянию квот с кэшированием и бюджетом вызовов судьи;
- автоматическая привязка `chatId` к текущей сессии;
- блокировка прямых вызовов моделью app-only (`mesh_app_*`) и глобальных UI-инструментов.

### Изоляция, контекст и фоновые запуски

- **Git worktrees** (`src/worktree.ts`): опциональная изоляция ветки на запуск (`worktree: true`) с автоочисткой каталогов и пустых веток.
- **Вложения** (`src/attachments.ts`): передача скриншотов, макетов, PDF и референсных файлов в субагенты.
- **Наследование контекста** (`src/context.ts`): автоматическая передача индекса скиллов, релевантных скиллов, правил проекта и моста MCP-серверов в целевые раннеры.
- **Авто-отсоединение и `mesh_wait`**: длительные субагенты автоматически переходят в фон до таймаута MCP-вызова и дожидаются завершения через `mesh_wait({ runId, chatId })`.
- **Изоляция по чатам**: каждый чат видит только свои субагенты и логи; глобальная панель объединяет все чаты.

---

## MCP-инструменты и ресурсы (`src/mcp/server.ts`)

### Инструменты для агентов

| Инструмент | Описание |
| --- | --- |
| `mesh_list_models` | Роли, конфигурация роутера, политика наследования, скиллы, worktrees, cooldowns, ошибки авторизации и список моделей провайдеров |
| `mesh_research` | Read-only ресёрч-субагент для анализа кода, логов и зависимостей |
| `mesh_delegate` | Делегирование реализации, UI, QA или ревью с поддержкой `role`, `autoRoute`, `worktree`, `skills`, `attachments` |
| `mesh_wait` | Ожидание завершения фонового запуска по `runId` и `chatId` с хвостом лога |
| `mesh_monitor` | Состояние субагентов текущего чата (Mesh-only) и привязка боковой панели |
| `mesh_global_monitor` | Точка входа глобального монитора всех чатов |
| `mesh_presets` | Просмотр, применение, сохранение и удаление пресетов (`list` / `apply` / `save` / `delete`) |
| `mesh_cleanup_worktrees` | Очистка оставшихся `git worktree` под `~/.agent-mesh/worktrees` |

### App-only инструменты и UI-ресурсы

Используются встроенными панелями мониторинга (не предназначены для прямого вызова моделью):

- Инструменты: `mesh_app_snapshot`, `mesh_app_list_chats`, `mesh_app_run_log`, `mesh_app_apply_preset`, `mesh_app_rename_chat`.
- MCP App ресурсы: `ui://agent-mesh/subagents.html` (панель чата) и `ui://agent-mesh/global.html` (глобальная панель).

---

## Локальный Web UI и TUI

### Web UI (`agent-mesh ui`)

Собирается из `web/src` в `web/dist` (`bun run build:ui`) и раздаётся сервером `src/web/server.ts` (по умолчанию `http://127.0.0.1:4173`). Содержит **6 вкладок**:

1. **Providers** — обнаруженные провайдеры, статус авторизации, модели и пересканирование.
2. **Roles** — управление ролями, цепочками моделей, пресетами и параметрами параллелизма.
3. **Router** — настройки судьи, фолбэков, `scoreMap` (`1..5`), `uiRoute` и живой тестер промптов.
4. **Context** — политика наследования скиллов/правил/MCP и синхронизация между клиентами.
5. **Quota** — пулы квот, активные cooldowns/блокировки и сброс ограничений.
6. **Activity** — история запусков, журнал расхода (ledger), активные worktree и очистка.

### TUI (`agent-mesh tui`)

Клавиатурный терминальный интерфейс на Ink (`src/tui/App.tsx`) с **3 вкладками** (переключение клавишами `1`–`3` или `Tab`, выход — `q`):

1. **Roles & Models**
2. **Quota & Cooldowns**
3. **Ledger & Stats**

---

## Конфигурация и хранилище состояния

Базовая директория данных — `~/.agent-mesh` (можно переопределить переменной окружения `AGENT_MESH_HOME`). Пример конфигурации находится в `config/profiles.example.json`.

Основные файлы и каталоги внутри `AGENT_MESH_HOME`:

- `profiles.json` — активный профиль ролей, роутера, наследования и политики worktree;
- `presets/` — пользовательские пресеты;
- `state/quota.json`, `state/quota-history.jsonl`, `state/quota-budget.json`, `state/quota-refresh.lock` — состояние cooldowns, история и бюджет пулов квот;
- `state/slots.json`, `state/slots.lock` — межпроцессная аренда слотов параллелизма;
- `state/active-runs.json`, `state/chats/`, `state/chat-titles.json` — активные/недавние запуски, срезы по чатам и заголовки чатов;
- `state/hook-judge-cache.json`, `state/hook-turn-state.json` — кэш судьи и состояние ходов хуков;
- `logs/ledger.jsonl`, `logs/runs/` — журнал расхода и полные логи запусков;
- `worktrees/`, `worktrees-meta.json` — управляемые `git worktree` и их метаданные.

---

## Структура репозитория

```text
agent-mesh/
├── src/
│   ├── cli.ts                  # CLI-интерфейс (agent-mesh)
│   ├── mcp/                    # stdio MCP-сервер и MCP App UI
│   ├── runners/                # Раннеры: opencode, codex, antigravity, claude, ollama
│   ├── tui/                    # Терминальный дашборд (Ink)
│   ├── web/                    # HTTP-сервер и API локального Web UI
│   ├── router.ts               # Роутер сложности 1..5 и UI-маршрутизация
│   ├── quota*.ts, slots.ts     # Квоты, пулы, cooldowns, слоты параллелизма
│   ├── hooks.ts                # Хуки и гарды тонкого оркестратора
│   ├── installer.ts            # setup, адаптеры, хуки и глобальный шим
│   ├── opencode-sync.ts        # Генерация нативных @mesh-* агентов OpenCode
│   ├── opencode-monitor.ts     # Логика плагина OpenCode Monitor
│   ├── native-monitor.ts       # Обнаружение нативных субагентов хостов
│   ├── context.ts, worktree.ts # Наследование контекста и git worktree
│   └── ledger.ts, runs.ts      # Журнал расхода, скорость и трекинг запусков
├── web/                        # React + Vite + Tailwind исходники Web UI (web/src -> web/dist)
├── adapters/                   # Адаптеры для antigravity, codex (плагин) и opencode
├── config/                     # profiles.example.json и встроенные пресеты (config/presets/)
├── scripts/                    # Сборка MCP App и сборка/установка OpenCode Monitor
├── skills/superpowers/         # Завендоренные инженерные скиллы obra/superpowers
└── test/                       # Автотесты (bun test)
```

---

## Разработка и проверка

```bash
bun run typecheck
bun test
bun run build:ui
bun run build:mcp-app
bun run build:opencode-monitor
```

---

## Лицензия и сторонние компоненты

Проект распространяется под лицензией **MIT** — см. [LICENSE](LICENSE).

Каталог `skills/superpowers/` содержит завендоренный набор инженерных скиллов из `obra/superpowers` (лицензия MIT — см. [skills/superpowers/LICENSE](skills/superpowers/LICENSE)).
