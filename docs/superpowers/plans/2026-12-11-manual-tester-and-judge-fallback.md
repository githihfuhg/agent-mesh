# Manual Tester Role & Judge Fallbacks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a writable `manual_tester` agent role powered by cheap DeepSeek models (with `qa` hook intent and router preservation) and add configurable `router.judgeFallback` chains across config, router, hooks, presets, and the Web UI.

**Architecture:** Extend `RouterConfig` with optional `judgeFallback?: RunnerTarget[]` and share a quota-aware, deadline-bounded `runJudgeWithFallback` helper between `src/router.ts` (`classifyTask`) and `src/hooks.ts` (`evaluateHookPayloadAsync`). Add `manual_tester` as a first-class built-in role across presets, `opencode-sync` (`@mesh-tester`), hook intent `"qa"`, `applyRouterPolicy` preservation, MCP/adapter docs, and `web/src/views/RouterView.tsx`.

**Tech Stack:** TypeScript, Bun (`bun test`), Zod, React + Vite (`web/`).

**Spec:** [docs/superpowers/specs/2026-12-11-manual-tester-and-judge-fallback-design.md](docs/superpowers/specs/2026-12-11-manual-tester-and-judge-fallback-design.md)

## Global Constraints

- `manual_tester` must have `readOnly: false` and `maxConcurrency: 3` so it can launch dev/test servers, edit routine test configs, and invoke Playwright / Chrome DevTools MCP tools.
- `checker` must remain `readOnly: true` and `neverDowngrade: true` on strong models; never weaken it.
- Paid built-in presets (`antigravity-20`, `antigravity-100`, `opencode-ultra`) must contain no `*-free` models anywhere (including `judgeFallback` and `manual_tester`) and keep Codex strictly read-only in `checker`.
- `router.judgeFallback` must be optional (`RunnerTarget[] | undefined`) so existing `~/.agent-mesh/profiles.json` and custom user presets remain 100% backwards-compatible.
- Hook judge fallback execution must skip auth-blocked/cooling targets and stay within a bounded time budget so `PreInvocation` hooks never stall prompts.

## Review Focus

- Legacy `profiles.json` / user presets lacking `judgeFallback` or `roles.manual_tester` load without validation errors and handle missing `manual_tester` gracefully in hooks and router (covered in Tasks 1, 2, 3).
- Primary judge returning `ok: true` with non-JSON / unparseable output still triggers fallback to the next candidate in `judgeFallback` (covered in Tasks 2, 3).
- Auth-blocked or cooling primary judge is skipped immediately without calling `runTargetFn`, and if all candidates are cooling/blocked the judge fails open cleanly (covered in Tasks 2, 3).
- Explicit `role: "manual_tester"` with `autoRoute: true` preserves the cheap chain even on low-confidence or UI-like Playwright tasks, while still escalating to Tier 5 when `risky >= riskEscalationThreshold` (covered in Task 2).
- Hook judge fallback respects a bounded total deadline so slow primary timeouts do not multiply wall-clock latency across every fallback (covered in Task 3).

---

### Task 1: Config Schema, Types, Built-in Presets & Preset Summary

**Files:**
- Modify: `src/types.ts:5,123-132,236-247,312-322`
- Modify: `src/config.ts:90-105,160-175`
- Modify: `src/presets.ts:100-125`
- Modify: `config/profiles.example.json`
- Modify: `config/presets/antigravity-20.json`
- Modify: `config/presets/antigravity-100.json`
- Modify: `config/presets/opencode-ultra.json`
- Test: `test/config.test.ts`, `test/presets.test.ts`

**Interfaces:**
- Produces:
  - `RoleName` includes `"manual_tester"` (`src/types.ts`)
  - `RouterConfig.judgeFallback?: RunnerTarget[]` (`src/types.ts`, `src/config.ts`)
  - `JudgeSummary.matchedRoute?: "ui" | "score" | "role"` (`src/types.ts`)
  - `PresetSummary.judgeFallbackModels?: string[]` (`src/types.ts`, `src/presets.ts`)
  - Built-in presets & `profiles.example.json` define `roles.manual_tester` (`readOnly: false`, primary `opencode-go/deepseek-v4.1-flash`) and non-empty `router.judgeFallback`.

- [ ] **Step 1: Write failing tests in `test/config.test.ts` and `test/presets.test.ts`**

Add to `test/config.test.ts`:
- Assert `config/profiles.example.json` has `roles.manual_tester` with `readOnly: false`, primary `opencode` DeepSeek target, and `router.judgeFallback` with length >= 1.
- Assert `ProfilesConfigSchema.safeParse` succeeds both with `router.judgeFallback` present and with `router.judgeFallback` omitted (backwards compatibility).

Add to `test/presets.test.ts`:
- Include `...(router.judgeFallback ?? [])` in `allTargets` checked for no `free` / banned models across `antigravity-20` and `antigravity-100`.
- Assert `antigravity-20`, `antigravity-100`, and `opencode-ultra` all define `roles.manual_tester` (`readOnly === false`, `chain[0].model === "opencode-go/deepseek-v4.1-flash"`, no Codex targets) and non-empty `router.judgeFallback` (with no `free` models).
- Assert `listPresets()` populates `judgeFallbackModels` on presets that define `judgeFallback`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/config.test.ts test/presets.test.ts`
Expected: FAIL because `manual_tester` and `judgeFallback` are not yet defined.

- [ ] **Step 3: Update types, schema, `defaultRouterConfig`, `toSummary`, example config, and presets**

- In `src/types.ts`:
  - Add `"manual_tester"` to `RoleName`.
  - Add `judgeFallback?: RunnerTarget[];` to `RouterConfig`.
  - Add `judgeFallbackModels?: string[];` to `PresetSummary`.
  - Change `JudgeSummary.matchedRoute` to `"ui" | "score" | "role"`.
- In `src/config.ts`:
  - Add `judgeFallback: z.array(RunnerTargetSchema).optional()` to `RouterConfigSchema`.
  - In `defaultRouterConfig()`, add a `judgeFallback` entry (`{ runner: "opencode", agent: "research", model: "opencode-go/qwen3.8-flash", variant: "low", timeoutMs: 25_000 }`).
- In `src/presets.ts`:
  - In `toSummary()`, compute `judgeFallbackModels = (router.judgeFallback ?? []).map((t) => formatTarget(t))` and include it on the returned `PresetSummary` when non-empty.
- In `config/profiles.example.json`:
  - Add `roles.manual_tester` (`readOnly: false`, `maxConcurrency: 3`, chain: `opencode:opencode-go/deepseek-v4.1-flash#low` (`agent: "coder"`) → `opencode:opencode-go/qwen3.8-flash#low` (`agent: "coder"`)).
  - Add `router.judgeFallback`: `[{ runner: "opencode", agent: "research", model: "opencode-go/qwen3.8-flash", variant: "low", timeoutMs: 25000 }]`.
- In `config/presets/antigravity-20.json`:
  - Add `roles.manual_tester` (`readOnly: false`, `maxConcurrency: 3`, chain: `opencode:opencode-go/deepseek-v4.1-flash#high` (`agent: "coder"`) → `antigravity:gemini-4-hydrogen-medium` → `antigravity:gemini-4-neon-medium`).
  - Add `router.judgeFallback`: `[{ runner: "antigravity", model: "gemini-4-hydrogen-medium", timeoutMs: 25000 }]`.
- In `config/presets/antigravity-100.json`:
  - Add `roles.manual_tester` (`readOnly: false`, `maxConcurrency: 3`, chain: `opencode:opencode-go/deepseek-v4.1-flash#high` (`agent: "coder"`) → `antigravity:gemini-4-hydrogen-high` → `antigravity:gemini-4-neon-medium`).
  - Add `router.judgeFallback`: `[{ runner: "antigravity", model: "gemini-4-hydrogen-high", timeoutMs: 25000 }]`.
- In `config/presets/opencode-ultra.json`:
  - Add `roles.manual_tester` (`readOnly: false`, `maxConcurrency: 3`, chain: `opencode:opencode-go/deepseek-v4.1-flash#high` (`agent: "mesh-tester"`) → `opencode:google/gemini-4-hydrogen#high` (`agent: "mesh-tester"`)).
  - Add `router.judgeFallback`: `[{ runner: "opencode", agent: "mesh-research", model: "google/gemini-4-hydrogen", variant: "medium", timeoutMs: 25000 }]`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/config.test.ts test/presets.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/config.ts src/presets.ts config/profiles.example.json config/presets/antigravity-20.json config/presets/antigravity-100.json config/presets/opencode-ultra.json test/config.test.ts test/presets.test.ts
git commit -m "feat: add manual_tester role and router.judgeFallback to schema and presets"
```

---

### Task 2: Judge Fallback Runner & `manual_tester` Router Policy

**Files:**
- Modify: `src/router.ts:1-20,195-373`
- Test: `test/providers-router.test.ts`

**Interfaces:**
- Consumes: `RouterConfig.judgeFallback`, `JudgeSummary.matchedRoute`, `deduplicateTargets` (`src/config.ts`), `isCoolingDown`, `isPoolAuthBlocked`, `getPoolCooldownUntil`, `providerKey`, `targetKey`, `recordAuthError`, `recordRateLimit`, `recordSuccess` (`src/quota.ts`), `poolIdForTarget` (`src/quota-pools.ts`).
- Produces:
  - `export function resolveJudgeChain(routerConfig: RouterConfig): RunnerTarget[]`
  - `export interface JudgeFallbackAttempt { target: RunnerTarget; outcome: "ok" | "failed" | "invalid_output" | "skipped"; reason?: string }`
  - `export async function runJudgeWithFallback<T>(opts: { targets: RunnerTarget[]; prompt: string; cwd: string; runTargetFn: (req: RunRequest) => Promise<RunResult>; parse: (output: string) => T | null; totalTimeoutMs?: number; defaultAttemptTimeoutMs?: number; quotaState?: Record<string, QuotaEntry>; now?: number; recordQuota?: boolean; quotaPath?: string }): Promise<{ parsed: T | null; target?: RunnerTarget; fallbackUsed: boolean; attempts: JudgeFallbackAttempt[] }>`
  - Updated `classifyTask(...)` accepting optional `quotaState?: Record<string, QuotaEntry>` / `recordQuota?: boolean` / `quotaPath?: string` and returning `judge.judgeModel` set to the winning candidate's model.
  - Updated `applyRouterPolicy(...)` preserving `manual_tester` cheap chain (`matchedRoute: "role"`) unless `highRiskEscalated` is true.

- [ ] **Step 1: Write failing tests in `test/providers-router.test.ts`**

Add tests covering:
1. `classifyTask` falls back to `router.judgeFallback[0]` when primary judge returns `{ ok: false, rateLimited: true }` and records `judge.judgeModel` from the winning fallback target.
2. `classifyTask` falls back to `router.judgeFallback[0]` when primary judge returns `{ ok: true, output: "not valid json" }` (unparseable output).
3. `runJudgeWithFallback` skips a primary target whose provider/target is cooling down or auth-blocked in `quotaState` without invoking `runTargetFn` for it, and fails open (`parsed: null`) when all candidates are blocked/cooling.
4. `applyRouterPolicy` with `role: "manual_tester"` and normal/low-confidence/UI-like Playwright task (`score: 3, category: "ui", confidence: 0.4, risky: 0.1`) returns `roleConfig.chain` (`matchedRoute: "role"`) without promoting to `uiRoute` or `scoreMap["3"]`.
5. `applyRouterPolicy` with `role: "manual_tester"` and high-risk task (`risky: 0.9 >= riskEscalationThreshold`) still escalates to Tier 5 (`scoreMap["5"]`, `effectiveScore: 5`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/providers-router.test.ts`
Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement `resolveJudgeChain`, `runJudgeWithFallback`, and `manual_tester` policy in `src/router.ts`**

- `resolveJudgeChain(routerConfig)` returns `deduplicateTargets([routerConfig.judge, ...(routerConfig.judgeFallback ?? [])])`.
- `runJudgeWithFallback` iterates `opts.targets`:
  - Checks `quotaState` (if supplied) via `providerKey`, `targetKey`, `isPoolAuthBlocked`, `isCoolingDown`, `getPoolCooldownUntil`; skips blocked/cooling candidates with `outcome: "skipped"`.
  - Tracks elapsed wall time against `opts.totalTimeoutMs` (when provided); computes per-attempt timeout `Math.min(target.timeoutMs ?? defaultAttemptTimeoutMs, remainingMs)` and stops trying further candidates if `remainingMs < 1_000`.
  - Executes `opts.runTargetFn({ prompt, cwd, target, readOnly: true, timeoutMs })` inside try/catch.
  - On `res.ok && res.output`: calls `opts.parse(res.output)`; if non-null, optionally calls `recordSuccess` (when `opts.recordQuota` is true) and returns `{ parsed, target, fallbackUsed: executedIndex > 0 || attemptedIndex > 0, attempts }`; otherwise logs `outcome: "invalid_output"` and continues.
  - On failure/exception: when `opts.recordQuota` is true and `res.errorKind === "auth_error"` or `res.rateLimited`, calls `recordAuthError` / `recordRateLimit`; logs `outcome: "failed"` and continues.
- Update `applyRouterPolicy` to take optional 5th param `judgeModelOverride?: string` (defaults to `routerConfig.judge.model ?? routerConfig.judge.runner`).
  - After computing `highRiskEscalated`, if `role === "manual_tester" && !highRiskEscalated`, return `roleConfig.chain` directly with `matchedRoute: "role"`, `policyNote: "manual_tester role preserved"`, and `effectiveScore: parsed.score`.
- Update `classifyTask` to call `runJudgeWithFallback` on `resolveJudgeChain(routerConfig)` and pass the winning target's model (`target.model ?? target.runner`) to `applyRouterPolicy`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/providers-router.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/router.ts test/providers-router.test.ts
git commit -m "feat: add judge fallback runner and preserve manual_tester chain in router"
```

---

### Task 3: Hook `qa` Intent, Hook Judge Fallback & OpenCode `@mesh-tester` Sync

**Files:**
- Modify: `src/hooks.ts:41,502-616,667-893,1115-1190`
- Modify: `src/opencode-sync.ts:144-192,285-355`
- Test: `test/hooks.test.ts`, `test/opencode-native.test.ts`

**Interfaces:**
- Consumes: `resolveJudgeChain`, `runJudgeWithFallback` (`src/router.ts`), `Roles.manual_tester` (`src/types.ts`).
- Produces:
  - `HookIntent` includes `"qa"` (`src/hooks.ts`)
  - `export function selectHookJudgeChain(config: ProfilesConfig): RunnerTarget[]` (`src/hooks.ts`)
  - `resolveNativeSubagentName({ intent: "qa" })` returns `"mesh-tester"` (`src/opencode-sync.ts`)
  - `syncOpenCodeNativeSetup` generates `mesh-tester.md` (read-write) and lists `@mesh-tester` in `AGENTS.agent-mesh.md`.

- [ ] **Step 1: Write failing tests in `test/hooks.test.ts` and `test/opencode-native.test.ts`**

Add to `test/hooks.test.ts`:
1. `parseHookJudgeOutput` accepts `intent: "qa"`.
2. `buildHookAdviceFromVerdict` for `intent: "qa"` returns `recommendedTool: "mesh_delegate"`, `recommendedRole: "manual_tester"` and mentions the `manual_tester` primary model (and handles a legacy config without `roles.manual_tester` gracefully without throwing).
3. `evaluateHookPayloadAsync` with a failing/rate-limited primary judge automatically falls back to `router.judgeFallback[0]` and returns the fallback judge's verdict directive.
4. `evaluateHookPayloadAsync` skips a primary judge that is already cooling down in quota state and invokes `router.judgeFallback[0]` directly.
5. `evaluateHookPayloadAsync` respects `opts.timeoutMs` as a bounded total deadline when primary consumes almost the entire budget, failing open without hanging on subsequent fallbacks.

Add to `test/opencode-native.test.ts`:
1. `syncOpenCodeNativeSetup` generates `mesh-tester.md` (read-write, pinned to `opencode-go/deepseek-v4.1-flash#high` in `opencode-ultra`) and documents `@mesh-tester` in `AGENTS.agent-mesh.md`.
2. `buildHookAdviceFromVerdict` with `intent: "qa"` on `harness: "opencode"` when `manual_tester` primary is `opencode` recommends native `subagent_type: "mesh-tester"`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/hooks.test.ts test/opencode-native.test.ts`
Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement `qa` intent, `selectHookJudgeChain`, hook fallback execution, and `@mesh-tester` sync**

- In `src/hooks.ts`:
  - Add `"qa"` to `HookIntent` and `VALID_INTENTS`.
  - In `buildHookJudgePrompt`: add `'- "qa": manual/interactive testing, Playwright or Chrome DevTools browser verification, spinning up local test environments/servers, seeding fixtures, or routine test environment setup (do NOT pick "qa" for static code review or production feature implementation).'` and update the JSON schema line to include `"qa"`.
  - Add `selectHookJudgeChain(config)`: maps `resolveJudgeChain(resolveRouterConfig(config))` through the same flash-variant stripping helper used by `selectHookJudgeTarget` (keep `selectHookJudgeTarget` returning `selectHookJudgeChain(config)[0]!` for backwards compatibility).
  - In `buildHookAdviceFromVerdict`: add `if (verdict.intent === "qa")` block mirroring `research`/`review`/`ui`:
    - Uses `config.roles.manual_tester?.chain[0] ?? config.roles.coder_routine?.chain[0]`.
    - On OpenCode host with `runner === "opencode"` → `resolveNativeSubagentName({ intent: "qa" })` (`mesh-tester`).
    - On same executor model → prefers `nativeHint`.
    - Otherwise → recommends `mesh_delegate` with `role: "manual_tester"` (mentions Playwright/DevTools/test-env setup and passing `attachments: [...]` for screenshots).
    - Also mention `mesh-tester` / `manual_tester` in the `general` fallback directive.
  - In `evaluateHookPayloadAsync`: replace the single `runJudge(...)` call with `runJudgeWithFallback` over `selectHookJudgeChain(config)`, passing `quotaState: quota`, `now`, `defaultAttemptTimeoutMs: timeoutMs`, `totalTimeoutMs: opts?.timeoutMs ?? (judgeChain.length > 1 ? Math.max(timeoutMs, 18_000) : timeoutMs)`, `recordQuota: !opts?.runJudgeFn` (or when `quotaPath` is provided, record into it).
- In `src/opencode-sync.ts`:
  - Add `"qa"` to `resolveNativeSubagentName` parameter union returning `"mesh-tester"`.
  - Add `mesh-tester` entry to `specs` in `syncOpenCodeNativeSetup` using `config.roles.manual_tester?.chain ?? []`, `readOnly: false`, with a focused QA / Playwright / Chrome DevTools / test-environment body.
  - Add a bullet for **Manual QA & Test Environments (`mesh-tester`)** in `renderOpenCodeInstructions`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/hooks.test.ts test/opencode-native.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/hooks.ts src/opencode-sync.ts test/hooks.test.ts test/opencode-native.test.ts
git commit -m "feat: add qa hook intent, hook judge fallbacks, and OpenCode mesh-tester sync"
```

---

### Task 4: MCP Tool Descriptions & Adapter Rules/Skills

**Files:**
- Modify: `src/mcp/server.ts:402-406,623-645`
- Modify: `adapters/antigravity/rules/AGENTS.md`
- Modify: `adapters/antigravity/skills/agent-mesh/SKILL.md`
- Modify: `adapters/opencode/AGENTS.mesh-bridge.md`

**Interfaces:**
- Consumes: `manual_tester` role name from Task 1.
- Produces: Up-to-date MCP tool descriptions and adapter documentation mentioning `manual_tester` for Playwright / Chrome DevTools / test environment setup and routine QA.

- [ ] **Step 1: Update MCP tool descriptions and adapter docs**

- In `src/mcp/server.ts`: update `mesh_delegate` description and `role` parameter description to include `"manual_tester"` (Playwright / Chrome DevTools / test environments / manual QA).
- In `adapters/antigravity/rules/AGENTS.md`, `adapters/antigravity/skills/agent-mesh/SKILL.md`, and `adapters/opencode/AGENTS.mesh-bridge.md`: add concise routing guidance for `role: "manual_tester"` (cheap DeepSeek model for Playwright / Chrome DevTools verification, spinning up test environments, and routine test setup).

- [ ] **Step 2: Run typecheck and MCP tests**

Run: `bun run typecheck && bun test test/mcp-jobs.test.ts`
Expected: PASS with 0 type errors.

- [ ] **Step 3: Commit**

```bash
git add src/mcp/server.ts adapters/antigravity/rules/AGENTS.md adapters/antigravity/skills/agent-mesh/SKILL.md adapters/opencode/AGENTS.mesh-bridge.md
git commit -m "docs: document manual_tester role in MCP schema and adapter rules"
```

---

### Task 5: Web UI Judge Fallback Editor & `manual_tester` Sample Prompt

**Files:**
- Modify: `web/src/api/types.ts:111-143,230-255`
- Modify: `web/src/views/RouterView.tsx:40-72,232-310,435-465`

**Interfaces:**
- Consumes: `RouterConfig.judgeFallback`, `PresetSummary.judgeFallbackModels`, `JudgeSummary.matchedRoute` from Tasks 1–2.
- Produces: Web UI editor for adding, editing, reordering, and removing `router.judgeFallback` entries inside `RouterView`'s Judge section, plus a `manual_tester` sample prompt in Test Judge.

- [ ] **Step 1: Update `web/src/api/types.ts`**

- Add `judgeFallback?: RunnerTarget[];` to `RouterConfig`.
- Add `judgeFallbackModels?: string[];` to `PresetSummary`.
- Update `JudgeSummary.matchedRoute` to `'ui' | 'score' | 'role'`.

- [ ] **Step 2: Update `web/src/views/RouterView.tsx`**

- Add a `qa` entry to `SAMPLE_PROMPTS` (`label: 'Playwright QA'`, `role: 'manual_tester'`, `prompt: 'Start the dev server, open Playwright/Chrome DevTools, and verify the login flow.'`).
- In the Judge summary column (`router-summary-col`), display fallback count/preview (e.g. `1 fallback` / formatted fallback target chain) when `(router.judgeFallback ?? []).length > 0`.
- Inside `{judgeEditOpen ? (...) : null}`, add a **Fallbacks** block mirroring the `UI` / `Tier 1–5` fallback editor pattern:
  - List each entry in `router.judgeFallback ?? []` with `TargetControlRow`, Move Up, Move Down, and Remove buttons.
  - Provide an `+ Add fallback` button that appends `defaultTargetForFallback(providers)` (matching the existing route fallback helper in `RouterView.tsx`).
- In the `testResult` trace badge, render `testResult.judge.matchedRoute === 'ui' ? 'UI' : testResult.judge.matchedRoute === 'role' ? 'Role' : \`Tier \${testResult.judge.effectiveScore}\``.

- [ ] **Step 3: Build Web UI and run full verification suite**

Run: `bun run build:ui && bun run typecheck && bun test`
Expected: UI builds cleanly, `tsc --noEmit` exits 0, all tests pass.

- [ ] **Step 4: Commit**

```bash
git add web/src/api/types.ts web/src/views/RouterView.tsx
git commit -m "feat(ui): add judge fallback editor and manual_tester sample in RouterView"
```
