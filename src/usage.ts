import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveBinary } from "./providers.ts";
import { runSubprocess } from "./runners/shared.ts";
import type { HarnessQuotaBucket, HarnessQuotaSnapshot } from "./types.ts";

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function normalizeResetIso(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 1_000_000_000) {
    // Unix seconds vs ms
    const ms = raw > 1e12 ? raw : raw * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim()) {
    const t = Date.parse(raw);
    // Ignore epoch placeholder 1970-01-01 when bucket is unused (100% remaining).
    if (Number.isFinite(t) && t > 86_400_000) {
      return new Date(t).toISOString();
    }
  }
  return undefined;
}

export function parseAgyUsageJson(stdout: string): {
  ok: boolean;
  buckets: HarnessQuotaBucket[];
  detail: string;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { ok: false, buckets: [], detail: "Empty response from agy usage" };

  try {
    const parsed = JSON.parse(trimmed) as {
      status?: string;
      command?: {
        data?: {
          groups?: Array<{
            name?: string;
            buckets?: Array<{
              id?: string;
              name?: string;
              window?: string;
              remaining_fraction?: number;
              reset_time?: string;
            }>;
          }>;
        };
      };
    };

    const groups = parsed.command?.data?.groups ?? [];
    const buckets: HarnessQuotaBucket[] = [];

    for (const group of groups) {
      const groupName = group.name?.trim() || "Antigravity";
      for (const b of group.buckets ?? []) {
        if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) {
          continue;
        }
        const remainingPct = clampPct(b.remaining_fraction * 100);
        const usedPct = clampPct(100 - remainingPct);
        const winRaw = (b.window ?? "").toLowerCase();
        const window: HarnessQuotaBucket["window"] =
          winRaw === "5h" ? "5h" : winRaw === "weekly" ? "weekly" : "custom";
        const resetAt = normalizeResetIso(b.reset_time);
        buckets.push({
          id: b.id || `${groupName}:${winRaw || b.name || buckets.length}`,
          group: groupName,
          label: window === "5h" ? "5h limit" : window === "weekly" ? "Weekly limit" : b.name || "Limit",
          window,
          remainingPct,
          usedPct,
          ...(resetAt ? { resetAt } : {}),
        });
      }
    }

    if (buckets.length === 0) {
      return { ok: false, buckets: [], detail: "No quota buckets reported by agy usage" };
    }
    return { ok: true, buckets, detail: `${buckets.length} quota window(s)` };
  } catch {
    return { ok: false, buckets: [], detail: "Could not parse agy usage JSON" };
  }
}

export function parseCodexRateLimitsLine(line: string): {
  buckets: HarnessQuotaBucket[];
  plan?: string;
  detail: string;
  eventTimestampMs?: number;
} | null {
  try {
    const ev = JSON.parse(line) as {
      timestamp?: string;
      type?: string;
      payload?: {
        type?: string;
        rate_limits?: {
          plan_type?: string | null;
          primary?: { used_percent?: number; window_minutes?: number; resets_at?: number } | null;
          secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number } | null;
          credits?: { has_credits?: boolean; balance?: string | null } | null;
        };
      };
    };

    const rl = ev.payload?.rate_limits;
    if (!rl || typeof rl !== "object") return null;

    const buckets: HarnessQuotaBucket[] = [];
    const addWindow = (
      id: string,
      win: { used_percent?: number; window_minutes?: number; resets_at?: number } | null | undefined,
    ) => {
      if (!win || typeof win.used_percent !== "number" || !Number.isFinite(win.used_percent)) {
        return;
      }
      const usedPct = clampPct(win.used_percent);
      const remainingPct = clampPct(100 - usedPct);
      const mins = win.window_minutes ?? 0;
      const window: HarnessQuotaBucket["window"] =
        mins >= 6 * 24 * 60
          ? "weekly"
          : mins >= 240 && mins <= 360
            ? "5h"
            : "custom";
      const label =
        window === "weekly"
          ? "Weekly limit"
          : window === "5h"
            ? "5h limit"
            : mins > 0
              ? `${Math.round(mins / 60)}h limit`
              : "Rate limit";
      const resetAt = normalizeResetIso(win.resets_at);
      buckets.push({
        id,
        group: "Codex",
        label,
        window,
        remainingPct,
        usedPct,
        ...(resetAt ? { resetAt } : {}),
      });
    };

    addWindow("codex-primary", rl.primary);
    addWindow("codex-secondary", rl.secondary);
    if (buckets.length === 0) return null;

    const plan = typeof rl.plan_type === "string" && rl.plan_type ? rl.plan_type : undefined;
    const balanceRaw = rl.credits?.balance;
    const balanceNum =
      typeof balanceRaw === "string" && balanceRaw.trim() !== "" ? Number(balanceRaw) : NaN;
    const detail = Number.isFinite(balanceNum)
      ? `Latest session telemetry (${Math.round(balanceNum).toLocaleString()} credits)`
      : "Latest session telemetry";
    const parsedTs = typeof ev.timestamp === "string" ? Date.parse(ev.timestamp) : NaN;
    const eventTimestampMs = Number.isFinite(parsedTs) ? parsedTs : undefined;

    return {
      buckets,
      ...(plan ? { plan } : {}),
      detail,
      ...(eventTimestampMs !== undefined ? { eventTimestampMs } : {}),
    };
  } catch {
    return null;
  }
}

interface CodexSessionFile {
  path: string;
  relPath: string;
  mtimeMs: number;
  size: number;
}

function findRecentCodexSessionFiles(
  sessionsDir: string,
  mtimeLimit: number = 24,
  pathLimit: number = 12,
): CodexSessionFile[] {
  if (!existsSync(sessionsDir)) return [];
  const found: CodexSessionFile[] = [];

  const walk = (dir: string, relPrefix: string, depth: number) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = statSync(full);
          found.push({ path: full, relPath: rel, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // Ignore unreadable file.
        }
      }
    }
  };

  walk(sessionsDir, "", 0);
  const byMtime = [...found].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, mtimeLimit);
  const byPath = [...found]
    .sort((a, b) => (a.relPath < b.relPath ? 1 : a.relPath > b.relPath ? -1 : 0))
    .slice(0, pathLimit);

  const seen = new Set<string>();
  const combined: CodexSessionFile[] = [];
  for (const item of [...byMtime, ...byPath]) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    combined.push(item);
  }
  return combined;
}

const CODEX_TAIL_READ_BYTES = 256 * 1024;
const CODEX_MAX_FULL_READ_BYTES = 32 * 1024 * 1024;

function filterFreshCodexBuckets(
  buckets: HarnessQuotaBucket[],
  nowMs: number,
): HarnessQuotaBucket[] {
  return buckets.filter((b) => {
    if (!b.resetAt) return true;
    const resetMs = Date.parse(b.resetAt);
    return !Number.isFinite(resetMs) || resetMs > nowMs;
  });
}

function scanFreshRateLimitsBackwards(
  text: string,
  dropFirstPartialLine: boolean,
  nowMs: number,
): {
  parsed: NonNullable<ReturnType<typeof parseCodexRateLimitsLine>>;
  freshBuckets: HarnessQuotaBucket[];
} | null {
  const lines = text.trim().split(/\r?\n/);
  const minIndex = dropFirstPartialLine ? 1 : 0;
  for (let i = lines.length - 1; i >= minIndex; i--) {
    const line = lines[i]!;
    if (!line.includes("rate_limits")) continue;
    const parsed = parseCodexRateLimitsLine(line);
    if (!parsed) continue;
    const freshBuckets = filterFreshCodexBuckets(parsed.buckets, nowMs);
    if (freshBuckets.length > 0) {
      return { parsed, freshBuckets };
    }
  }
  return null;
}

function readLatestFreshCodexRateLimitsFromFile(
  file: CodexSessionFile,
  nowMs: number,
): {
  parsed: NonNullable<ReturnType<typeof parseCodexRateLimitsLine>>;
  freshBuckets: HarnessQuotaBucket[];
} | null {
  if (file.size <= CODEX_TAIL_READ_BYTES) {
    return scanFreshRateLimitsBackwards(readFileSync(file.path, "utf8"), false, nowMs);
  }

  let fd: number | null = null;
  try {
    fd = openSync(file.path, "r");
    const buf = Buffer.allocUnsafe(CODEX_TAIL_READ_BYTES);
    const bytesRead = readSync(fd, buf, 0, CODEX_TAIL_READ_BYTES, file.size - CODEX_TAIL_READ_BYTES);
    const tailText = buf.subarray(0, bytesRead).toString("utf8");
    const fromTail = scanFreshRateLimitsBackwards(tailText, true, nowMs);
    if (fromTail) return fromTail;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  if (file.size <= CODEX_MAX_FULL_READ_BYTES) {
    return scanFreshRateLimitsBackwards(readFileSync(file.path, "utf8"), false, nowMs);
  }
  return null;
}

interface CodexRateLimitCandidate {
  parsed: NonNullable<ReturnType<typeof parseCodexRateLimitsLine>>;
  freshBuckets: HarnessQuotaBucket[];
  eventTimestampMs?: number;
  maxResetAtMs: number;
  mtimeMs: number;
}

function isNewerCodexCandidate(
  candidate: CodexRateLimitCandidate,
  current: CodexRateLimitCandidate,
): boolean {
  // Strictly transitive total order:
  // (hasEventTimestamp, eventTimestampMs, maxResetAtMs, mtimeMs)
  const candHasTs = candidate.eventTimestampMs !== undefined ? 1 : 0;
  const currHasTs = current.eventTimestampMs !== undefined ? 1 : 0;
  if (candHasTs !== currHasTs) return candHasTs > currHasTs;

  const candTs = candidate.eventTimestampMs ?? 0;
  const currTs = current.eventTimestampMs ?? 0;
  if (candTs !== currTs) return candTs > currTs;

  if (candidate.maxResetAtMs !== current.maxResetAtMs) {
    return candidate.maxResetAtMs > current.maxResetAtMs;
  }
  return candidate.mtimeMs > current.mtimeMs;
}

export function readCodexQuotaSnapshot(
  homeDir: string = homedir(),
  nowMs: number = Date.now(),
): HarnessQuotaSnapshot {
  const fetchedAt = new Date(nowMs).toISOString();
  const binary = resolveBinary("codex", homeDir);
  if (!binary) {
    return {
      runner: "codex",
      status: "not_installed",
      detail: "codex CLI not found",
      fetchedAt,
      buckets: [],
    };
  }

  const sessionsDir = join(homeDir, ".codex", "sessions");
  const files = findRecentCodexSessionFiles(sessionsDir);
  let best: CodexRateLimitCandidate | null = null;

  for (const file of files) {
    try {
      const match = readLatestFreshCodexRateLimitsFromFile(file, nowMs);
      if (!match) continue;
      const { parsed, freshBuckets } = match;

      let maxResetAtMs = 0;
      for (const b of freshBuckets) {
        if (!b.resetAt) continue;
        const resetMs = Date.parse(b.resetAt);
        if (Number.isFinite(resetMs) && resetMs > maxResetAtMs) {
          maxResetAtMs = resetMs;
        }
      }

      const candidate: CodexRateLimitCandidate = {
        parsed,
        freshBuckets,
        ...(parsed.eventTimestampMs !== undefined ? { eventTimestampMs: parsed.eventTimestampMs } : {}),
        maxResetAtMs,
        mtimeMs: file.mtimeMs,
      };
      if (!best || isNewerCodexCandidate(candidate, best)) {
        best = candidate;
      }
    } catch {
      // Try next file.
    }
  }

  if (best) {
    return {
      runner: "codex",
      status: "ok",
      detail: best.parsed.detail,
      ...(best.parsed.plan ? { plan: best.parsed.plan } : {}),
      fetchedAt,
      buckets: best.freshBuckets,
    };
  }

  return {
    runner: "codex",
    status: "unavailable",
    detail: "No recent Codex session rate-limit telemetry found",
    fetchedAt,
    buckets: [],
  };
}

export function parseOpenCodeStatsJson(stdout: string, windowLabel: string = "Last 7 days"): {
  ok: boolean;
  usageWindow?: HarnessQuotaSnapshot["usageWindow"];
  detail: string;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { ok: false, detail: "Empty response from opencode stats" };

  try {
    const parsed = JSON.parse(trimmed) as {
      sessions?: number;
      prompts?: number;
      cost?: number;
      tokens?: {
        input?: number;
        output?: number;
        reasoning?: number;
        cache?: { read?: number; write?: number };
      };
    };

    const inputTokens = typeof parsed.tokens?.input === "number" ? parsed.tokens.input : 0;
    const outputTokens = typeof parsed.tokens?.output === "number" ? parsed.tokens.output : 0;
    const reasoningTokens =
      typeof parsed.tokens?.reasoning === "number" ? parsed.tokens.reasoning : 0;
    const cacheReadTokens =
      typeof parsed.tokens?.cache?.read === "number" ? parsed.tokens.cache.read : 0;
    const cacheWriteTokens =
      typeof parsed.tokens?.cache?.write === "number" ? parsed.tokens.cache.write : 0;
    const totalTokens =
      inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens;
    const sessions = typeof parsed.sessions === "number" ? parsed.sessions : undefined;
    const prompts = typeof parsed.prompts === "number" ? parsed.prompts : undefined;
    const costUsd = typeof parsed.cost === "number" ? parsed.cost : undefined;

    return {
      ok: true,
      detail: `${sessions ?? 0} sessions, ${prompts ?? 0} prompts (${windowLabel.toLowerCase()})`,
      usageWindow: {
        label: windowLabel,
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheReadTokens,
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        totalTokens,
        ...(sessions !== undefined ? { sessions } : {}),
        ...(prompts !== undefined ? { prompts } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      },
    };
  } catch {
    return { ok: false, detail: "Could not parse opencode stats JSON" };
  }
}

interface RawOpenCodeGoWindow {
  status?: string;
  percent?: number;
  usedPercent?: number;
  resetsAt?: string | number;
  resetAt?: string | number;
  reset_at?: string | number;
}

export function parseOpenCodeGoUsageJson(stdout: string): {
  ok: boolean;
  buckets: HarnessQuotaBucket[];
  plan?: string;
  detail: string;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { ok: false, buckets: [], detail: "Empty response from OpenCode Go usage" };

  try {
    const parsed = JSON.parse(trimmed) as {
      usage?: {
        rolling?: RawOpenCodeGoWindow | null;
        weekly?: RawOpenCodeGoWindow | null;
        monthly?: RawOpenCodeGoWindow | null;
      };
      rolling?: RawOpenCodeGoWindow | null;
      weekly?: RawOpenCodeGoWindow | null;
      monthly?: RawOpenCodeGoWindow | null;
    };

    const root = parsed.usage && typeof parsed.usage === "object" ? parsed.usage : parsed;
    const specs: Array<{
      key: "rolling" | "weekly" | "monthly";
      id: string;
      label: string;
      window: HarnessQuotaBucket["window"];
    }> = [
      { key: "rolling", id: "opencode-go-rolling", label: "5h limit", window: "5h" },
      { key: "weekly", id: "opencode-go-weekly", label: "Weekly limit", window: "weekly" },
      { key: "monthly", id: "opencode-go-monthly", label: "Monthly limit", window: "monthly" },
    ];

    const buckets: HarnessQuotaBucket[] = [];
    for (const spec of specs) {
      const win = root[spec.key];
      if (!win || typeof win !== "object") continue;
      const rawPct =
        typeof win.percent === "number"
          ? win.percent
          : typeof win.usedPercent === "number"
            ? win.usedPercent
            : NaN;
      if (!Number.isFinite(rawPct)) continue;

      const usedPct = clampPct(rawPct);
      const remainingPct = clampPct(100 - usedPct);
      const resetAt = normalizeResetIso(win.resetsAt ?? win.resetAt ?? win.reset_at);
      buckets.push({
        id: spec.id,
        group: "OpenCode",
        label: spec.label,
        window: spec.window,
        remainingPct,
        usedPct,
        ...(resetAt ? { resetAt } : {}),
      });
    }

    if (buckets.length === 0) {
      return { ok: false, buckets: [], detail: "No quota buckets reported by OpenCode Go" };
    }
    return {
      ok: true,
      buckets,
      plan: "go",
      detail: `${buckets.length} quota window(s)`,
    };
  } catch {
    return { ok: false, buckets: [], detail: "Could not parse OpenCode Go usage JSON" };
  }
}

function extractSecretToken(raw: unknown): string | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
      try {
        return extractSecretToken(JSON.parse(trimmed));
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    for (const field of ["key", "access", "accessToken", "token"]) {
      const val = obj[field];
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
  }
  return null;
}

export function readOpenCodeGoApiKeys(
  homeDir: string = homedir(),
  env?: Record<string, string | undefined>,
): string[] {
  const effectiveEnv = env ?? (homeDir === homedir() ? process.env : {});
  const seen = new Set<string>();
  const ordered: string[] = [];
  const pushKey = (candidate: string | null | undefined) => {
    const k = candidate?.trim();
    if (!k || seen.has(k)) return;
    seen.add(k);
    ordered.push(k);
  };

  pushKey(effectiveEnv.OPENCODE_GO_API_KEY);

  const dataDirs: string[] = [];
  if (effectiveEnv.XDG_DATA_HOME?.trim()) {
    dataDirs.push(join(effectiveEnv.XDG_DATA_HOME.trim(), "opencode"));
  }
  const defaultDataDir = join(homeDir, ".local", "share", "opencode");
  if (!dataDirs.includes(defaultDataDir)) {
    dataDirs.push(defaultDataDir);
  }

  const inactiveDbKeys: string[] = [];

  for (const dataDir of dataDirs) {
    const dbPath = join(dataDir, "opencode.db");
    if (existsSync(dbPath)) {
      let db: Database | null = null;
      try {
        db = new Database(dbPath, { readonly: true });
        const rows = db
          .query(
            `SELECT active, value FROM credential
             WHERE integration_id IN ('opencode-go', 'opencode')
             ORDER BY
               CASE WHEN integration_id = 'opencode-go' THEN 0 ELSE 1 END,
               CASE WHEN active = 1 THEN 0 WHEN active IS NULL THEN 1 ELSE 2 END,
               time_updated DESC`,
          )
          .all() as Array<{ active: number | null; value: string }>;
        for (const row of rows) {
          const token = extractSecretToken(row.value);
          if (!token) continue;
          if (row.active === 0) {
            inactiveDbKeys.push(token);
          } else {
            pushKey(token);
          }
        }
      } catch {
        // Ignore unreadable or legacy opencode.db.
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close error.
        }
      }
    }

    const authPath = join(dataDir, "auth.json");
    if (existsSync(authPath)) {
      try {
        const parsed = JSON.parse(readFileSync(authPath, "utf8")) as Record<string, unknown>;
        pushKey(extractSecretToken(parsed["opencode-go"]));
        pushKey(extractSecretToken(parsed.opencode));
      } catch {
        // Ignore malformed auth.json.
      }
    }
  }

  for (const key of inactiveDbKeys) {
    pushKey(key);
  }

  return ordered;
}

const OPENCODE_GO_USAGE_ENDPOINTS = [
  "https://opencode.ai/zen/go/v1/usage",
  "https://opencode.ai/inference/go/v1/usage",
] as const;

export async function collectOpenCodeGoQuota(opts?: {
  homeDir?: string;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
}): Promise<{
  ok: boolean;
  buckets: HarnessQuotaBucket[];
  plan?: string;
  detail: string;
}> {
  const homeDir = opts?.homeDir ?? homedir();
  const timeoutMs = Math.min(opts?.timeoutMs ?? 8_000, 8_000);
  const fetchFn = opts?.fetchImpl ?? fetch;

  const keys = readOpenCodeGoApiKeys(homeDir, opts?.env);
  if (keys.length === 0) {
    return { ok: false, buckets: [], detail: "No OpenCode Go credentials found" };
  }

  let lastDetail = "OpenCode Go quota request failed";

  for (const key of keys) {
    for (const url of OPENCODE_GO_USAGE_ENDPOINTS) {
      try {
        const res = await fetchFn(url, {
          headers: {
            Authorization: `Bearer ${key}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 401 || res.status === 403) {
          lastDetail = `OpenCode Go auth rejected (${res.status})`;
          break; // Try next candidate key.
        }

        if (res.status === 404) {
          lastDetail = `OpenCode Go endpoint not found (${res.status})`;
          continue; // Try fallback endpoint.
        }

        if (!res.ok) {
          lastDetail = `OpenCode Go usage returned HTTP ${res.status}`;
          continue;
        }

        const text = await res.text();
        const parsed = parseOpenCodeGoUsageJson(text);
        if (parsed.ok) {
          return parsed;
        }
        lastDetail = parsed.detail;
      } catch (error) {
        lastDetail =
          error instanceof Error ? error.message : "OpenCode Go usage request failed";
      }
    }
  }

  return { ok: false, buckets: [], detail: lastDetail };
}

async function collectAntigravityQuota(
  homeDir: string,
  timeoutMs: number,
): Promise<HarnessQuotaSnapshot> {
  const fetchedAt = new Date().toISOString();
  const binary = resolveBinary("agy", homeDir);
  if (!binary) {
    return {
      runner: "antigravity",
      status: "not_installed",
      detail: "agy CLI not found",
      fetchedAt,
      buckets: [],
    };
  }

  const res = await runSubprocess([binary, "usage", "--json"], {
    cwd: homeDir,
    timeoutMs,
  });

  if (res.timedOut) {
    return {
      runner: "antigravity",
      status: "error",
      detail: `Timed out after ${Math.round(timeoutMs / 1000)}s running agy usage`,
      fetchedAt,
      buckets: [],
    };
  }

  if (res.exitCode !== 0) {
    return {
      runner: "antigravity",
      status: "error",
      detail: res.stderr.trim() || `agy usage exited with ${res.exitCode}`,
      fetchedAt,
      buckets: [],
    };
  }

  const parsed = parseAgyUsageJson(res.stdout);
  return {
    runner: "antigravity",
    status: parsed.ok ? "ok" : "unavailable",
    detail: parsed.detail,
    fetchedAt,
    buckets: parsed.buckets,
  };
}

async function collectOpenCodeUsage(
  homeDir: string,
  timeoutMs: number,
): Promise<HarnessQuotaSnapshot> {
  const fetchedAt = new Date().toISOString();
  const binary = resolveBinary("opencode", homeDir);

  const goQuotaPromise = collectOpenCodeGoQuota({ homeDir, timeoutMs });
  const statsPromise = binary
    ? runSubprocess([binary, "stats", "--days", "7", "--cost", "--json"], {
        cwd: homeDir,
        timeoutMs: Math.min(timeoutMs, 10_000),
      })
    : Promise.resolve(null);

  const [goQuota, statsRes] = await Promise.all([goQuotaPromise, statsPromise]);

  if (!binary && !goQuota.ok) {
    return {
      runner: "opencode",
      status: "not_installed",
      detail: "opencode CLI not found",
      fetchedAt,
      buckets: [],
    };
  }

  let parsedStats: ReturnType<typeof parseOpenCodeStatsJson> = {
    ok: false,
    detail: "opencode CLI not found",
  };
  if (statsRes) {
    if (statsRes.exitCode !== 0) {
      parsedStats = {
        ok: false,
        detail: statsRes.timedOut
          ? "Timed out running opencode stats"
          : statsRes.stderr.trim() || `opencode stats exited with ${statsRes.exitCode}`,
      };
    } else {
      parsedStats = parseOpenCodeStatsJson(statsRes.stdout, "Last 7 days");
    }
  }

  const ok = goQuota.ok || parsedStats.ok;
  const detail = parsedStats.ok
    ? parsedStats.detail
    : goQuota.ok
      ? goQuota.detail
      : parsedStats.detail || goQuota.detail;

  return {
    runner: "opencode",
    status: ok ? "ok" : "unavailable",
    detail,
    ...(goQuota.plan ? { plan: goQuota.plan } : {}),
    fetchedAt,
    buckets: goQuota.buckets,
    ...(parsedStats.usageWindow ? { usageWindow: parsedStats.usageWindow } : {}),
  };
}

export async function collectHarnessQuotas(opts?: {
  homeDir?: string;
  timeoutMs?: number;
}): Promise<HarnessQuotaSnapshot[]> {
  const homeDir = opts?.homeDir ?? homedir();
  const timeoutMs = opts?.timeoutMs ?? 20_000;

  const [antigravity, opencode] = await Promise.all([
    collectAntigravityQuota(homeDir, timeoutMs),
    collectOpenCodeUsage(homeDir, timeoutMs),
  ]);
  const codex = readCodexQuotaSnapshot(homeDir);

  const claudeBin = resolveBinary("claude", homeDir);
  const claude: HarnessQuotaSnapshot = {
    runner: "claude",
    status: claudeBin ? "unavailable" : "not_installed",
    detail: claudeBin
      ? "Quota API not exposed by claude CLI (tracked per-run in ledger)"
      : "claude CLI not found",
    fetchedAt: new Date().toISOString(),
    buckets: [],
  };

  return [antigravity, codex, opencode, claude];
}
