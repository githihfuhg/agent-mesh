# Manual Tester Role (`manual_tester`) & Judge Fallbacks (`router.judgeFallback`)

**Date:** 2026-12-11  
**Status:** Draft (pending user approval)

## Intent & Why

1. **Manual Tester Role (`manual_tester`):** Running Playwright / Chrome DevTools browser verification, spinning up local test environments, seeding/configuring test fixtures, and executing routine QA flows currently falls into `coding` (Tier 3+) and burns expensive orchestrator/Antigravity quota (`gemini-4-neon-medium` / `high`). Routing this work to a dedicated writable role backed by a cheap model (`opencode-go/deepseek-v4.1-flash` primary, cheap/mid fallbacks) keeps routine test setup and interactive verification fast and inexpensive while reserving `checker` for read-only high-rigor code reviews.
2. **Judge Fallbacks (`router.judgeFallback`):** `router.scoreMap` tiers and `router.uiRoute` already support ordered `fallback` chains, whereas `router.judge` is a single target. When the primary judge model hits a rate limit, auth error, outage, or timeout, both `PreInvocation` hooks and `classifyTask` immediately fail open / lose classification quality. Supporting an explicit `judgeFallback` chain makes routing resilient and configurable in presets and the Web UI.

## Goals

- Add `manual_tester` as a first-class built-in role across types, config schema/examples, all built-in presets (`antigravity-20`, `antigravity-100`, `opencode-ultra`), OpenCode native subagent sync (`@mesh-tester`), MCP tool descriptions, agent rules/skills, and router test samples.
- Teach the hook judge (`src/hooks.ts`) a new `qa` intent for manual/interactive testing, Playwright / Chrome DevTools verification, spinning up test environments, and routine test setup — directing hosts to `mesh_delegate({ role: "manual_tester" })` (or `@mesh-tester` in OpenCode).
- Protect `manual_tester` in `applyRouterPolicy` (`src/router.ts`) so explicit `role: "manual_tester"` calls with `autoRoute: true` keep the cheap `manual_tester` chain instead of escalating to expensive coding tiers (unless `risky >= riskEscalationThreshold`).
- Add backwards-compatible `judgeFallback?: RunnerTarget[]` to `RouterConfig`, presets, and Web UI (`RouterView`), with a shared `runJudgeWithFallback` helper used by both `classifyTask` (`src/router.ts`) and `evaluateHookPayloadAsync` (`src/hooks.ts`).

## Non-Goals & Anti-Goals

- Do not replace or weaken `checker` (`readOnly: true`, `neverDowngrade: true`, strong models for code/security/spec audits).
- Do not break existing `~/.agent-mesh/profiles.json` or user presets (no breaking schema change to `router.judge`).
- Do not make `PreInvocation` hooks hang when multiple judge targets fail: enforce a bounded total time budget across hook judge attempts and skip targets already known to be auth-blocked or cooling down.
- Do not route complex production debugging, architecture, or feature implementation to `manual_tester`.

## Constraints

- `manual_tester` must have `readOnly: false` so it can start test servers, run shell commands, edit routine test configs/scripts, and invoke bridged MCP tools (Playwright, Chrome DevTools, browser automation).
- Built-in presets must keep existing invariants tested in `test/presets.test.ts` (no `*-free` models in paid presets, Codex stays read-only in `checker` only).
- `router.judgeFallback` must be optional (`RunnerTarget[] | undefined`) and deduplicated against `router.judge`.

## Approaches Considered

### Part 1: `manual_tester` role
- **Approach A (Config-only role):** Add `manual_tester` to config, presets, `opencode-sync`, and docs without touching hook intents or router policy. *Trade-off:* minimal diff, but `PreInvocation` still routes Playwright/DevTools/test-env prompts to Tier 3+ coding models and `autoRoute: true` overrides the role's cheap chain.
- **Approach B (First-class role + `qa` hook intent + router protection — Selected):** Add `manual_tester` everywhere **plus** a dedicated `qa` intent in `src/hooks.ts` and role-preserving handling in `src/router.ts`. *Trade-off:* slightly broader changes across hooks/router/tests and careful judge prompt wording to keep `qa` distinct from `coding` and `review`, in exchange for automatic cheap routing out of the box.

### Part 2: `router.judge` fallbacks
- **Approach 1 (`router.judgeFallback?: RunnerTarget[]` — Selected):** Keep `router.judge: RunnerTarget` unchanged and add optional `judgeFallback?: RunnerTarget[]` on `RouterConfig`. *Trade-off:* zero breaking changes for existing `profiles.json`, user presets, and API clients, while giving full parity with `scoreMap`/`uiRoute` fallback editing in `RouterView`.
- **Approach 2 (Wrap `router.judge` as `{ target, fallback }`):** Rejected because it breaks existing configs, presets, and API consumers and requires migration shims everywhere `router.judge` is read.

## Design Summary

### 1. `manual_tester` Role & Routing
- **Types & Config (`src/types.ts`, `src/config.ts`):**
  - Add `"manual_tester"` to `RoleName` union.
  - Role properties: `readOnly: false`, `maxConcurrency: 3`, `description`: `"Manual QA, Playwright / Chrome DevTools verification, spinning up test environments, and routine test setup."`
- **Built-in Presets & Example (`config/presets/*.json`, `config/profiles.example.json`):**
  - `antigravity-20.json`: `opencode:opencode-go/deepseek-v4.1-flash#high` (`agent: "coder"`) → `antigravity:gemini-4-hydrogen-medium` → `antigravity:gemini-4-neon-medium`.
  - `antigravity-100.json`: `opencode:opencode-go/deepseek-v4.1-flash#high` (`agent: "coder"`) → `antigravity:gemini-4-hydrogen-high` → `antigravity:gemini-4-neon-medium`.
  - `opencode-ultra.json`: `opencode:opencode-go/deepseek-v4.1-flash#high` (`agent: "mesh-tester"`) → `opencode:google/gemini-4-hydrogen#high` (`agent: "mesh-tester"`).
  - `profiles.example.json`: `opencode:opencode-go/deepseek-v4.1-flash#low` (`agent: "coder"`) → `opencode:opencode-go/qwen3.8-flash#low` (`agent: "coder"`).
- **Hook Judge (`src/hooks.ts`):**
  - Add `"qa"` to `HookIntent` and `VALID_INTENTS`.
  - Update `buildHookJudgePrompt` with clear guidance for `"qa"` (Playwright, Chrome DevTools, manual/interactive UI/API verification, spinning up local test environments, routine test configuration/fixtures) vs `"review"` (read-only code/security review) and `"coding"` (feature implementation / production code changes).
  - In `buildHookAdviceFromVerdict`: handle `verdict.intent === "qa"` → recommend `mesh_delegate` with `role: "manual_tester"` (or native OpenCode `mesh-tester` when on OpenCode host and primary is `opencode`, or native host subagent if caller model matches primary).
- **Complexity Router (`src/router.ts`):**
  - In `applyRouterPolicy`: when `role === "manual_tester"` and `!highRiskEscalated`, return `roleConfig.chain` directly (`matchedRoute: "manual_tester"` or `"role"` — keep `JudgeSummary.matchedRoute` clean and typed) instead of promoting to `minCodingScore` / `scoreMap` / `uiRoute` or applying low-confidence Tier 3 hold. If `highRiskEscalated` is true (`risky >= riskEscalationThreshold`), allow normal Tier 5 escalation.
- **OpenCode Sync (`src/opencode-sync.ts`):**
  - Add `mesh-tester` spec (read-write, body tailored for manual QA, Playwright/Chrome DevTools, test environment setup, and reproducing/reporting issues without unrequested production edits).
  - Update `resolveNativeSubagentName` to map `intent: "qa"` → `"mesh-tester"` and mention `@mesh-tester` in rendered `AGENTS.agent-mesh.md`.
- **Docs, MCP & UI:**
  - Update `mesh_delegate` / `mesh_list_models` descriptions (`src/mcp/server.ts`), `adapters/antigravity/rules/AGENTS.md`, `adapters/antigravity/skills/agent-mesh/SKILL.md`, and `RouterView.tsx` sample prompts (add a QA/Playwright sample).

### 2. Judge Fallback Chain (`router.judgeFallback`)
- **Schema & Types (`src/types.ts`, `src/config.ts`, `web/src/api/types.ts`):**
  - Add `judgeFallback?: RunnerTarget[]` to `RouterConfig` and `RouterConfigSchema`.
  - Add optional `judgeFallback?: string[]` (or keep `judgeModel` + optional `judgeFallbackModels?: string[]`) in `PresetSummary` if helpful; keep existing fields unchanged.
  - Populate default `judgeFallback` in `defaultRouterConfig()`, `profiles.example.json`, and all three built-in presets (`antigravity-20`: `antigravity:gemini-4-hydrogen-medium`; `antigravity-100`: `antigravity:gemini-4-hydrogen-high`; `opencode-ultra`: `opencode:google/gemini-4-hydrogen#medium`).
- **Execution Helper (`src/router.ts` & `src/hooks.ts`):**
  - Build candidate chain `[primary, ...(router.judgeFallback ?? [])]` deduplicated by runner/model/variant/agent.
  - For each candidate:
    - Check `quotaState` for auth blocks or active cooldowns (skip immediately if blocked/cooling, unless all candidates are cooling — keep clean fail-open behavior).
    - Run candidate with bounded timeout; in `evaluateHookPayloadAsync`, apply fast-judge flash variant stripping per candidate and respect a total hook deadline so fallback attempts cannot stall the user prompt indefinitely.
    - On runner failure: record rate-limit cooldown / auth error via existing `quota.ts` helpers when detected, then advance to the next candidate.
    - On `res.ok` with unparseable output: advance to the next candidate.
    - On first valid parsed output: record success (when quota state tracking is active), report the actual winning target's model in `JudgeSummary.judgeModel`, and return.
- **Web UI (`web/src/views/RouterView.tsx`):**
  - Display configured judge fallback count/summary in the Judge summary column.
  - Inside the expandable Judge editor (`judgeEditOpen`), add a fallback list editor matching the `UI` / `Tier 1–5` pattern (add fallback, edit target via `TargetControlRow`, reorder up/down, remove).

## Left to the Builder

- Exact timeout split between primary and fallback candidates in `evaluateHookPayloadAsync` (e.g., capping per-attempt timeout to remaining hook budget, with a sensible total budget such as `Math.max(timeoutMs, 18_000)` when fallbacks exist or preserving caller-supplied `opts.timeoutMs`).
- Whether to also update `~/.agent-mesh/profiles.json` (and `~/.agent-mesh/presets/antigravity-20.json`) after verification so the user's active session immediately picks up `manual_tester` and `judgeFallback`.
- Exact unit test structure across `test/config.test.ts`, `test/presets.test.ts`, `test/providers-router.test.ts`, `test/hooks.test.ts`, and `test/opencode-native.test.ts`.
