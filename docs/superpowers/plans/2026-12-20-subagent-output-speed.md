# Subagent Model Output Speed Implementation Plan

> **For agentic workers:** Implement task-by-task using `mesh_delegate` with review (`role: "checker"`) at the end. Keep existing uncommitted changes in the working tree intact — do not run destructive git commands or revert unrelated files.

**Goal:** Measure per-runner model generation time (`generationMs`), stream live step speed into `LiveRunRecord`, aggregate per-model speed in `ledger.ts`, and render `tok/s` across MCP monitor, OpenCode monitor, MCP responses, and Web UI (`ActivityView` + `RolesView`).

**Architecture:** Extend `RunUsage` with optional `generationMs?: number`, add a pure speed calculation/formatting module `src/speed.ts` and a stateful NDJSON stream metrics tracker `src/live-metrics.ts`, extract native generation timings across all 5 runners, add `byModel` aggregation to `src/ledger.ts`, and surface `tok/s` across all monitor/Web UI views.

**Tech Stack:** TypeScript, Bun (`bun test`, `tsc --noEmit`), React + Vite (`web/`), MCP App HTML bundle (`scripts/build-mcp-app.ts`), OpenCode monitor bundle (`scripts/opencode-monitor.ts`).

**Spec:** `docs/superpowers/specs/2026-12-20-subagent-output-speed-design.md`

## Global Constraints

- Do NOT modify or revert unrelated uncommitted files in the working tree.
- Do NOT break backward compatibility with existing `ledger.jsonl`, `active-runs.json`, or `state/chats/*.json` records lacking `generationMs`.
- `outputTokens` remains canonical inclusive output (never double-add `reasoningTokens`).
- `computeOutputSpeed` returns `undefined` whenever `outputTokens <= 0` or `basisMs <= 0` or non-finite.
- Speed display format: `< 10` uses 1 decimal (`4.2 tok/s`), `>= 10` uses rounded integer (`84 tok/s`).
- Never report negative `generationMs` (clamp step generation intervals to `>= 0`; omit `generationMs` if total is `<= 0`).
- Rebuild `bun run build:mcp-app`, `bun run build:ui`, and `bun run build:opencode-monitor` after UI/monitor changes.

## Review Focus

- Zero / tiny / negative `durationMs` or `generationMs` (must never produce `Infinity`, `NaN`, or negative `tok/s`).
- Overlapping/parallel tool calls in `codex` or `opencode` (tool intervals must be merged, not naively summed, so `generationMs` never collapses to 0 or goes negative).
- Multiple `step_update` `DONE` events with the same `step_index` in `antigravity` (must deduplicate by `step_index`).
- Fallback attempt switch in `src/runners/index.ts` (must reset live metrics tracker so attempt 1's usage/timing does not leak into attempt 2).
- Legacy `ledger.jsonl` rows without `generationMs` mixed with new rows that have `generationMs` (token-weighted `byModel.avgOutputTokPerSec` must prefer generation-timed runs when present, falling back to wall-clock runs otherwise).

---

### Task 1: Core Speed Module, Types, and All 5 Runner Parsers

**Files:**
- Create: `src/speed.ts`
- Modify: `src/types.ts` (add `generationMs?: number` to `RunUsage`)
- Modify: `src/runners/ollama.ts` (extract `eval_duration` ns → ms into `usage.generationMs`)
- Modify: `src/runners/claude.ts` (extract `duration_api_ms` into `usage.generationMs`)
- Modify: `src/runners/antigravity.ts` (sum `step_update.duration_seconds` for `step_type === "agent_response"` `state === "DONE"` deduped by `step_index`)
- Modify: `src/runners/opencode.ts` (extract `generationMs` from `step_start`/`step_finish` event timestamps minus `tool_use` `state.time.{start,end}` intervals when valid timestamps exist)
- Create: `test/speed.test.ts`
- Modify: `test/agy-stream-json.test.ts`, `test/usage.test.ts`, `test/opencode-parser.test.ts`

**Interfaces:**
- Produces in `src/speed.ts`:
  - `export interface OutputSpeed { tokensPerSec: number; outputTokens: number; basisMs: number; source: "generation" | "wall"; }`
  - `export function computeOutputSpeed(usage?: RunUsage, durationMs?: number): OutputSpeed | undefined`
  - `export function formatOutputSpeed(speed?: OutputSpeed | number): string`
  - `export function formatOutputSpeedTooltip(usage?: RunUsage, durationMs?: number): string`
  - `export function modelStatsKey(runner: string, model?: string, variant?: string): string`
- Produces in `src/types.ts`:
  - `RunUsage.generationMs?: number`

**Verification:** `bun test test/speed.test.ts test/agy-stream-json.test.ts test/usage.test.ts test/opencode-parser.test.ts` and `bun run typecheck`.

---

### Task 2: Live Stream Metrics Tracker, Run Store Live Updates, and Executor Plumbing

**Files:**
- Create: `src/live-metrics.ts`
- Modify: `src/runs.ts` (integrate `LiveRunMetricsTracker` into `appendLiveRunChunk` / `commitFormattedLiveRunChunk` / `resetLiveRunStdoutBuffer` / `finishLiveRun`, add `getLiveRunMetricsUsage(id)` helper)
- Modify: `src/runners/index.ts` (backfill `result.usage.generationMs` from live tracker when runner parser did not set `generationMs`, e.g., `codex` or `opencode` without CLI timestamps; reset tracker per attempt)
- Create: `test/live-metrics.test.ts`
- Modify: `test/runs.test.ts`

**Interfaces:**
- Consumes: `RunUsage` (`src/types.ts`), OpenCode/Codex/Antigravity NDJSON shapes.
- Produces in `src/live-metrics.ts`:
  - `export class LiveRunMetricsTracker { constructor(runner: RunnerName, now?: () => number); ingestLine(line: string, nowMs?: number): RunUsage | null; getUsage(): RunUsage | undefined; reset(): void; }`
- Produces in `src/runs.ts`:
  - `export function getLiveRunMetrics(id: string): RunUsage | undefined`
  - Live `LiveRunRecord.usage` updated automatically on each finished step/turn for `opencode`, `codex`, `antigravity`.

**Verification:** `bun test test/live-metrics.test.ts test/runs.test.ts` and `bun run typecheck`.

---

### Task 3: Ledger `byModel` Aggregation, MCP Responses, and OpenCode Monitor

**Files:**
- Modify: `src/ledger.ts` (add `ModelLedgerStats`, `byModel: Record<string, ModelLedgerStats>`, and `avgOutputTokPerSec` / `speedSource` on `ModelLedgerStats`, `RoleLedgerStats`, `RunnerLedgerStats`)
- Modify: `src/mcp/server.ts` (append `speed=<N> tok/s` to `mesh_research` meta line; include `outputTokPerSec` in `mesh_delegate` and `mesh_wait` finished JSON summaries when available)
- Modify: `src/opencode-monitor.ts` (append formatted `tok/s` to row `label` when speed is available)
- Modify: `src/tui/LedgerTab.tsx` (show compact `tok/s` on recent runs when available)
- Modify: `test/ledger.test.ts` (or create if missing), `test/opencode-monitor.test.ts`

**Interfaces:**
- Consumes: `computeOutputSpeed`, `formatOutputSpeed`, `modelStatsKey` from `src/speed.ts`; `RunUsage.generationMs` from `src/types.ts`.
- Produces in `src/ledger.ts`:
  - `export interface ModelLedgerStats { key: string; runner: RunnerName; model?: string; variant?: Variant; runs: number; ok: number; fallbacks: number; avgDurationMs: number; inputTokens: number; outputTokens: number; reasoningTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number; totalTokens: number; costUsd: number; avgOutputTokPerSec?: number; speedSource?: "generation" | "wall"; speedRuns: number; }`
  - `LedgerSummary.byModel: Record<string, ModelLedgerStats>`

**Verification:** `bun test` and `bun run typecheck` and `bun run build:opencode-monitor`.

---

### Task 4: MCP App Monitor UI & Web UI (`ActivityView` + `RolesView` + `ModelPickerDialog`)

**Files:**
- Modify: `src/mcp/app/state.ts` (add `generationMs?: number` to `RunUsage`)
- Modify: `src/mcp/app/subagents-view.ts` (display `tok/s` on run cards and detail header + generation/wall tooltip)
- Modify: `scripts/build-mcp-app.ts` (add subtle `.run-speed` / `.detail-speed` CSS styling matching existing typography)
- Modify: `web/src/api/types.ts` (add `generationMs?: number`, `ModelLedgerStats`, `byModel`, `avgOutputTokPerSec`)
- Modify: `web/src/shared/lib/format.ts` (add `computeOutputSpeed`, `formatOutputSpeed`, `formatSpeedTooltip`, `lookupModelSpeed`)
- Modify: `web/src/views/ActivityView.tsx` (add `Speed` column in Live Runs and History tables; add **By Model** table in Breakdown tab)
- Modify: `web/src/App.tsx` (pass `ledgerSummary` to `RolesView`)
- Modify: `web/src/views/RolesView.tsx`, `web/src/components/TargetEditorRow.tsx`, `web/src/shared/ui/model-picker.tsx` (show historical average `tok/s` badge on chain targets and inside `ModelPickerDialog`)
- Modify: `test/subagents-app.test.ts`, `test/mcp-app.test.ts`

**Interfaces:**
- Consumes: `RunUsage.generationMs`, `LedgerSummary.byModel` from `/api/state`.
- Produces: rebuilt MCP App bundle (`bun run build:mcp-app`) and Web UI bundle (`bun run build:ui`).

**Verification:** `bun run build:mcp-app`, `bun run build:ui`, `bun run build:opencode-monitor`, `bun run typecheck`, `bun test`.
