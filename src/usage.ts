import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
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
} | null {
  try {
    const ev = JSON.parse(line) as {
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

    return { buckets, ...(plan ? { plan } : {}), detail };
  } catch {
    return null;
  }
}

function findRecentCodexSessionFiles(sessionsDir: string, limit: number = 6): string[] {
  if (!existsSync(sessionsDir)) return [];
  const found: Array<{ path: string; mtimeMs: number }> = [];

  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          found.push({ path: full, mtimeMs: statSync(full).mtimeMs });
        } catch {
          // Ignore unreadable file.
        }
      }
    }
  };

  walk(sessionsDir, 0);
  return found
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, limit)
    .map((x) => x.path);
}

export function readCodexQuotaSnapshot(homeDir: string = homedir()): HarnessQuotaSnapshot {
  const fetchedAt = new Date().toISOString();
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
  const files = findRecentCodexSessionFiles(sessionsDir, 6);
  for (const file of files) {
    try {
      const content = readFileSync(file, "utf8");
      const lines = content.trim().split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!;
        if (!line.includes("rate_limits")) continue;
        const parsed = parseCodexRateLimitsLine(line);
        if (parsed) {
          return {
            runner: "codex",
            status: "ok",
            detail: parsed.detail,
            ...(parsed.plan ? { plan: parsed.plan } : {}),
            fetchedAt,
            buckets: parsed.buckets,
          };
        }
      }
    } catch {
      // Try next file.
    }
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
    const totalTokens = inputTokens + outputTokens + reasoningTokens + cacheReadTokens;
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
  if (!binary) {
    return {
      runner: "opencode",
      status: "not_installed",
      detail: "opencode CLI not found",
      fetchedAt,
      buckets: [],
    };
  }

  const res = await runSubprocess([binary, "stats", "--days", "7", "--cost", "--json"], {
    cwd: homeDir,
    timeoutMs: Math.min(timeoutMs, 10_000),
  });

  if (res.exitCode !== 0) {
    return {
      runner: "opencode",
      status: "unavailable",
      detail: res.timedOut
        ? "Timed out running opencode stats"
        : res.stderr.trim() || `opencode stats exited with ${res.exitCode}`,
      fetchedAt,
      buckets: [],
    };
  }

  const parsed = parseOpenCodeStatsJson(res.stdout, "Last 7 days");
  return {
    runner: "opencode",
    status: parsed.ok ? "ok" : "unavailable",
    detail: parsed.detail,
    fetchedAt,
    buckets: [],
    ...(parsed.usageWindow ? { usageWindow: parsed.usageWindow } : {}),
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
