# Subagent Model Output Speed Design

**Date:** 2026-12-20
**Status:** Approved (Option 2 + RolesView speed hints)

## Intent & Goal

Show each subagent's model output speed (`tok/s`) across monitoring surfaces and aggregate historical output speed per model so users can tune role fallback chains balancing intelligence, cost, and speed.

## Goals

- Measure **pure model generation time** (`generationMs`, excluding queue wait and local tool execution) per runner wherever supported, falling back cleanly to wall-clock `durationMs` for legacy ledger entries or runners without step timing.
- Stream live step/turn token usage and `generationMs` updates into `LiveRunRecord` for JSON-streaming runners (`opencode`, `codex`, `antigravity`) so speed appears mid-run after each finished step/turn.
- Persist `generationMs` in `RunUsage` so it flows automatically through `LiveRunRecord`, `ledger.jsonl`, MCP tool responses, and Web API without schema fragmentation.
- Aggregate per-model speed (`byModel`) in `LedgerSummary` using token-weighted averages (preferring `generationMs`-timed runs over legacy wall-clock runs when both exist).
- Display `tok/s` in:
  1. MCP App monitor (side pane & global sidebar: run cards + detail header + rich tooltip).
  2. OpenCode monitor (`opencode-monitor.ts` row labels).
  3. MCP tool responses (`mesh_research` header, `mesh_delegate` / `mesh_wait` summaries).
  4. Web UI `ActivityView` (Live table, History table, new **By Model** Breakdown table).
  5. Web UI `RolesView` (`TargetControlRow` chain entries & `ModelPickerDialog` entries) showing historical average speed for each model.

## Non-Goals

- Switching `claude` to `--output-format stream-json` or `ollama` to `stream: true`.
- Character-based mid-step token estimation or TTFT measurement.
- Breaking compatibility with existing `ledger.jsonl` or `active-runs.json` files.

## Approaches Considered

1. **Wall-clock only (`outputTokens / durationMs`)**: Minimal code, but distorted by slow test commands, tool calls, and queue wait — misleading for role tuning.
2. **Per-runner `generationMs` + live step updates + `byModel` ledger aggregation + RolesView hints (Selected)**: Accurate model comparison, works live for streaming runners, backward-compatible fallback to `durationMs`, zero risk to non-streaming CLI protocols.
3. **Approach 2 + protocol rewrite for `claude`/`ollama` streaming + character-estimated live `tok/s` + TTFT**: Higher parser regression risk and noisy estimates for reasoning models.

## Measurement Strategy Per Runner

| Runner | `generationMs` source | Live mid-run updates |
|---|---|---|
| `ollama` | Native `eval_duration` (ns → ms) | No (non-streaming) |
| `antigravity` | Sum of `step_update.duration_seconds * 1000` for `step_type === "agent_response"` (`state === "DONE"`, deduplicated by `step_index`) | Yes, on `agent_response` `DONE` with `usage` |
| `claude` | Native `duration_api_ms` from CLI JSON output | No (non-streaming) |
| `opencode` | Sum of `step_start` → `step_finish` intervals minus `tool_use` execution intervals (using event timestamps if valid, else monotonic line arrival timestamps) | Yes, on each `step_finish` |
| `codex` | Sum of turn intervals (`turn.started` → `turn.completed`) minus merged tool item (`command_execution`, `mcp_tool_call`, `file_change`, `web_search`) intervals measured at line arrival | Yes, on each `turn.completed` |
| Fallback / Legacy | Wall-clock `durationMs` (`source: "wall"`) | N/A |

## Formatting & Edge Cases

- Formula: `tokensPerSec = outputTokens / (basisMs / 1000)`.
- `outputTokens` is canonical inclusive output (already includes reasoning/thinking tokens).
- If `outputTokens <= 0` or `basisMs <= 0` or non-finite → omit speed (`undefined`, UI shows `—` in table cells or hides inline badge).
- Display format: `< 10` → 1 decimal (`4.2 tok/s`), `>= 10` → rounded integer (`84 tok/s`).
- Tooltips clearly distinguish generation speed vs overall end-to-end speed (`Model speed: 84 tok/s (1.2k out / 14.8s gen)` + `End-to-end: 29 tok/s (42.8s total)` when wall time differs >5%, or `Avg speed: 29 tok/s (wall time)` on fallback).
- Fallback attempts: live metrics tracker resets between attempts so attempt 1's tokens/time never bleed into attempt 2.
