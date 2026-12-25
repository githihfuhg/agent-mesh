import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectCodexQuotaSnapshot, readCodexQuotaSnapshot } from "../src/usage.ts";

const NOW_MS = Date.parse("2026-12-25T12:00:00.000Z");
const WEEK_RESET_SEC = Math.floor(Date.parse("2027-01-01T12:00:00.000Z") / 1000);
const FIVE_H_RESET_SEC = Math.floor(Date.parse("2026-12-25T16:00:00.000Z") / 1000);
const PAST_RESET_SEC = Math.floor(Date.parse("2026-12-25T10:00:00.000Z") / 1000);

interface FakeCodexConfig {
  mode?:
    | "success"
    | "init-error"
    | "read-error"
    | "hang"
    | "hang-after-init"
    | "malformed"
    | "exit";
  result?: unknown;
  errorMessage?: string;
  stderr?: string;
  delayMs?: number;
  stayAliveAfterResponse?: boolean;
  ignoreSigterm?: boolean;
  exitOnStdinEnd?: boolean;
  exitCode?: number;
  interleaveProtocolNoise?: boolean;
  includeNullError?: boolean;
  omitTrailingNewlineAndExit?: boolean;
}

interface FakeCodexHandle {
  binary: string;
  pidPath: string;
  eventsPath: string;
  configPath: string;
  events: () => Array<Record<string, unknown>>;
  setConfig: (config: FakeCodexConfig) => void;
  pid: () => number | null;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function writeFakeCodex(binDir: string, config: FakeCodexConfig): FakeCodexHandle {
  mkdirSync(binDir, { recursive: true });
  const configPath = join(binDir, "fake-codex-config.json");
  const eventsPath = join(binDir, "fake-codex-events.jsonl");
  const pidPath = join(binDir, "fake-codex.pid");
  const scriptPath = join(binDir, "fake-codex.js");
  const binary = join(binDir, "codex");

  const setConfig = (next: FakeCodexConfig) => {
    writeFileSync(configPath, JSON.stringify({ ...next, eventsPath, pidPath }), "utf8");
  };
  setConfig(config);

  const script = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const config = JSON.parse(readFileSync(new URL("./fake-codex-config.json", import.meta.url), "utf8"));
const log = (event) => appendFileSync(config.eventsPath, JSON.stringify(event) + "\\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

log({
  type: "start",
  pid: process.pid,
  args: process.argv.slice(2),
  envSubagent: process.env.AGENT_MESH_SUBAGENT,
});
writeFileSync(config.pidPath, String(process.pid));

if (config.stderr) process.stderr.write(config.stderr);
if (config.ignoreSigterm) {
  process.on("SIGTERM", () => log({ type: "sigterm" }));
}
const keepAlive =
  config.mode === "hang" ||
  config.mode === "hang-after-init" ||
  config.stayAliveAfterResponse === true ||
  config.ignoreSigterm === true ||
  config.exitOnStdinEnd === false;
if (keepAlive) setInterval(() => {}, 1000);

if (config.mode === "exit") {
  process.exit(config.exitCode ?? 1);
}

let buffer = "";
const handle = (msg) => {
  log({ type: "message", msg });
  if (msg.method === "initialize") {
    if (config.mode === "init-error") {
      send({ id: msg.id, error: { code: -32000, message: config.errorMessage ?? "init failed" } });
      return;
    }
    if (config.mode === "hang") return;
    if (config.interleaveProtocolNoise) {
      send({ method: "account/rateLimits/updated", params: { rateLimits: {} } });
      send({ id: 1, method: "server/ping", params: {} });
    }
    send({
      id: msg.id,
      ...(config.includeNullError ? { error: null } : {}),
      result: { userAgent: "fake-codex/1.0" },
    });
    return;
  }
  if (msg.method === "initialized") {
    if (config.mode === "hang-after-init") return;
    return;
  }
  if (msg.method === "account/rateLimits/read") {
    if (config.mode === "read-error") {
      send({ id: msg.id, error: { code: -32000, message: config.errorMessage ?? "read failed" } });
      return;
    }
    if (config.mode === "hang" || config.mode === "hang-after-init") return;
    if (config.mode === "malformed") {
      process.stdout.write("{not-json\\n");
      process.exit(config.exitCode ?? 0);
      return;
    }
    const respond = () => {
      if (config.interleaveProtocolNoise) {
        send({ method: "codex/event/heartbeat", params: {} });
      }
      const payload = {
        id: msg.id,
        ...(config.includeNullError ? { error: null } : {}),
        result: config.result,
      };
      if (config.omitTrailingNewlineAndExit) {
        process.stdout.write(JSON.stringify(payload), () => process.exit(0));
      } else {
        send(payload);
      }
    };
    if (config.delayMs) setTimeout(respond, config.delayMs);
    else respond();
    return;
  }
  log({ type: "unexpected-method", method: msg.method });
};

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      log({ type: "parse-error" });
    }
  }
});
process.stdin.on("end", () => {
  log({ type: "stdin-end" });
  if (config.exitOnStdinEnd !== false) process.exit(0);
});
process.stdin.on("error", () => {});
`;
  writeFileSync(scriptPath, script, "utf8");
  const wrapper = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`;
  writeFileSync(binary, wrapper, "utf8");
  chmodSync(binary, 0o755);

  return {
    binary,
    pidPath,
    eventsPath,
    configPath,
    setConfig,
    events: () => {
      if (!existsSync(eventsPath)) return [];
      return readFileSync(eventsPath, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    pid: () => {
      if (!existsSync(pidPath)) return null;
      const parsed = Number(readFileSync(pidPath, "utf8").trim());
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    },
  };
}

function writeStubBinary(binDir: string, name: string): void {
  const file = join(binDir, name);
  writeFileSync(file, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(file, 0o755);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function writeRollout(
  homeDir: string,
  opts: { primary?: Record<string, unknown>; secondary?: Record<string, unknown> },
): void {
  const dir = join(homeDir, ".codex", "sessions", "2026", "12", "25");
  mkdirSync(dir, { recursive: true });
  const line = JSON.stringify({
    timestamp: new Date(NOW_MS - 5 * 60_000).toISOString(),
    type: "event_msg",
    payload: {
      type: "token_count",
      rate_limits: {
        plan_type: "pro",
        ...(opts.primary ? { primary: opts.primary } : {}),
        ...(opts.secondary ? { secondary: opts.secondary } : {}),
      },
    },
  });
  writeFileSync(join(dir, "rollout-2026-12-25T11-55-00.jsonl"), `${line}\n`, "utf8");
}

function liveCodexResult(opts?: {
  codexPrimary?: Record<string, unknown>;
  codexSecondary?: Record<string, unknown>;
  legacyPrimary?: Record<string, unknown>;
}): Record<string, unknown> {
  return {
    rateLimits: {
      limitId: "codex",
      planType: "plus",
      primary: opts?.legacyPrimary ?? {
        usedPercent: 90,
        windowDurationMins: 10080,
        resetsAt: WEEK_RESET_SEC,
      },
    },
    rateLimitsByLimitId: {
      codex_spark: {
        limitId: "codex_spark",
        planType: "pro",
        primary: {
          usedPercent: 99,
          windowDurationMins: 10080,
          resetsAt: WEEK_RESET_SEC,
        },
      },
      codex: {
        limitId: "codex",
        planType: "pro",
        primary: opts?.codexPrimary ?? {
          usedPercent: 5,
          windowDurationMins: 300,
          resetsAt: FIVE_H_RESET_SEC,
        },
        secondary: opts?.codexSecondary ?? {
          usedPercent: 20,
          windowDurationMins: 10080,
          resetsAt: WEEK_RESET_SEC,
        },
      },
    },
  };
}

const tempDirs: string[] = [];
const originalPath = process.env.PATH;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  process.env.PATH = originalPath;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Codex live quota synchronization", () => {
  it("reads current default codex bucket via app-server with no sessions and no thread/turn calls", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-live-home-");
    const binDir = makeTempDir("agent-mesh-codex-live-bin-");
    const fake = writeFakeCodex(binDir, {
      result: liveCodexResult(),
    });

    const snapshot = await collectCodexQuotaSnapshot({
      homeDir,
      binary: fake.binary,
      timeoutMs: 2_000,
      nowMs: NOW_MS,
    });

    expect(snapshot.status).toBe("ok");
    expect(snapshot.plan).toBe("pro");
    expect(snapshot.detail).toContain("Live Codex");
    expect(snapshot.buckets).toEqual([
      {
        id: "codex-primary",
        group: "Codex",
        label: "5h limit",
        window: "5h",
        remainingPct: 95,
        usedPct: 5,
        resetAt: new Date(FIVE_H_RESET_SEC * 1000).toISOString(),
      },
      {
        id: "codex-secondary",
        group: "Codex",
        label: "Weekly limit",
        window: "weekly",
        remainingPct: 80,
        usedPct: 20,
        resetAt: new Date(WEEK_RESET_SEC * 1000).toISOString(),
      },
    ]);

    const events = fake.events();
    const start = events.find((e) => e.type === "start");
    expect(start?.args).toEqual(["app-server", "-c", "mcp_servers={}"]);
    expect(start?.envSubagent).toBe("1");

    const methods = events
      .filter((e) => e.type === "message")
      .map((e) => (e.msg as { method?: string }).method);
    expect(methods).toEqual(["initialize", "initialized", "account/rateLimits/read"]);
    expect(methods.some((m) => /thread|turn|login/.test(m ?? ""))).toBe(false);
    expect(events.some((e) => e.type === "unexpected-method")).toBe(false);

    const pid = fake.pid();
    expect(pid).not.toBeNull();
    expect(isProcessAlive(pid!)).toBe(false);
  });

  it("supports legacy rateLimits-only app-server responses and explicit home .local/bin resolution", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-legacy-home-");
    const fake = writeFakeCodex(join(homeDir, ".local", "bin"), {
      result: {
        rateLimits: {
          planType: "plus",
          primary: {
            usedPercent: 10,
            windowDurationMins: 300,
            resetsAt: FIVE_H_RESET_SEC,
          },
        },
      },
    });

    const snapshot = await collectCodexQuotaSnapshot({
      homeDir,
      timeoutMs: 2_000,
      nowMs: NOW_MS,
    });

    expect(fake.binary).toContain(join(".local", "bin", "codex"));

    expect(snapshot.status).toBe("ok");
    expect(snapshot.plan).toBe("plus");
    expect(snapshot.buckets).toEqual([
      {
        id: "codex-primary",
        group: "Codex",
        label: "5h limit",
        window: "5h",
        remainingPct: 90,
        usedPct: 10,
        resetAt: new Date(FIVE_H_RESET_SEC * 1000).toISOString(),
      },
    ]);
  });

  it("coalesces concurrent live reads across different timeouts into a single app-server call", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-coalesce-home-");
    const binDir = makeTempDir("agent-mesh-codex-coalesce-bin-");
    const fake = writeFakeCodex(binDir, {
      result: liveCodexResult(),
      delayMs: 120,
    });

    const [first, second] = await Promise.all([
      collectCodexQuotaSnapshot({
        homeDir,
        binary: fake.binary,
        timeoutMs: 2_000,
        nowMs: NOW_MS,
      }),
      collectCodexQuotaSnapshot({
        homeDir,
        binary: fake.binary,
        timeoutMs: 4_500,
        nowMs: NOW_MS,
      }),
    ]);

    expect(first.status).toBe("ok");
    expect(second.status).toBe("ok");
    expect(first.buckets.find((b) => b.window === "weekly")?.remainingPct).toBe(80);
    expect(second.buckets.find((b) => b.window === "weekly")?.remainingPct).toBe(80);
    expect(fake.events().filter((e) => e.type === "start")).toHaveLength(1);
    const pid = fake.pid();
    expect(pid).not.toBeNull();
    expect(isProcessAlive(pid!)).toBe(false);
  });

  it("handles interleaved notifications, server requests with id=1, error=null, and trailing-newline-free EOF", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-noise-home-");
    const binDir = makeTempDir("agent-mesh-codex-noise-bin-");
    const fake = writeFakeCodex(binDir, {
      result: liveCodexResult(),
      interleaveProtocolNoise: true,
      includeNullError: true,
      omitTrailingNewlineAndExit: true,
    });

    const snapshot = await collectCodexQuotaSnapshot({
      homeDir,
      binary: fake.binary,
      timeoutMs: 2_000,
      nowMs: NOW_MS,
    });

    expect(snapshot.status).toBe("ok");
    expect(snapshot.plan).toBe("pro");
    expect(snapshot.buckets).toHaveLength(2);
    expect(snapshot.buckets[0]?.remainingPct).toBe(95);
    expect(snapshot.buckets[1]?.remainingPct).toBe(80);
  });

  it("falls back to rollout telemetry on malformed stdout or immediate process exit without leaking secrets", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-malformed-home-");
    const binDir = makeTempDir("agent-mesh-codex-malformed-bin-");
    writeRollout(homeDir, {
      primary: {
        used_percent: 25,
        window_minutes: 10080,
        resets_at: WEEK_RESET_SEC,
      },
    });
    const fake = writeFakeCodex(binDir, {
      mode: "malformed",
      stderr: "SECRET_MALFORMED_TOKEN_999\n",
    });

    const malformed = await collectCodexQuotaSnapshot({
      homeDir,
      binary: fake.binary,
      timeoutMs: 2_000,
      nowMs: NOW_MS,
    });
    expect(malformed.status).toBe("ok");
    expect(malformed.buckets[0]?.remainingPct).toBe(75);
    expect(JSON.stringify(malformed)).not.toContain("SECRET_MALFORMED_TOKEN_999");

    fake.setConfig({
      mode: "exit",
      exitCode: 2,
      stderr: "SECRET_EXIT_TOKEN_111\n",
    });
    const exited = await collectCodexQuotaSnapshot({
      homeDir,
      binary: fake.binary,
      timeoutMs: 2_000,
      nowMs: NOW_MS,
    });
    expect(exited.status).toBe("ok");
    expect(exited.buckets[0]?.remainingPct).toBe(75);
    expect(JSON.stringify(exited)).not.toContain("SECRET_EXIT_TOKEN_111");
  });

  it("prefers live default codex bucket over stale-but-unexpired weekly rollout data and reflects 5h reset", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-stale-home-");
    const binDir = makeTempDir("agent-mesh-codex-stale-bin-");
    writeRollout(homeDir, {
      // Expired 5h bucket should be dropped offline.
      primary: {
        used_percent: 50,
        window_minutes: 300,
        resets_at: PAST_RESET_SEC,
      },
      // Unexpired weekly bucket that is stale (no new Codex chats since).
      secondary: {
        used_percent: 90,
        window_minutes: 10080,
        resets_at: WEEK_RESET_SEC,
      },
    });

    const offline = readCodexQuotaSnapshot(homeDir, NOW_MS);
    expect(offline.status).toBe("ok");
    expect(offline.buckets).toHaveLength(1);
    expect(offline.buckets[0]?.window).toBe("weekly");
    expect(offline.buckets[0]?.remainingPct).toBe(10);

    const fake = writeFakeCodex(binDir, {
      result: liveCodexResult({
        codexPrimary: {
          usedPercent: 0,
          windowDurationMins: 300,
          resetsAt: FIVE_H_RESET_SEC,
        },
        codexSecondary: {
          usedPercent: 30,
          windowDurationMins: 10080,
          resetsAt: WEEK_RESET_SEC,
        },
      }),
    });

    const live = await collectCodexQuotaSnapshot({
      homeDir,
      binary: fake.binary,
      timeoutMs: 2_000,
      nowMs: NOW_MS,
    });

    expect(live.status).toBe("ok");
    expect(live.buckets).toHaveLength(2);
    expect(live.buckets[0]).toMatchObject({
      window: "5h",
      remainingPct: 100,
      usedPct: 0,
      resetAt: new Date(FIVE_H_RESET_SEC * 1000).toISOString(),
    });
    expect(live.buckets[1]).toMatchObject({
      window: "weekly",
      remainingPct: 70,
      usedPct: 30,
      resetAt: new Date(WEEK_RESET_SEC * 1000).toISOString(),
    });

    // Offline sync API must remain unchanged for callers that opt out / fail live.
    const stillOffline = readCodexQuotaSnapshot(homeDir, NOW_MS);
    expect(stillOffline.buckets[0]?.remainingPct).toBe(10);
  });

  it("falls back to rollout telemetry on live failures without leaking stderr or error text", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-fallback-home-");
    const binDir = makeTempDir("agent-mesh-codex-fallback-bin-");
    writeRollout(homeDir, {
      primary: {
        used_percent: 40,
        window_minutes: 10080,
        resets_at: WEEK_RESET_SEC,
      },
    });
    const fake = writeFakeCodex(binDir, {
      mode: "read-error",
      errorMessage: "SECRET_ERROR_TOKEN_123",
      stderr: "SECRET_STDERR_TOKEN_456\n",
    });

    const snapshot = await collectCodexQuotaSnapshot({
      homeDir,
      binary: fake.binary,
      timeoutMs: 2_000,
      nowMs: NOW_MS,
    });

    expect(snapshot.status).toBe("ok");
    expect(snapshot.buckets).toHaveLength(1);
    expect(snapshot.buckets[0]?.remainingPct).toBe(60);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("SECRET_ERROR_TOKEN_123");
    expect(serialized).not.toContain("SECRET_STDERR_TOKEN_456");
    expect(fake.events().some((e) => (e.type as string) === "start")).toBe(true);
  });

  it("returns unavailable on initialize error without sending account/rateLimits/read or leaking details", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-init-fail-home-");
    const binDir = makeTempDir("agent-mesh-codex-init-fail-bin-");
    const fake = writeFakeCodex(binDir, {
      mode: "init-error",
      errorMessage: "SECRET_INIT_ERROR_789",
      stderr: "SECRET_INIT_STDERR_000\n",
    });

    const snapshot = await collectCodexQuotaSnapshot({
      homeDir,
      binary: fake.binary,
      timeoutMs: 2_000,
      nowMs: NOW_MS,
    });

    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.buckets).toEqual([]);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("SECRET_INIT_ERROR_789");
    expect(serialized).not.toContain("SECRET_INIT_STDERR_000");
    const methods = fake
      .events()
      .filter((e) => e.type === "message")
      .map((e) => (e.msg as { method?: string }).method);
    expect(methods).toEqual(["initialize"]);
  });

  it("bounds hanging app-server requests and force-kills a SIGTERM-ignoring fake CLI", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-timeout-home-");
    const binDir = makeTempDir("agent-mesh-codex-timeout-bin-");
    const fake = writeFakeCodex(binDir, {
      mode: "hang",
      ignoreSigterm: true,
      exitOnStdinEnd: false,
      stderr: "SECRET_HANG_TOKEN\n",
    });

    const startedAt = Date.now();
    const snapshot = await collectCodexQuotaSnapshot({
      homeDir,
      binary: fake.binary,
      timeoutMs: 150,
      nowMs: NOW_MS,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(snapshot.status).toBe("unavailable");
    expect(snapshot.buckets).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain("SECRET_HANG_TOKEN");
    expect(elapsedMs).toBeLessThan(2_000);

    const pid = fake.pid();
    expect(pid).not.toBeNull();
    expect(isProcessAlive(pid!)).toBe(false);
    expect(fake.events().some((e) => e.type === "sigterm")).toBe(true);
  });

  it("cleans up a successful live process that stays alive after responding", async () => {
    const homeDir = makeTempDir("agent-mesh-codex-cleanup-home-");
    const binDir = makeTempDir("agent-mesh-codex-cleanup-bin-");
    const fake = writeFakeCodex(binDir, {
      result: liveCodexResult(),
      stayAliveAfterResponse: true,
      exitOnStdinEnd: false,
    });

    const snapshot = await collectCodexQuotaSnapshot({
      homeDir,
      binary: fake.binary,
      timeoutMs: 2_000,
      nowMs: NOW_MS,
    });

    expect(snapshot.status).toBe("ok");
    const pid = fake.pid();
    expect(pid).not.toBeNull();
    expect(isProcessAlive(pid!)).toBe(false);
  });

  it("integrates live codex data into refresh/cache/routing paths without redundant calls", () => {
    const root = makeTempDir("agent-mesh-codex-integration-");
    const homeDir = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(homeDir, { recursive: true });
    const fake = writeFakeCodex(binDir, { result: liveCodexResult() });
    writeStubBinary(binDir, "agy");
    writeStubBinary(binDir, "opencode");

    const budgetPath = join(root, "quota-budget.json");
    const historyPath = join(root, "quota-history.jsonl");
    const lockPath = join(root, "quota-refresh.lock");
    const quotaPath = join(root, "quota.json");
    const slotsPath = join(root, "slots.json");
    const usageModule = join(import.meta.dir, "..", "src", "usage.ts");
    const monitorModule = join(import.meta.dir, "..", "src", "quota-monitor.ts");

    // Run in a child Bun process so PATH/HOME are resolved fresh (no cached Bun.which PATH)
    // and no real Codex/other CLIs are invoked.
    const script = `
import { readFileSync } from "node:fs";
import { collectHarnessQuotas, readCodexQuotaSnapshot } from ${JSON.stringify(usageModule)};
import { ensureFreshQuotaBudget, readQuotaBudget, refreshQuotaBudget } from ${JSON.stringify(monitorModule)};
const homeDir = ${JSON.stringify(homeDir)};
const eventsPath = ${JSON.stringify(fake.eventsPath)};
const paths = ${JSON.stringify({ budgetPath, historyPath, lockPath, quotaPath, slotsPath })};
const t0 = ${NOW_MS};
const config = { version: 1, roles: {}, defaultTimeoutMs: 900000 };
const countStarts = () => {
  try {
    return readFileSync(eventsPath, "utf8")
      .split("\\n")
      .filter((line) => line.includes('"type":"start"')).length;
  } catch {
    return 0;
  }
};
const result = {};
const harnesses = await collectHarnessQuotas({ timeoutMs: 2000, nowMs: t0 });
result.order = harnesses.map((h) => h.runner);
const codex = harnesses.find((h) => h.runner === "codex");
result.codexStatus = codex?.status ?? null;
result.codexWeekly = codex?.buckets.find((b) => b.window === "weekly")?.remainingPct ?? null;
result.afterCollect = countStarts();

await collectHarnessQuotas({ timeoutMs: 2000, nowMs: t0, codexLive: false });
readCodexQuotaSnapshot(homeDir, t0);
result.afterOptOut = countStarts();

const normal = await refreshQuotaBudget({ ...paths, config, nowMs: t0 });
result.afterNormal = countStarts();
result.normalRemaining = normal.pools["codex"]?.remainingPct ?? null;
result.normalWeekly = normal.pools["codex"]?.weeklyRemainingPct ?? null;

const cached = readQuotaBudget({
  budgetPath: paths.budgetPath,
  slotsPath: paths.slotsPath,
  quotaPath: paths.quotaPath,
  config,
  nowMs: t0 + 5000,
});
result.cachedRemaining = cached?.pools["codex"]?.remainingPct ?? null;
result.afterCached = countStarts();

await refreshQuotaBudget({ ...paths, config, nowMs: t0 + 10000 });
result.afterNormalDedup = countStarts();

await ensureFreshQuotaBudget({ ...paths, config, nowMs: t0 + 60000 });
result.afterEnsureFreshCached = countStarts();

const refreshed = await ensureFreshQuotaBudget({ ...paths, config, nowMs: t0 + 200000 });
result.afterEnsureFreshStale = countStarts();
result.refreshedRemaining = refreshed.pools["codex"]?.remainingPct ?? null;
result.refreshedWeekly = refreshed.pools["codex"]?.weeklyRemainingPct ?? null;

await refreshQuotaBudget({ ...paths, config, force: true, nowMs: t0 + 201000 });
result.afterForce = countStarts();

await refreshQuotaBudget({ ...paths, config, force: true, nowMs: t0 + 205000 });
result.afterForceDedup = countStarts();

process.stdout.write(JSON.stringify(result));
`;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: root,
      env: { ...process.env, PATH: binDir, HOME: homeDir },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
    const result = JSON.parse(child.stdout.toString()) as {
      order: string[];
      codexStatus: string | null;
      codexWeekly: number | null;
      afterCollect: number;
      afterOptOut: number;
      afterNormal: number;
      normalRemaining: number | null;
      normalWeekly: number | null;
      cachedRemaining: number | null;
      afterCached: number;
      afterNormalDedup: number;
      afterEnsureFreshCached: number;
      afterEnsureFreshStale: number;
      refreshedRemaining: number | null;
      refreshedWeekly: number | null;
      afterForce: number;
      afterForceDedup: number;
    };

    expect(result.order).toEqual(["antigravity", "codex", "opencode", "claude"]);
    expect(result.codexStatus).toBe("ok");
    expect(result.codexWeekly).toBe(80);
    expect(result.afterCollect).toBe(1);

    // Offline opt-out and sync read must not spawn the CLI.
    expect(result.afterOptOut).toBe(1);

    expect(result.afterNormal).toBe(2);
    expect(result.normalRemaining).toBe(95);
    expect(result.normalWeekly).toBe(80);

    // Cached budget reads and normal dedup must not invoke live again.
    expect(result.cachedRemaining).toBe(95);
    expect(result.afterCached).toBe(2);
    expect(result.afterNormalDedup).toBe(2);
    expect(result.afterEnsureFreshCached).toBe(2);

    // Stale budget used by routing triggers a single live refresh.
    expect(result.afterEnsureFreshStale).toBe(3);
    expect(result.refreshedRemaining).toBe(95);
    expect(result.refreshedWeekly).toBe(80);

    // Forced manual refresh runs once, then forced dedup prevents redundant calls.
    expect(result.afterForce).toBe(4);
    expect(result.afterForceDedup).toBe(4);
  }, 30_000);

  it("refreshes routing budget immediately after a 5h reset with no new chats and keeps hooks non-blocking", () => {
    const root = makeTempDir("agent-mesh-codex-reset-routing-");
    const homeDir = join(root, "home");
    const binDir = join(root, "bin");
    mkdirSync(homeDir, { recursive: true });

    const resetSoonSec = Math.floor((NOW_MS + 45_000) / 1000);
    const fake = writeFakeCodex(binDir, {
      result: liveCodexResult({
        codexPrimary: {
          usedPercent: 100,
          windowDurationMins: 300,
          resetsAt: resetSoonSec,
        },
        codexSecondary: {
          usedPercent: 35,
          windowDurationMins: 10080,
          resetsAt: WEEK_RESET_SEC,
        },
      }),
    });
    writeStubBinary(binDir, "agy");
    writeStubBinary(binDir, "opencode");

    const budgetPath = join(root, "quota-budget.json");
    const historyPath = join(root, "quota-history.jsonl");
    const lockPath = join(root, "quota-refresh.lock");
    const quotaPath = join(root, "quota.json");
    const slotsPath = join(root, "slots.json");
    const monitorModule = join(import.meta.dir, "..", "src", "quota-monitor.ts");
    const hooksModule = join(import.meta.dir, "..", "src", "hooks.ts");

    const script = `
import { readFileSync, writeFileSync } from "node:fs";
import { ensureFreshQuotaBudget, readQuotaBudget, refreshQuotaBudget } from ${JSON.stringify(monitorModule)};
import { buildHookAdviceFromVerdict } from ${JSON.stringify(hooksModule)};
const eventsPath = ${JSON.stringify(fake.eventsPath)};
const configPath = ${JSON.stringify(fake.configPath)};
const paths = ${JSON.stringify({ budgetPath, historyPath, lockPath, quotaPath, slotsPath })};
const t0 = ${NOW_MS};
const config = { version: 1, roles: {}, defaultTimeoutMs: 900000 };
const countStarts = () => {
  try {
    return readFileSync(eventsPath, "utf8")
      .split("\\n")
      .filter((line) => line.includes('"type":"start"')).length;
  } catch {
    return 0;
  }
};

// Initial live poll: 5h exhausted (0% remaining), resets at t0 + 45s.
const beforeReset = await refreshQuotaBudget({ ...paths, config, nowMs: t0 });

// Hook reads cached budget synchronously without spawning Codex CLI.
const cachedForHook = readQuotaBudget({
  budgetPath: paths.budgetPath,
  slotsPath: paths.slotsPath,
  quotaPath: paths.quotaPath,
  config,
  nowMs: t0 + 5_000,
});
const hookAdvice = buildHookAdviceFromVerdict(
  {
    delegate: true,
    intent: "coding",
    score: 3,
    category: "general",
    confidence: 0.9,
    risky: 0.1,
    reason: "test",
    source: "judge",
  },
  config,
  {},
  t0 + 5_000,
  "antigravity",
  "gemini-4-neon-medium",
  cachedForHook,
);
const startsAfterHook = countStarts();

// Simulate 5h reset + usage from another client on weekly bucket (no local Codex chats).
const nextCfg = JSON.parse(readFileSync(configPath, "utf8"));
nextCfg.result = ${JSON.stringify(
      liveCodexResult({
        codexPrimary: {
          usedPercent: 0,
          windowDurationMins: 300,
          resetsAt: FIVE_H_RESET_SEC,
        },
        codexSecondary: {
          usedPercent: 45,
          windowDurationMins: 10080,
          resetsAt: WEEK_RESET_SEC,
        },
      }),
    )};
writeFileSync(configPath, JSON.stringify(nextCfg), "utf8");

// At t0 + 60s (within maxStaleMs=180s, past 30s dedup, and past resetAt=t0+45s),
// ensureFreshQuotaBudget must detect the expired reset window and refresh live once.
const afterReset = await ensureFreshQuotaBudget({ ...paths, config, nowMs: t0 + 60_000 });
const startsAfterReset = countStarts();

// Subsequent routing check at t0 + 70s stays cached without redundant live calls.
await ensureFreshQuotaBudget({ ...paths, config, nowMs: t0 + 70_000 });
const startsAfterFollowup = countStarts();

process.stdout.write(JSON.stringify({
  beforeState: beforeReset.pools["codex"]?.state ?? null,
  beforeAllowed: beforeReset.pools["codex"]?.allowedConcurrency ?? null,
  hookDirectiveHasCodex: Boolean(hookAdvice.directive?.includes("Codex=")),
  startsAfterHook,
  afterState: afterReset.pools["codex"]?.state ?? null,
  afterRemaining: afterReset.pools["codex"]?.remainingPct ?? null,
  afterWeekly: afterReset.pools["codex"]?.weeklyRemainingPct ?? null,
  afterAllowed: afterReset.pools["codex"]?.allowedConcurrency ?? null,
  startsAfterReset,
  startsAfterFollowup,
}));
`;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: root,
      env: { ...process.env, PATH: binDir, HOME: homeDir },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    expect(child.stderr.toString()).toBe("");
    expect(child.exitCode).toBe(0);
    const out = JSON.parse(child.stdout.toString()) as {
      beforeState: string | null;
      beforeAllowed: number | null;
      hookDirectiveHasCodex: boolean;
      startsAfterHook: number;
      afterState: string | null;
      afterRemaining: number | null;
      afterWeekly: number | null;
      afterAllowed: number | null;
      startsAfterReset: number;
      startsAfterFollowup: number;
    };

    expect(out.beforeState).toBe("exhausted");
    expect(out.beforeAllowed).toBe(0);
    expect(out.hookDirectiveHasCodex).toBe(true);
    expect(out.startsAfterHook).toBe(1);

    expect(out.afterState).toBe("healthy");
    expect(out.afterRemaining).toBe(100);
    expect(out.afterWeekly).toBe(55);
    expect(out.afterAllowed).toBeGreaterThan(0);
    expect(out.startsAfterReset).toBe(2);
    expect(out.startsAfterFollowup).toBe(2);
  }, 30_000);
});
