# Quota Monitoring, Deterministic Fallback & Dynamic Concurrency Design

**Date:** 2026-12-11
**Status:** Draft (pending review & approval)
**Repository:** `agent-mesh`

---

## 1. Intent & Why

Subagents in `agent-mesh` currently exhaust subscription quotas without falling back cleanly or limiting parallel fan-out:

1. **Silent 15-minute hangs instead of fast fallback:** `runSubprocess` (`src/runners/shared.ts`) never inspects streaming stdout/stderr. When `agy` hits `RESOURCE_EXHAUSTED (429)` and stays open, the runner waits for the full `defaultTimeoutMs` (900s = 15m) before killing the process and trying the next model.
2. **Disconnected quota visibility:** `collectHarnessQuotas()` (`src/usage.ts`) already fetches 5-hour and weekly quotas for Antigravity, OpenCode Go, and Codex, but is only called lazily by the Web UI `Quota` tab. Routing, fallback, hooks, and the MCP side panel ignore it completely.
3. **Unbounded parallelism & blind quota burn:** `RoleConfig.maxConcurrency` is dead config. Four parallel `mesh_delegate` calls snapshot the same "ready" chain simultaneously and hammer the same narrow subscription (e.g. Antigravity Gemini) until all four fail — even when OpenCode has abundant quota and could handle 10 workers.
4. **Coarse, inaccurate cooldowns:** `src/quota.ts` uses a fixed `[5, 15, 30, 60]` minute ladder, ignores provider-reported reset times (`Resets in 1h5m38s` / `4h23m14s`), tracks cooldowns per individual model rather than per shared quota pool (so `gemini-4-neon-medium` and `gemini-4-hydrogen-high` each fail after `gemini-4-neon-high` already exhausted Gemini quota), and still invokes `coolingDown[0]` when all targets are cooling.
5. **Opaque fallback telemetry:** The monitor UI displays `fallback #4` (an index into the filtered list) without showing which models/pools failed or spilled over and why.

The goal is a unified, observable quota + fallback + concurrency system where:
- Rate-limit/quota failures abort and fall back in seconds, not 15 minutes.
- Each subscription/provider quota pool is monitored independently, including **burn rate over time**, not just static remaining percentage.
- Parallelism scales dynamically per pool based on remaining 5h quota (falling back to weekly when 5h is unavailable) and burn rate, preventing mass subagents from draining tight quotas.
- Excess parallel work on a saturated pool automatically **spills over** to healthy fallback pools (Option A), while respecting `neverDowngrade` (queueing instead of downgrading).
- The host orchestrator sees live per-pool concurrency budgets in the PreInvocation hook and monitor UI.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Fast-fail streaming detection** for 429/quota/auth errors and startup/inactivity stalls across all CLI runners.
- **Per-pool quota tracking** separating distinct billing/subscription pools (`antigravity:gemini`, `antigravity:third-party`, `opencode:go`, `codex`, `claude`, `ollama`).
- **Time-series burn-rate tracking** (`%/hour`, sustainable pace vs `resetAt`, `timeToExhaustion`) persisted on disk and updated by a background poller.
- **Dynamic per-pool concurrency scaling** driven by 5h quota (or weekly if 5h is absent) + burn rate + hard reserve floors.
- **Cross-process slot coordination** with automatic **spillover** to healthy fallback pools when a primary pool is saturated, and bounded **queueing** when `neverDowngrade` applies or all eligible pools are full.
- **Exact `Resets in` parsing** and **pool-level cooldowns** so sibling models sharing a depleted pool are skipped immediately.
- **Orchestrator & UI visibility:** live per-pool budgets in PreInvocation hook, `mesh_list_models`, `agent-mesh quota` CLI, MCP Monitor side pane, and Web UI QuotaView, plus readable fallback traces.

### Non-Goals
- Running a standalone OS daemon (`launchd`/`systemd` service) outside `agent-mesh` processes.
- Tracking or controlling host-native `invoke_subagent` runs that bypass `agent-mesh` (except indirectly via Antigravity's reported `agy usage` quota consumption).
- Exact dollar-cost budgeting per task (we track subscription quota percentages, burn rate, and existing ledger tokens).
- Modifying upstream CLI binaries (`agy`, `opencode`, `codex`, `claude`).

### Anti-Goals (Failure Modes to Prevent)
- **Draining the user's primary subscription to 0%** via parallel subagents so the user's own main chat stops working (prevented via `reserveFloorPct` + burn-rate throttling).
- **Silent quality downgrade on `neverDowngrade` roles** (e.g. `checker`): spillover MUST never violate `neverDowngrade` or weak-model guards.
- **Slow PreInvocation hooks:** the hook must never execute `agy usage` or network calls synchronously; it must only read the cached budget file (<5ms).
- **Infinite hangs or zombie slot leases:** crashed/killed processes must never permanently hold concurrency slots.

---

## 3. Constraints

- **Runtime & storage:** Bun + TypeScript, state stored under `~/.agent-mesh/state/` (see `src/paths.ts`).
- **Multi-process topology:** Multiple Antigravity chats (separate MCP server instances), one-shot `agent-mesh hook` CLI invocations, and optional `agent-mesh ui` Web server all share `~/.agent-mesh/state/`.
- **Backwards compatibility:** Existing `~/.agent-mesh/profiles.json`, presets (`antigravity-20`, `antigravity-100`, `opencode-ultra`), `LiveRunRecord`, and MCP tool contracts must continue working with sensible defaults when new fields are omitted.
- **Zero extra runtime dependencies:** Use Bun built-ins and existing workspace dependencies only.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs | Decision |
|---|---|---|---|
| **1. File-backed Coordinator + In-Process Poller** | Background poller inside MCP server & Web UI writes `~/.agent-mesh/state/quota-history.jsonl` and `quota-budget.json` (with 30s cross-process refresh dedup). Concurrency slots use lockfile-protected `slots.json` with PID/heartbeat reaping. Hook reads `quota-budget.json` directly. | **Pros:** Zero daemon ops, works immediately after build, survives MCP restarts, <2ms hook reads, easy to inspect/debug.<br>**Cons:** Polls only while an MCP server or Web UI is running; ~10ms lockfile contention window under extreme concurrent starts. | **Selected** (user choice + recommended) |
| **2. Dedicated Local Daemon (`agent-mesh daemon`)** | Long-lived background process over Unix socket / localhost HTTP holding 24/7 polling timer and in-memory slot arbiter. | **Pros:** Strictly atomic in-memory slots, 24/7 burn-rate collection.<br>**Cons:** Significant operational complexity (autostart, version drift on upgrades, daemon crashes, sandbox socket access). | Rejected |
| **3. In-Memory Only (inside MCP server)** | Keep quota, burn rate, and semaphores purely in MCP process memory. | **Pros:** Minimal code.<br>**Cons:** Invisible to separate `PreInvocation` hook process and sibling chats; loses burn-rate history on restart. | Rejected |

---

## 5. Architecture & Detailed Design

### 5.1 Subscription Quota Pools (`src/quota-pools.ts`)

Every `ModelTarget` and every `HarnessQuotaBucket` maps deterministically to a canonical `QuotaPoolId`:

| `QuotaPoolId` | Matches `ModelTarget` | Matches `HarnessQuotaBucket` (`src/usage.ts`) |
|---|---|---|
| `antigravity:gemini` | `runner === "antigravity"` and model starts with `gemini` (or unspecified) | `runner === "antigravity"` and `group` matches `/gemini/i` (or default group if ungrouped) |
| `antigravity:third-party` | `runner === "antigravity"` and model does NOT start with `gemini` (e.g. `claude-*`, `gpt-*`, `oss-*`) | `runner === "antigravity"` and `group` matches `/claude\|third[- ]?party\|gpt\|partner/i` |
| `opencode:go` | `runner === "opencode"` and model starts with `opencode-go/` (or unspecified) | `runner === "opencode"` (OpenCode Go usage API) |
| `opencode:zen` | `runner === "opencode"` and model starts with `opencode/` | No Go bucket; tracked via cooldowns + config cap |
| `opencode:<provider>` | `runner === "opencode"` and model has another provider prefix `<provider>/...` (e.g. `google/...`, `anthropic/...`) | No direct OpenCode Go bucket; tracked via cooldowns + config cap |
| `codex` | `runner === "codex"` | `runner === "codex"` |
| `claude` | `runner === "claude"` | `runner === "claude"` (currently unavailable; tracked via cooldowns + config cap) |
| `ollama` | `runner === "ollama"` | Local hardware pool; no remote quota API |

**Window selection & `effectiveRemainingPct` per pool *(builder-check call)*:**
1. Select the primary bucket in priority order: **`5h`** → **`weekly`** → **`monthly`** → **`custom`** (so no real quota bucket is ever silently dropped to `"none"`).
2. Normally, `effectiveRemainingPct = primary.remainingPct` and `effectiveResetAt = primary.resetAt`.
3. **Weekly safety guard:** When a pool has *both* `5h` and `weekly` buckets, pace using `5h`, **but** if `weekly.remainingPct <= reserveFloorPct + 5` (or `weekly.remainingPct < fiveHour.remainingPct && weekly.remainingPct <= 15`), set `effectiveRemainingPct = Math.min(fiveHour.remainingPct, weekly.remainingPct)` and use `weekly.resetAt` as the reset horizon so parallel workers cannot drain the last weekly quota right after a 5h reset.
4. If `agy usage --json` reports only a single ungrouped `"Antigravity"` group, map its buckets to `antigravity:gemini` (and use as fallback for `antigravity:third-party` when no distinct third-party group is reported).
5. When a pool has no bucket at all (`claude`, `ollama`, `opencode:zen`, non-Go `opencode:<provider>`), `window: "none"` and `effectiveRemainingPct = null` — concurrency uses `maxConcurrency` moderated by active 429 cooldowns.

---

### 5.2 Quota Monitor & Burn-Rate Engine (`src/quota-monitor.ts`)

#### Storage Files (registered in `src/paths.ts`)
- `~/.agent-mesh/state/quota-history.jsonl` — append-only time-series samples (pruned to last 24h whenever file exceeds 2,000 lines or every 15 minutes):
  ```ts
  export interface QuotaHistorySample {
    ts: number;              // epoch ms
    poolId: QuotaPoolId;
    window: "5h" | "weekly" | "monthly" | "custom";
    remainingPct: number;
    resetAt?: string;
    activeSlots: number;
  }
  ```
- `~/.agent-mesh/state/quota-budget.json` — atomically written (`tmp` + `rename`) current budget snapshot for all known pools:
  ```ts
  export interface PoolBudget {
    poolId: QuotaPoolId;
    runner: RunnerKind;
    window: "5h" | "weekly" | "monthly" | "custom" | "none";
    remainingPct: number | null;       // effectiveRemainingPct; null when no quota API
    weeklyRemainingPct: number | null; // tracked alongside 5h when available
    resetAt?: string;
    burnRatePctPerHour: number | null;
    safeBurnRatePctPerHour: number | null;
    burnPressure: number | null;       // burnRate / safeBurnRate
    timeToExhaustionHours: number | null;
    maxConcurrency: number;
    allowedConcurrency: number;
    activeSlots: number;
    availableSlots: number;
    state: "healthy" | "throttled" | "exhausted" | "cooldown" | "auth_error" | "unknown";
    cooldownUntil?: number;
    reason?: string;
    updatedAt: string;
  }
  ```

#### Polling, Cross-Process Deduplication & Staleness *(builder-check call)*
- Both `src/mcp/server.ts` and `src/web/server.ts` start a lightweight background poller (`startQuotaMonitorPoller()`):
  - Default interval: `45_000 ms` (configurable via `quotaPolicy.pollIntervalMs`).
  - **Cross-process dedup & lock:** Acquire a lightweight `quota-refresh.lock` (stale >15s) before invoking `collectHarnessQuotas()`. If `quota-budget.json` `updatedAt` is fresher than `30_000 ms` (normal poll) or `lastForcedRefreshAt` is fresher than `10_000 ms` (forced post-429 refresh), skip polling and recompute only live `activeSlots` from `slots.json`. This prevents 4 parallel 429s across 4 chats from spawning 4 simultaneous `agy usage` calls.
  - **Staleness fallback (standalone CLI runs):** When `executeWithFallback` starts and `quota-budget.json` is missing or older than `3 * pollIntervalMs` (135s), run a single bounded inline refresh (4s timeout, guarded by `quota-refresh.lock`). If that fails/times out, treat quota as `state: "unknown"` with conservative `Math.min(maxConcurrency, 2)` rather than trusting hours-old percentages.
  - Runs once lazily on server startup (non-blocking).

#### Burn-Rate Calculation
For each `(poolId, window)`:
1. Read samples from the last **60 minutes** (minimum 2 samples spanning at least **3 minutes**; if 60m has <2 usable samples, widen up to 180m).
2. **Reset-boundary segmentation:** Walk backwards from the latest sample; stop if `resetAt` changes by >5 minutes OR `remainingPct` increases by >2% (indicating a quota window reset). Only use samples from the current contiguous window segment.
3. Compute linear consumption rate over the segment `[oldest, latest]`:
   - `deltaUsed = Math.max(0, oldest.remainingPct - latest.remainingPct)`
   - `deltaHours = (latest.ts - oldest.ts) / 3_600_000`
   - `burnRatePctPerHour = deltaUsed / deltaHours`
4. Compute sustainable pace:
   - `hoursUntilReset = resetAt ? Math.max(0.1, (Date.parse(resetAt) - now) / 3_600_000) : (window === "5h" ? 5 : 168)`
   - `usableRemaining = Math.max(0, effectiveRemainingPct - reserveFloorPct)`
   - `safeBurnRatePctPerHour = usableRemaining / hoursUntilReset`
   - `burnPressure = safeBurnRatePctPerHour > 0 ? burnRatePctPerHour / safeBurnRatePctPerHour : (burnRatePctPerHour > 0 ? Infinity : 0)`
   - `timeToExhaustionHours = burnRatePctPerHour > 0.1 ? usableRemaining / burnRatePctPerHour : null`

#### Dynamic Concurrency Scaling Formula
Each pool has a policy (`maxConcurrency`, `reserveFloorPct`), configurable in `profiles.json` under `quotaPolicy.pools` with built-in defaults (and preset overrides):

| Pool | Default `maxConcurrency` | `antigravity-20` preset | `antigravity-100` preset | `opencode-ultra` preset | Default `reserveFloorPct` |
|---|---:|---:|---:|---:|---:|
| `opencode:go` | 10 | 10 | 10 | 12 | 5% |
| `opencode:zen` | 6 | 6 | 6 | 8 | 5% |
| `opencode:<provider>` *(default)* | 4 | 4 | 4 | 6 | 10% |
| `antigravity:gemini` | 2 | 2 | 4 | 2 | 15% |
| `antigravity:third-party` | 2 | 1 | 3 | 1 | 15% |
| `codex` | 4 | 4 | 4 | 4 | 15% |
| `claude` | 3 | 3 | 3 | 3 | 15% |
| `ollama` | 2 | 2 | 2 | 2 | 0% |

Computing `allowedConcurrency` for a pool:
1. **Hard blocks → `0`:**
   - `authError === true` → `state = "auth_error"`, `allowedConcurrency = 0`
   - `cooldownUntil > now` → `state = "cooldown"`, `allowedConcurrency = 0`
   - `effectiveRemainingPct !== null && effectiveRemainingPct <= reserveFloorPct` → `state = "exhausted"`, `allowedConcurrency = 0`
2. **No quota API (`effectiveRemainingPct === null`):**
   - `state = "unknown"`, `allowedConcurrency = maxConcurrency` (still subject to cooldowns and slot leases).
3. **Quota-aware scaling:**
   - `usableFraction = clamp((effectiveRemainingPct - reserveFloorPct) / (100 - reserveFloorPct), 0, 1)`
   - `remainingCap = Math.max(1, Math.round(maxConcurrency * usableFraction))`
   - **Burn-rate damping (`burnFactor`):**
     - `burnPressure === null || burnPressure <= 1.0` → `1.0`
     - `1.0 < burnPressure <= 1.5` → `0.75`
     - `1.5 < burnPressure <= 2.5` → `0.5`
     - `burnPressure > 2.5` → `0.25`
   - **Pre-emptive burn protection:** If `burnPressure !== null && burnPressure > 3.0 && effectiveRemainingPct < reserveFloorPct + 15` (or `timeToExhaustionHours !== null && timeToExhaustionHours < 0.35 && hoursUntilReset > 1.0`), clamp `allowedConcurrency = 0` (`state = "throttled"`, reason: `"high burn rate protecting reserve"`).
   - Otherwise: `allowedConcurrency = Math.min(maxConcurrency, Math.max(1, Math.floor(remainingCap * burnFactor)))`.
   - `state = allowedConcurrency < maxConcurrency ? "throttled" : "healthy"`.

---

### 5.3 Cross-Process Slot Coordinator (`src/slots.ts`)

- State file: `~/.agent-mesh/state/slots.json`
- Lockfile: `~/.agent-mesh/state/slots.lock` (acquired via `openSync(lockPath, "wx")` with short jittered retry up to 500ms; locks older than 5s are broken as stale).
- Lease schema:
  ```ts
  export interface SlotLease {
    slotId: string;
    runId: string;
    poolId: QuotaPoolId;
    runner: RunnerKind;
    model?: string;
    pid: number;
    chatId?: string;
    acquiredAt: number;
    heartbeatAt: number;
  }
  ```
- **Stale lease reaping** runs inside every lock-protected read/write:
  - Drop lease if `now - lease.heartbeatAt > 90_000`, OR if `lease.pid !== process.pid` and `process.kill(lease.pid, 0)` throws `ESRCH`.
- **Heartbeat:** While a subprocess attempt is running, refresh `heartbeatAt` every `30_000 ms`. Always call `releaseSlot(slotId)` in `finally` (and register best-effort cleanup on `SIGINT`/`SIGTERM`).
- **Role cap respect:** If `RoleConfig.maxConcurrency` is set, also enforce `activeSlotsForRole < role.maxConcurrency` (optional secondary ceiling; pool cap is always enforced).
- **Which call sites acquire slots *(builder-check call)*:**
  - `executeWithFallback` (used by MCP `mesh_delegate`/`mesh_research` AND CLI `agent-mesh delegate`/`research`) **acquires and releases slot leases**.
  - **Router judge** (`src/router.ts`) does **not** acquire a worker slot (it is a tiny 1-shot classification call; acquiring a slot risks deadlocking when `allowedConcurrency === 1`). It still honors `quota.json` cooldowns on 429.
  - **`agent-mesh hook`** is strictly read-only (<2ms) and never acquires slots or runs quota CLIs.

---

### 5.4 Fast-Fail Streaming Detection & Watchdogs (`src/runners/shared.ts`)

Extend `runSubprocess` options with:
- `detectEarlyAbort?: (stream: "stdout" | "stderr", chunk: string, recentText: string) => EarlyAbortMatch | null`
- `startupTimeoutMs?: number` (default `60_000` for CLI runners; configurable)
- `inactivityTimeoutMs?: number` (default `180_000` for CLI runners; configurable)

Behavior:
1. Maintain a rolling 4 KB tail buffer per stream (`stdout`, `stderr`) and `lastChunkAt` timestamp.
2. On every chunk, invoke `detectEarlyAbort`:
   - Matches deterministic rate-limit / quota / auth signatures:
     - `AGY_ERROR:` JSON with `RESOURCE_EXHAUSTED`, `error_code: 429`, `UNAUTHENTICATED`, `PERMISSION_DENIED`
     - `RATE_LIMIT_RE` / `AUTH_ERROR_RE` on `stderr` (and structured JSON error events on `stdout` for `agy`, `opencode`, `codex`, `claude`)
     - Important: **never** trigger early abort on arbitrary assistant prose in `stdout` (e.g. a subagent discussing HTTP 429 in code review!) — `stdout` inspection only matches structured runner protocol error envelopes (`AGY_ERROR:`, JSON event with `"type":"error"` or `"is_error":true`), while `stderr` matches CLI error patterns.
3. **Graceful capture + kill:** When `detectEarlyAbort` fires, wait `500 ms` to allow the rest of the error payload (including `Resets in ...`) to flush, then send `SIGTERM`, escalating to `SIGKILL` after `1_000 ms`. Return `{ earlyAbort, ... }` in `SubprocessOutput`.
4. **Watchdogs:**
   - If zero bytes arrive on stdout/stderr for `startupTimeoutMs` (process hung at startup) → abort with `errorKind: "timeout"`, message `"<runner> produced no output within <N>s (startup stall)"`.
   - If no stdout/stderr bytes arrive for `inactivityTimeoutMs` mid-run → abort with `errorKind: "timeout"`, message `"<runner> stalled with no output for <N>s"`.
   - Hard wall-clock `timeoutMs` (e.g. 900s) remains as the outer bound.

---

### 5.5 Pool-Level Cooldowns & Exact `Resets in` Parsing (`src/quota.ts`)

1. **`parseResetDurationMs(errorText: string, now?: number): number | null`**:
   - Invoked inside `recordRateLimit(target, rawErrorText)` **before** `lastError.slice(0, 500)` truncation, using the full `combinedErrors` from the runner.
   - Parses human durations: `Resets in 1h5m38s`, `Resets in 4h23m14s`, `Resets in 45m`, `retry in 30s`, `try again in 2m 10s`.
   - Parses ISO timestamps (`resets at 2026-12-11T20:00:00Z`) and `retry-after: <seconds>`.
   - Clamps to `[30_000 ms, 24 * 3_600_000 ms]`.
   - When present, `cooldownUntil = now + parsedMs` (replaces fixed `[5, 15, 30, 60]` min ladder while still incrementing `failures` for observability; if a later error omits `Resets in`, the ladder uses `failures`).
2. **Pool-level cooldown keys & auth scope *(builder-check call)*:**
   - `recordRateLimit(target, errorText)` writes cooldown to both `targetKey` (`antigravity:gemini-4-neon-high`) and `poolKey` (`pool:antigravity:gemini`), tracking failure counts per key.
   - Error-message refinement for Antigravity: if `errorText` explicitly mentions `third-party usage limit`, bind to `pool:antigravity:third-party`; otherwise bind to `poolIdForTarget(target)`.
   - `recordSuccess(target)` clears `targetKey` and `poolKey` cooldowns (a successful call in pool P proves pool P is accepting requests), but never overrides a live `quota-budget.json` reserve-floor block.
   - **Auth-error scope** preserves existing provider granularity: `provider:antigravity` auth error blocks **both** `antigravity:gemini` and `antigravity:third-party` (single `agy` login); `opencode-provider:<prefix>` auth error blocks only that `opencode:<prefix>` pool (not `opencode:go`).
   - `isPoolCoolingDown(poolId, quotaState)` is checked dynamically before **every** attempt.

---

### 5.6 Spillover + Queue Fallback Loop (`src/runners/index.ts`)

Replace the static pre-loop `orderTargetsByHealth` snapshot with a dynamic attempt scheduler:

1. **Candidate chain:** `resolveRoleChain` produces ordered `[primary, fallback1, fallback2, ...]` (already enforcing `neverDowngrade` and weak-model filtering).
2. **Live selection loop:**
   - Maintain `triedTargets = new Set<string>()` and `attempts: FallbackAttemptRecord[] = []`.
   - On each iteration, refresh `quotaState`, `quotaBudget`, and `activeSlots`:
     - Partition remaining untried candidates into:
       - **`runnableNow`**: not auth-blocked, not in pool cooldown, `allowedConcurrency > 0`, and `tryAcquireSlot(poolId, allowedConcurrency)` succeeds.
       - **`saturated` (busy)**: healthy (`allowedConcurrency > 0`), but `activeSlots >= allowedConcurrency`.
       - **`unavailable`**: auth-blocked, pool in cooldown, or `allowedConcurrency === 0` (exhausted / burn-rate protected). Record a `skipped` entry in `attempts` with exact reason (`cooldown 1h4m`, `quota 8% <= 15% floor`, `burn-rate throttled`).
     - **Selection (Option A — Spillover + `neverDowngrade` guard *(builder-check call)*):**
       - Walk untried candidates in priority order.
       - If the role has `neverDowngrade: true` (e.g. `checker`) and a higher-priority target is merely **`saturated`** (healthy, `allowedConcurrency > 0`, just temporarily busy), **do not spill over** to a lower-priority candidate — wait in the queue for a slot on the saturated high-priority pool(s) instead. (If the high-priority pool is *unavailable* due to cooldown/exhaustion/auth error, normal failure-fallback proceeds along the role's already-filtered strong chain.)
       - Otherwise (`neverDowngrade` is false), the first candidate whose slot is acquired executes immediately; if an earlier higher-priority candidate was `saturated`, record `{ target: primary, poolId, outcome: "spillover", reason: "pool saturated (2/2 slots)" }` in `fallbackTrace` and mark `fallbackUsed = true`.
       - If **no** candidate acquired a slot, but at least one eligible candidate is `saturated` → **queue/wait**: hold **no** slot lease while waiting, sleep `2_000 ms` (updating live run status detail to `"queued: waiting for slot on <poolId>"`), and re-check up to a **per-run** cumulative `queueTimeoutMs` (default `120_000 ms`, not subtracted from the target execution `timeoutMs`). On queue timeout, fail cleanly with `errorKind: "rate_limited"` and message listing the saturated pools.
       - If **all** candidates are `unavailable` (none `runnableNow` and none `saturated`) → **fail fast** with `errorKind: "rate_limited"` (or `"auth_error"`), returning a concise summary of every pool's state and earliest reset time. Never blindly invoke `coolingDown[0]`.
3. **Post-attempt handling:**
   - Always release the slot lease in `finally`.
   - On success: `recordSuccess`, return result with full `attempts` trace.
   - On failure:
     - Record `FallbackAttemptRecord` (`target`, `poolId`, `outcome: "failed"`, `errorKind`, `durationMs`, `reason`).
     - If `rateLimited`: `recordRateLimit` (pool-level + exact `Resets in`) and trigger debounced quota refresh.
     - If `auth_error`: `recordAuthError`.
     - If non-retryable (e.g. `not_installed` or fatal prompt error? Keep existing behavior: try next fallback on `rate_limited`, `auth_error`, `timeout`, `not_installed`, `unknown`).
     - Continue loop to next candidate (now immediately seeing the newly recorded pool cooldown!).

---

### 5.7 Orchestrator, Hook & UI Integration

1. **PreInvocation Hook (`src/hooks.ts`):**
   - Read `~/.agent-mesh/state/quota-budget.json` + `~/.agent-mesh/state/slots.json` synchronously (<2ms; ignore if missing).
   - Append a concise, actionable concurrency line to the injected system message:
     ```text
     Quota & parallelism budget: opencode:go=10/10 free (84% 5h, 3%/h) | antigravity:gemini=1/2 free (28% 5h, 16%/h, throttled) | antigravity:third-party=0/1 free (cooldown 4h22m). Scale parallel fan-out to available slots per provider.
     ```
2. **MCP Tools & Backwards-Compatible Trace (`src/mcp/server.ts`, `src/runners/index.ts` *(builder-check call)*):**
   - `mesh_list_models`: add `quotaBudgets: PoolBudget[]` alongside `activeCooldowns`/`authErrors`.
   - Keep existing `ExecuteResult.attempts: AttemptSummary[]` contract backwards-compatible, extending `AttemptSummary` with optional fields (`poolId?`, `outcome?: "ok" | "failed" | "skipped" | "spillover"`, `reason?`) and adding `fallbackTrace?: FallbackAttemptRecord[]` to `LiveRunRecord` and MCP responses so callers and UI see the exact chain of skips/spillovers/failures without breaking existing consumers.
3. **CLI (`src/cli.ts`):**
   - Add `agent-mesh quota` (and `agent-mesh quota --json`, `agent-mesh quota --refresh`) displaying per-pool window, remaining %, reset time, burn rate (`%/h` + TTE), `active/allowed` slots, and state.
4. **MCP Monitor Side Pane (`src/mcp/app/subagents-view.ts` & `state.ts`):**
   - Add a compact **Quota Bar** beneath the topbar showing active pools as compact pills: e.g. `OC 84% · 2/10`, `AG-Gem 28% · 1/1 ↓`, `AG-3P 0% · CD 4h`.
   - On run rows, replace raw `fallback #4` with concise human-readable trace, e.g. `spillover: AG-Gem → OC` or `fallback: AG-Gem (429) → OC` (full trace in detail pane).
5. **Web UI (`web/src/views/QuotaView.tsx`, `src/web/server.ts`):**
   - Extend `GET /api/usage` (or add `GET /api/quota/budget`) to return `PoolBudget[]` with burn rate, `active/allowed` slots, and pool state.
   - Display burn rate (`%/h`), `TTE vs Reset`, and `Slots: active / allowed (max)` on each quota card in `QuotaView`.

---

## 6. Left to the Builder

- Exact lockfile retry backoff constants and JSONL compaction thresholds.
- Exact CSS layout/colors for the compact quota pills in `subagents-view.ts` and burn-rate badges in `QuotaView.tsx` (following existing design tokens).
- Exact unit/integration test structure (must cover: streaming early-abort on 429 without false positives on assistant stdout prose, `Resets in` parsing, burn-rate calculation across reset boundaries, concurrency scaling formula, cross-process slot lease + stale PID reaping, spillover vs `neverDowngrade` queueing, and pool-level cooldown skipping sibling models).
- Adding default `quotaPolicy` blocks to `config/profiles.example.json` and the three built-in presets (`antigravity-20.json`, `antigravity-100.json`, `opencode-ultra.json`).
