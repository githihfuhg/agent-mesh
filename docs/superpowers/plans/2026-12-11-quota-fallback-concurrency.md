# Quota Monitoring, Deterministic Fallback & Dynamic Concurrency Implementation Plan

> **For agentic workers:** Follow the spec verbatim and run tests after every task.

**Goal:** Add per-pool subscription quota monitoring with burn-rate velocity, cross-process dynamic concurrency scaling (Option A: spillover + queue with `neverDowngrade` protection), streaming fast-fail 429/auth/stall detection, exact `Resets in` pool-level cooldowns, and full orchestrator/CLI/UI observability.

**Architecture:** File-backed coordinator under `~/.agent-mesh/state/` (`quota-history.jsonl`, `quota-budget.json`, `slots.json`, lockfiles) fed by a deduplicated background poller in MCP server & Web UI, consumed by `executeWithFallback` (dynamic spillover/queue), `PreInvocation` hook (<2ms file read), CLI (`agent-mesh quota`), MCP Monitor side pane, and Web UI `QuotaView`.

**Tech Stack:** Bun, TypeScript, Zod, existing `bun:test` suite, Vite/React Web UI, vanilla TS MCP App view.

**Spec:** `docs/superpowers/specs/2026-12-11-quota-fallback-concurrency-design.md`

## Global Constraints
- Zero new runtime dependencies; use Bun built-ins and existing packages only.
- Backwards-compatible `profiles.json`, presets, `ExecuteResult.attempts`, `LiveRunRecord`, and MCP tool contracts.
- `PreInvocation` hook must never invoke external CLIs or network calls; read-only local state (<5ms).
- `neverDowngrade: true` roles never spill over to weaker models when primary pool is saturated; they queue instead.
- Streaming early-abort must never false-positive on assistant prose in `stdout` (only structured error envelopes on `stdout`, CLI error patterns on `stderr`).

## Review Focus
1. Assistant `stdout` text mentioning "429" or "RESOURCE_EXHAUSTED" must NOT trigger streaming early abort.
2. Burn-rate calculation across a quota reset boundary (`remainingPct` jumps up or `resetAt` shifts) must discard pre-reset samples.
3. Weekly safety guard must cap `effectiveRemainingPct` when `5h` is high (e.g. 80%) but `weekly` is critically low (e.g. 8%).
4. Stale slot leases from crashed/killed PIDs or expired heartbeats (>90s) must be reaped automatically.
5. `neverDowngrade: true` must queue when primary pool is saturated, whereas `neverDowngrade: false` spills over to the next healthy pool immediately.

---

## Tasks

### Task 1: Core Types, Paths & Config Schema
- **Files:** `src/types.ts`, `src/paths.ts`, `src/config.ts`, `config/profiles.example.json`, `config/presets/*.json`
- **Deliverable:** `QuotaPoolId`, `PoolPolicyConfig`, `QuotaPolicyConfig`, `QuotaHistorySample`, `PoolBudget`, `QuotaBudgetSnapshot`, `SlotLease`, `FallbackAttemptRecord`; state paths; Zod schemas + `resolveQuotaPolicyConfig(config)`.

### Task 2: Quota Pools, Exact `Resets in` Parsing & Pool-Level Cooldowns
- **Files:** `src/quota-pools.ts`, `src/quota.ts`, `test/quota-pools.test.ts`
- **Deliverable:** `poolIdForTarget`, `poolKeyForTarget`, `poolIdForBucket`, `resolveEffectiveBucket`, `parseResetDurationMs`, pool-level `recordRateLimit`/`isPoolCoolingDown`/`isPoolAuthBlocked`, unit tests.

### Task 3: Quota Monitor & Burn-Rate Engine
- **Files:** `src/quota-monitor.ts`, `test/quota-monitor.test.ts`
- **Deliverable:** `appendQuotaHistory`, `computeBurnRate`, `computePoolBudget`, `refreshQuotaBudget` (with cross-process `quota-refresh.lock` + 30s normal / 10s forced dedup), `readQuotaBudget`, `startQuotaMonitorPoller`, unit tests covering reset boundaries, weekly safety guard, and burn-rate damping.

### Task 4: Cross-Process Slot Coordinator
- **Files:** `src/slots.ts`, `test/slots.test.ts`
- **Deliverable:** `tryAcquireSlot`, `heartbeatSlot`, `releaseSlot`, `listActiveSlots`, `countActiveSlots` backed by `slots.json` + `slots.lock`, stale PID/TTL reaping, unit tests.

### Task 5: Streaming Fast-Fail Watchdogs & Spillover/Queue Fallback Loop
- **Files:** `src/runners/shared.ts`, `src/runners/antigravity.ts`, `src/runners/opencode.ts`, `src/runners/codex.ts`, `src/runners/claude.ts`, `src/runners/index.ts`, `test/fallback-concurrency.test.ts`
- **Deliverable:** `detectEarlyAbort` + `startupTimeoutMs`/`inactivityTimeoutMs` in `runSubprocess`; runner-specific early-abort detectors; dynamic spillover/queue loop in `executeWithFallback` with `neverDowngrade` guard, slot lease + heartbeat, pool-level skipping, no blind `coolingDown[0]`, and `fallbackTrace`.

### Task 6: Hook, MCP, CLI & UI Integration
- **Files:** `src/hooks.ts`, `src/mcp/server.ts`, `src/cli.ts`, `src/web/server.ts`, `src/mcp/app/state.ts`, `src/mcp/app/subagents-view.ts`, `web/src/api/types.ts`, `web/src/api/client.ts`, `web/src/views/QuotaView.tsx`, `test/hooks-quota.test.ts`
- **Deliverable:** PreInvocation budget injection; `mesh_list_models` `quotaBudgets`; MCP & Web pollers; `agent-mesh quota` CLI; MCP Monitor compact quota bar & readable fallback trace; Web UI `QuotaView` burn-rate + slots display.

### Task 7: Full Verification, Build & Independent Review
- Run full `bun test`, `bun run build`, web build, and independent `checker` review.
