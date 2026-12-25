import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

interface ParsedCodexRateLimitSnapshot {
  buckets: HarnessQuotaBucket[];
  plan?: string;
  creditsBalance?: string;
}

function parseCodexRateLimitSnapshot(raw: unknown): ParsedCodexRateLimitSnapshot | null {
  if (!isRecord(raw)) return null;

  const buckets: HarnessQuotaBucket[] = [];
  const addWindow = (id: string, rawWindow: unknown) => {
    if (!isRecord(rawWindow)) return;
    const usedRaw = rawWindow.used_percent ?? rawWindow.usedPercent;
    if (typeof usedRaw !== "number" || !Number.isFinite(usedRaw)) return;
    const usedPct = clampPct(usedRaw);
    const remainingPct = clampPct(100 - usedPct);
    const minsRaw = rawWindow.window_minutes ?? rawWindow.windowDurationMins;
    const mins = typeof minsRaw === "number" && Number.isFinite(minsRaw) ? minsRaw : 0;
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
    const resetAt = normalizeResetIso(rawWindow.resets_at ?? rawWindow.resetsAt);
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

  addWindow("codex-primary", raw.primary);
  addWindow("codex-secondary", raw.secondary);
  if (buckets.length === 0) return null;

  const planRaw = raw.plan_type ?? raw.planType;
  const plan = typeof planRaw === "string" && planRaw ? planRaw : undefined;
  const credits = isRecord(raw.credits) ? raw.credits : null;
  const balanceRaw = credits?.balance;
  const creditsBalance =
    typeof balanceRaw === "string" && balanceRaw.trim() !== "" ? balanceRaw : undefined;

  return {
    buckets,
    ...(plan ? { plan } : {}),
    ...(creditsBalance !== undefined ? { creditsBalance } : {}),
  };
}

function codexQuotaDetail(source: string, snapshot: ParsedCodexRateLimitSnapshot): string {
  const balance = Number(snapshot.creditsBalance);
  return Number.isFinite(balance)
    ? `${source} (${Math.round(balance).toLocaleString()} credits)`
    : source;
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
        rate_limits?: unknown;
      };
    };

    const rl = ev.payload?.rate_limits;
    const parsedSnapshot = parseCodexRateLimitSnapshot(rl);
    if (!parsedSnapshot) return null;

    const detail = codexQuotaDetail("Latest session telemetry", parsedSnapshot);
    const parsedTs = typeof ev.timestamp === "string" ? Date.parse(ev.timestamp) : NaN;
    const eventTimestampMs = Number.isFinite(parsedTs) ? parsedTs : undefined;

    return {
      buckets: parsedSnapshot.buckets,
      ...(parsedSnapshot.plan ? { plan: parsedSnapshot.plan } : {}),
      detail,
      ...(eventTimestampMs !== undefined ? { eventTimestampMs } : {}),
    };
  } catch {
    return null;
  }
}

export function parseCodexAccountRateLimitsResult(result: unknown): {
  buckets: HarnessQuotaBucket[];
  plan?: string;
  detail: string;
} | null {
  if (!isRecord(result)) return null;

  const candidates: unknown[] = [];
  const byLimitIdRaw = result.rateLimitsByLimitId ?? result.rate_limits_by_limit_id;
  if (isRecord(byLimitIdRaw)) {
    if ("codex" in byLimitIdRaw) candidates.push(byLimitIdRaw.codex);
    for (const [key, value] of Object.entries(byLimitIdRaw)) {
      if (key === "codex" || !isRecord(value)) continue;
      const limitId = value.limitId ?? value.limit_id;
      if (limitId === "codex") candidates.push(value);
    }
  }
  candidates.push(result.rateLimits ?? result.rate_limits);

  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const limitId = candidate.limitId ?? candidate.limit_id;
    if (limitId && limitId !== "codex") continue;
    const parsed = parseCodexRateLimitSnapshot(candidate);
    if (!parsed) continue;
    return {
      buckets: parsed.buckets,
      ...(parsed.plan ? { plan: parsed.plan } : {}),
      detail: codexQuotaDetail("Live Codex account rate limits", parsed),
    };
  }
  return null;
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

function readCodexRolloutSnapshot(
  homeDir: string,
  nowMs: number,
): HarnessQuotaSnapshot {
  const fetchedAt = new Date(nowMs).toISOString();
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
  return readCodexRolloutSnapshot(homeDir, nowMs);
}

const DEFAULT_CODEX_LIVE_TIMEOUT_MS = 5_000;
const MAX_CODEX_LIVE_TIMEOUT_MS = 8_000;
const CODEX_LIVE_MAX_STDOUT_CHARS = 512 * 1024;
const codexLiveInFlight = new Map<string, Promise<unknown>>();

function buildCodexSpawnEnv(binary: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, AGENT_MESH_SUBAGENT: "1" };
  if (isAbsolute(binary)) {
    const bin = dirname(binary);
    if (!env.PATH?.split(delimiter).includes(bin) && Bun.which("node", { PATH: bin })) {
      env.PATH = env.PATH ? `${env.PATH}${delimiter}${bin}` : bin;
    }
  }
  return env;
}

function waitForChildExit(
  proc: ReturnType<typeof spawn>,
  timeoutMs: number,
): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (exited: boolean) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      proc.off("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    proc.once("exit", onExit);
    timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
  });
}

async function terminateCodexProcess(proc: ReturnType<typeof spawn>): Promise<void> {
  const destroyStreams = () => {
    for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
      try {
        stream?.destroy();
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  if (proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) {
    destroyStreams();
    return;
  }

  try {
    proc.stdin?.end();
  } catch {
    // Ignore stdin close errors during cleanup.
  }
  if (await waitForChildExit(proc, 40)) {
    destroyStreams();
    return;
  }
  try {
    proc.kill("SIGTERM");
  } catch {
    // Process may have exited already.
  }
  if (await waitForChildExit(proc, 100)) {
    destroyStreams();
    return;
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // Process may have exited already.
  }
  await waitForChildExit(proc, 100);
  destroyStreams();
}

async function readCodexAppServerRateLimits(
  binary: string,
  homeDir: string,
  timeoutMs: number,
): Promise<unknown> {
  let proc: ReturnType<typeof spawn> | null = null;
  try {
    const child = spawn(binary, ["app-server", "-c", "mcp_servers={}"], {
      cwd: homeDir,
      stdio: ["pipe", "pipe", "pipe"],
      env: buildCodexSpawnEnv(binary),
    });
    proc = child;

    return await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let initialized = false;
      let stdoutBuffer = "";
      let stdoutChars = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (ok: boolean, value: unknown) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (ok) resolve(value);
        else reject(new Error("codex app-server rate limit read failed"));
      };
      const fail = () => finish(false, undefined);
      const succeed = (value: unknown) => finish(true, value);

      const writeMessage = (message: Record<string, unknown>) => {
        if (settled) return;
        const stdin = child.stdin;
        if (!stdin) {
          fail();
          return;
        }
        try {
          stdin.write(`${JSON.stringify(message)}\n`, (error) => {
            if (error) fail();
          });
        } catch {
          fail();
        }
      };

      const handleMessage = (message: unknown) => {
        if (!isRecord(message) || typeof message.method === "string") return;
        const hasError = message.error !== undefined && message.error !== null;
        if (message.id === 1) {
          if (initialized) return;
          if (hasError || !("result" in message)) {
            fail();
            return;
          }
          initialized = true;
          writeMessage({ method: "initialized" });
          writeMessage({ id: 2, method: "account/rateLimits/read", params: {} });
          return;
        }
        if (message.id === 2) {
          if (hasError || !("result" in message)) {
            fail();
            return;
          }
          succeed(message.result);
        }
      };

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        try {
          handleMessage(JSON.parse(trimmed));
        } catch {
          // Ignore malformed stdout noise; the deadline bounds the exchange.
        }
      };

      const flushTrailingStdout = () => {
        if (settled || !stdoutBuffer.trim()) return;
        const trailing = stdoutBuffer;
        stdoutBuffer = "";
        handleLine(trailing);
      };

      const onStdoutData = (chunk: Buffer | string) => {
        if (settled) return;
        const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
        stdoutChars += text.length;
        if (stdoutChars > CODEX_LIVE_MAX_STDOUT_CHARS) {
          fail();
          return;
        }
        stdoutBuffer += text;
        let newlineIndex: number;
        while ((newlineIndex = stdoutBuffer.indexOf("\n")) >= 0) {
          const line = stdoutBuffer.slice(0, newlineIndex);
          stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
          handleLine(line);
          if (settled) return;
        }
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", onStdoutData);
      child.stdout?.on("end", flushTrailingStdout);
      child.stdout?.on("error", fail);
      if (child.stderr) {
        child.stderr.on("error", () => {});
        child.stderr.resume();
      }
      child.stdin?.on("error", fail);
      child.on("error", fail);
      child.on("close", () => {
        flushTrailingStdout();
        fail();
      });

      timer = setTimeout(fail, Math.max(1, timeoutMs));

      writeMessage({
        id: 1,
        method: "initialize",
        params: {
          clientInfo: {
            name: "agent-mesh",
            title: "Agent Mesh",
            version: "0.1.0",
          },
        },
      });
    });
  } finally {
    if (proc) await terminateCodexProcess(proc);
  }
}

function awaitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("codex app-server rate limit read timed out"));
    }, Math.max(1, timeoutMs));
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function startCodexLiveRead(
  binary: string,
  homeDir: string,
  timeoutMs: number,
): Promise<unknown> {
  const key = `${binary}\u0000${homeDir}`;
  const existing = codexLiveInFlight.get(key);
  if (existing) return awaitWithTimeout(existing, timeoutMs);
  let tracked!: Promise<unknown>;
  tracked = readCodexAppServerRateLimits(binary, homeDir, timeoutMs).finally(() => {
    if (codexLiveInFlight.get(key) === tracked) {
      codexLiveInFlight.delete(key);
    }
  });
  codexLiveInFlight.set(key, tracked);
  return tracked;
}

function resolveCodexLiveBinary(
  homeDir: string,
  explicitHomeDir: boolean,
): string | null {
  if (explicitHomeDir) {
    const local = Bun.which("codex", { PATH: join(homeDir, ".local", "bin") });
    if (local) return local;
  }
  const fromCurrentPath = Bun.which("codex", { PATH: process.env.PATH ?? "" });
  if (fromCurrentPath) return fromCurrentPath;
  return resolveBinary("codex", homeDir);
}

export async function collectCodexQuotaSnapshot(opts?: {
  homeDir?: string;
  nowMs?: number;
  timeoutMs?: number;
  binary?: string;
  live?: boolean;
}): Promise<HarnessQuotaSnapshot> {
  const homeDir = opts?.homeDir ?? homedir();
  const nowMs = opts?.nowMs ?? Date.now();
  const fetchedAt = new Date(nowMs).toISOString();
  const binary =
    opts?.binary ?? resolveCodexLiveBinary(homeDir, opts?.homeDir !== undefined);
  if (!binary) {
    return {
      runner: "codex",
      status: "not_installed",
      detail: "codex CLI not found",
      fetchedAt,
      buckets: [],
    };
  }
  if (opts?.live === false) {
    return readCodexRolloutSnapshot(homeDir, nowMs);
  }

  const timeoutMs = Math.max(
    1,
    Math.min(opts?.timeoutMs ?? DEFAULT_CODEX_LIVE_TIMEOUT_MS, MAX_CODEX_LIVE_TIMEOUT_MS),
  );
  try {
    const result = await startCodexLiveRead(binary, homeDir, timeoutMs);
    const parsed = parseCodexAccountRateLimitsResult(result);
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
  } catch {
    // Fall back to offline rollout telemetry when live refresh fails.
  }

  return readCodexRolloutSnapshot(homeDir, nowMs);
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
  nowMs?: number;
  codexLive?: boolean;
}): Promise<HarnessQuotaSnapshot[]> {
  const homeDir = opts?.homeDir ?? homedir();
  const timeoutMs = opts?.timeoutMs ?? 20_000;
  const nowMs = opts?.nowMs ?? Date.now();

  const [antigravity, codex, opencode] = await Promise.all([
    collectAntigravityQuota(homeDir, timeoutMs),
    collectCodexQuotaSnapshot({
      homeDir,
      nowMs,
      timeoutMs,
      ...(opts?.codexLive === false ? { live: false } : {}),
    }),
    collectOpenCodeUsage(homeDir, timeoutMs),
  ]);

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
