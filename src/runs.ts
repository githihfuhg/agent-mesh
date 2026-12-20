import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { LiveRunMetricsTracker } from "./live-metrics.ts";
import { activeRunsPath, chatRunsDir, runLogsDir } from "./paths.ts";
import { hasErrorValue } from "./runners/shared.ts";
import type {
  ChatSummary,
  ChatTitlesMap,
  ErrorKind,
  JudgeSummary,
  LiveRunRecord,
  RunnerKind,
  RunUsage,
} from "./types.ts";

const MAX_RUNS_PER_CHAT = 30;
const MAX_STORED_CHATS = 40;
const MAX_STORED_LOGS = 200;
const MAX_TAIL_CHARS = 3_500;
const MAX_RESULT_PREVIEW_CHARS = 8_000;
const MAX_PENDING_STDOUT_LINE_CHARS = 65_536;
const STALE_RUNNING_MS = 30 * 60_000;
const FILE_LOCK_TIMEOUT_MS = 500;
const FILE_LOCK_STALE_MS = 10_000;
const FILE_LOCK_RETRY_MS = 5;

const LOCK_WAIT_BUFFER =
  typeof SharedArrayBuffer !== "undefined" ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSync(ms: number): void {
  if (LOCK_WAIT_BUFFER) {
    try {
      Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, ms);
      return;
    } catch {
      // Fallback to short busy-wait if Atomics.wait is disallowed on this thread.
    }
  }
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Short busy-wait.
  }
}

function withFileLock<T>(targetPath: string, fn: () => T): T {
  const lockPath = `${targetPath}.lock`;
  const deadline = Date.now() + FILE_LOCK_TIMEOUT_MS;
  let acquired = false;

  try {
    mkdirSync(dirname(lockPath), { recursive: true });
  } catch {
    // Ignore parent directory creation errors; mkdirSync(lockPath) handles failure.
  }

  while (true) {
    try {
      mkdirSync(lockPath);
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") {
        break;
      }
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > FILE_LOCK_STALE_MS) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Lock disappeared between mkdirSync and statSync; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        break;
      }
      sleepSync(FILE_LOCK_RETRY_MS);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        rmSync(lockPath, { recursive: true, force: true });
      } catch {
        // Ignore lock cleanup failure.
      }
    }
  }
}

export interface LiveRunsStoreOptions {
  runsPath?: string;
  chatsDir?: string;
  logsDir?: string;
  chatId?: string;
}

function normalizeChatId(chatId?: string): string | undefined {
  const trimmed = chatId?.trim();
  return trimmed ? trimmed : undefined;
}

function resolveChatsDir(opts?: LiveRunsStoreOptions): string {
  return (
    opts?.chatsDir ??
    (opts?.runsPath ? join(dirname(opts.runsPath), "chats") : chatRunsDir())
  );
}

function sanitizePrefix(chatId: string): string {
  const cleaned = chatId
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 24);
  return cleaned || "chat";
}

export function chatRunsFilePath(chatId: string, chatsDir?: string): string {
  const dir = chatsDir ?? chatRunsDir();
  const prefix = sanitizePrefix(chatId);
  const hash = createHash("sha256").update(chatId).digest("hex").slice(0, 12);
  return join(dir, `${prefix}-${hash}.json`);
}

function listChatFiles(chatsDir: string): string[] {
  if (!existsSync(chatsDir)) return [];
  try {
    return readdirSync(chatsDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => join(chatsDir, name));
  } catch {
    return [];
  }
}

function readRunsStrict(path: string): LiveRunRecord[] | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as LiveRunRecord[]) : null;
  } catch {
    return null;
  }
}

function readRunsRaw(path: string): LiveRunRecord[] {
  return readRunsStrict(path) ?? [];
}

function trimRunsForStorage(runs: LiveRunRecord[]): LiveRunRecord[] {
  if (runs.length <= MAX_RUNS_PER_CHAT) return runs;
  const runningCount = runs.reduce((acc, r) => acc + (r.status === "running" ? 1 : 0), 0);
  let remainingInactiveBudget = Math.max(0, MAX_RUNS_PER_CHAT - runningCount);
  const kept: LiveRunRecord[] = [];
  for (const run of runs) {
    if (run.status === "running") {
      kept.push(run);
    } else if (remainingInactiveBudget > 0) {
      kept.push(run);
      remainingInactiveBudget--;
    }
  }
  const keptIds = new Set(kept.map((r) => r.id));
  for (const run of runs) {
    if (!keptIds.has(run.id)) {
      stdoutLineBuffers.delete(run.id);
      liveMetricsTrackers.delete(run.id);
    }
  }
  return kept;
}

function writeRunsRaw(path: string, runs: LiveRunRecord[]): void {
  const dir = dirname(path);
  const tmpPath = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(trimRunsForStorage(runs), null, 2)}\n`, "utf8");
    renameSync(tmpPath, path);
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    // Non-fatal state persistence failure.
  }
}

function pruneOldChatFiles(chatsDir: string): void {
  try {
    const files = listChatFiles(chatsDir);
    if (files.length <= MAX_STORED_CHATS) return;
    const inactive: Array<{ full: string; mtimeMs: number; latestActivityMs: number }> = [];
    for (const full of files) {
      const runs = readRunsStrict(full);
      if (runs === null || runs.some((r) => r.status === "running")) {
        continue;
      }
      let mtimeMs = 0;
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        mtimeMs = st.mtimeMs;
      } catch {
        continue;
      }
      let latestActivityMs = 0;
      for (const r of runs) {
        const ts = Date.parse(r.updatedAt || r.startedAt);
        if (Number.isFinite(ts) && ts > latestActivityMs) {
          latestActivityMs = ts;
        }
      }
      inactive.push({ full, mtimeMs, latestActivityMs });
    }
    if (inactive.length <= MAX_STORED_CHATS) return;
    inactive.sort((a, b) => b.mtimeMs - a.mtimeMs || b.latestActivityMs - a.latestActivityMs);
    for (const old of inactive.slice(MAX_STORED_CHATS)) {
      withFileLock(old.full, () => {
        const fresh = readRunsStrict(old.full);
        if (fresh === null || fresh.some((r) => r.status === "running")) {
          return;
        }
        for (const run of fresh) {
          stdoutLineBuffers.delete(run.id);
          liveMetricsTrackers.delete(run.id);
        }
        rmSync(old.full, { force: true });
      });
    }
  } catch {
    // Ignore chat prune errors.
  }
}

function collectActiveRunIds(chatsDir: string, legacyPath: string): Set<string> {
  const activeIds = new Set<string>();
  for (const filePath of [...listChatFiles(chatsDir), legacyPath]) {
    const runs = readRunsStrict(filePath);
    if (!runs) continue;
    for (const run of runs) {
      if (run.status === "running" && run.id) {
        activeIds.add(run.id);
      }
    }
  }
  return activeIds;
}

function pruneOldLogs(logsDir: string, activeIds: ReadonlySet<string>): void {
  try {
    if (!existsSync(logsDir)) return;
    const entries = readdirSync(logsDir)
      .filter((name) => name.endsWith(".log"))
      .map((name) => {
        const id = name.slice(0, -4);
        const full = join(logsDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { id, full, mtimeMs, active: activeIds.has(id) };
      });
    const activeCount = entries.reduce((acc, e) => acc + (e.active ? 1 : 0), 0);
    const inactiveBudget = Math.max(0, MAX_STORED_LOGS - activeCount);
    const inactive = entries
      .filter((e) => !e.active)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of inactive.slice(inactiveBudget)) {
      stdoutLineBuffers.delete(old.id);
      liveMetricsTrackers.delete(old.id);
      rmSync(old.full, { force: true });
    }
  } catch {
    // Ignore log prune errors.
  }
}

function findOwningRunFilePath(id: string, opts?: LiveRunsStoreOptions): string | null {
  const explicitChatId = normalizeChatId(opts?.chatId);
  const chatsDir = resolveChatsDir(opts);
  if (explicitChatId) {
    const filePath = chatRunsFilePath(explicitChatId, chatsDir);
    return existsSync(filePath) ? filePath : null;
  }

  const legacyPath = opts?.runsPath ?? activeRunsPath();
  if (readRunsRaw(legacyPath).some((r) => r.id === id)) {
    return legacyPath;
  }

  for (const filePath of listChatFiles(chatsDir)) {
    if (readRunsRaw(filePath).some((r) => r.id === id)) {
      return filePath;
    }
  }
  return null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

const JSON_STREAMING_RUNNERS: ReadonlySet<RunnerKind> = new Set([
  "opencode",
  "codex",
  "antigravity",
]);

const AGY_TOOL_HINT_KEYS = [
  "Path",
  "path",
  "CommandLine",
  "command",
  "query",
  "SearchPath",
  "DirectoryPath",
  "Url",
] as const;

function extractAgyToolHint(stepUpdate: Record<string, unknown>): string {
  const toolInfo = asRecord(stepUpdate.tool_info);
  const params = asRecord(toolInfo?.parameters);
  if (!params) return "";
  for (const key of AGY_TOOL_HINT_KEYS) {
    const value = params[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    return trimmed.length > 80 ? `${trimmed.slice(0, 79)}…` : trimmed;
  }
  return "";
}

function extractLiveErrorDetail(obj: Record<string, unknown> | null | undefined): string {
  if (!obj) return "error";
  const rawError = obj.error;
  if (typeof rawError === "string" && rawError.trim()) return rawError.trim();
  const errorObj = asRecord(rawError);
  if (typeof errorObj?.message === "string" && errorObj.message.trim()) {
    return errorObj.message.trim();
  }
  if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim();
  if (typeof obj.status === "string" && obj.status.trim()) return obj.status.trim();
  return "error";
}

function isLiveErrorEnvelope(obj: Record<string, unknown>): boolean {
  if (obj.is_error === true || hasErrorValue(obj.error)) return true;
  return (
    typeof obj.status === "string" &&
    obj.status.trim().length > 0 &&
    !/^success$/i.test(obj.status.trim())
  );
}

/**
 * Turns raw NDJSON / stderr runner chunks into concise, human-readable progress lines
 * for live display in the native Antigravity MCP App and Web UI.
 */
export function formatLiveChunk(
  runner: RunnerKind,
  chunk: string,
  stream: "stdout" | "stderr",
): string {
  if (!chunk) return "";
  if (stream === "stderr") {
    const cleaned = chunk
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
      .replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, "")
      .trim();
    return cleaned ? `[stderr] ${cleaned}\n` : "";
  }

  const lines = chunk.split(/\r?\n/);
  const out: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!line.startsWith("{")) {
      out.push(line);
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    const ev = asRecord(parsed);
    if (!ev) continue;

    if (runner === "opencode") {
      const part = asRecord(ev.part);
      if (ev.type === "text" && typeof part?.text === "string" && part.text.trim()) {
        out.push(part.text);
      } else if (ev.type === "tool_use" && part) {
        const toolName = typeof part.tool === "string" ? part.tool : "tool";
        const state = asRecord(part.state);
        const title = typeof state?.title === "string" ? state.title : "";
        const status = typeof state?.status === "string" ? state.status : "";
        out.push(`> ${toolName}${title ? ` ${title}` : ""}${status ? ` [${status}]` : ""}`);
      } else if (ev.type === "step_finish" && part) {
        const reason = typeof part.reason === "string" ? part.reason : "step";
        out.push(`-- step finished (${reason})`);
      } else if (ev.type === "error") {
        const errObj = asRecord(ev.error);
        const errData = asRecord(errObj?.data);
        const msg =
          (typeof errData?.message === "string" && errData.message) ||
          (typeof errObj?.message === "string" && errObj.message) ||
          (typeof ev.message === "string" && ev.message) ||
          "error";
        out.push(`[error] ${msg}`);
      }
      continue;
    }

    if (runner === "codex") {
      const item = asRecord(ev.item);
      if (ev.type === "item.completed" && item) {
        if (item.type === "agent_message" && typeof item.text === "string") {
          out.push(item.text);
        } else if (item.type === "command_execution" && typeof item.command === "string") {
          out.push(`$ ${item.command}`);
        } else if (item.type === "reasoning" && typeof item.text === "string") {
          out.push(`… ${item.text.slice(0, 180)}`);
        }
      } else if (ev.type === "item.started" && item?.type === "command_execution" && typeof item.command === "string") {
        out.push(`$ ${item.command}`);
      } else if (ev.type === "turn.completed") {
        out.push("-- turn completed");
      }
      continue;
    }

    if (runner === "antigravity") {
      const event = typeof ev.event === "string" ? ev.event : "";
      if (event === "init") continue;
      if (event === "step_update") {
        const stepUpdate = asRecord(ev.step_update);
        if (!stepUpdate) continue;
        if (stepUpdate.is_error === true || hasErrorValue(stepUpdate.error)) {
          out.push(`[error] ${extractLiveErrorDetail(stepUpdate)}`);
          continue;
        }
        const stepType = typeof stepUpdate.step_type === "string" ? stepUpdate.step_type : "";
        const state = typeof stepUpdate.state === "string" ? stepUpdate.state.trim() : "";
        if (stepType === "tool" && typeof stepUpdate.tool_name === "string" && stepUpdate.tool_name.trim()) {
          const hint = extractAgyToolHint(stepUpdate);
          out.push(
            `> ${stepUpdate.tool_name.trim()}${hint ? ` ${hint}` : ""}${state ? ` [${state.toLowerCase()}]` : ""}`,
          );
        } else if (stepType === "agent_response" && state.toUpperCase() === "DONE") {
          const durationSeconds = stepUpdate.duration_seconds;
          if (typeof durationSeconds === "number" && Number.isFinite(durationSeconds)) {
            out.push(`-- step finished (${durationSeconds}s)`);
          } else {
            out.push("-- step finished (agent_response)");
          }
        }
        continue;
      }
      if (event === "result") {
        const resultObj = asRecord(ev.result);
        if (resultObj) {
          if (isLiveErrorEnvelope(resultObj)) {
            out.push(`[error] ${extractLiveErrorDetail(resultObj)}`);
          } else if (typeof resultObj.response === "string" && resultObj.response.trim()) {
            out.push(resultObj.response.trim());
          } else if (typeof resultObj.text === "string" && resultObj.text.trim()) {
            out.push(resultObj.text.trim());
          }
          continue;
        }
      }
      if (event === "error") {
        out.push(`[error] ${extractLiveErrorDetail(ev)}`);
        continue;
      }
      // Unknown/unwrapped event shapes fall through to the generic single-JSON handling below.
    }

    // Antigravity / Claude / generic JSON
    if (typeof ev.result === "string" && ev.result.trim()) {
      out.push(ev.result);
    } else if (typeof ev.text === "string" && ev.text.trim()) {
      out.push(ev.text);
    } else if (typeof ev.message === "string" && ev.message.trim()) {
      out.push(ev.message);
    }
  }

  return out.length > 0 ? `${out.join("\n")}\n` : "";
}

function appendTail(prev: string, addition: string): string {
  const combined = prev + addition;
  return combined.length > MAX_TAIL_CHARS
    ? combined.slice(combined.length - MAX_TAIL_CHARS)
    : combined;
}

export function generateRunId(): string {
  return `run_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}

export function createLiveRun(
  input: {
    id?: string;
    op: "research" | "delegate";
    role: string;
    runner: RunnerKind;
    model?: string;
    variant?: string;
    task: string;
    cwd: string;
    chatId?: string;
    harness?: "antigravity" | "claude" | "codex" | "opencode";
    judge?: JudgeSummary;
    worktreeBranch?: string;
  },
  opts?: LiveRunsStoreOptions,
): LiveRunRecord {
  const chatId = normalizeChatId(input.chatId) ?? normalizeChatId(opts?.chatId);
  const chatsDir = resolveChatsDir(opts);
  const legacyPath = opts?.runsPath ?? activeRunsPath();
  const path = chatId ? chatRunsFilePath(chatId, chatsDir) : legacyPath;
  const logsDir = opts?.logsDir ?? runLogsDir();
  const id = input.id ?? generateRunId();
  const nowIso = new Date().toISOString();
  const logPath = join(logsDir, `${id}.log`);

  try {
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      logPath,
      `[${nowIso}] start op=${input.op} role=${input.role} runner=${input.runner} model=${input.model ?? "default"}${input.variant ? `#${input.variant}` : ""}${chatId ? ` chatId=${chatId}` : ""}\n`,
      "utf8",
    );
  } catch {
    // Non-fatal log initialization error.
  }

  const record: LiveRunRecord = {
    id,
    status: "running",
    op: input.op,
    role: input.role,
    runner: input.runner,
    ...(input.model ? { model: input.model } : {}),
    ...(input.variant ? { variant: input.variant } : {}),
    task: input.task,
    cwd: input.cwd,
    ...(chatId ? { chatId } : {}),
    ...(input.harness ? { harness: input.harness } : {}),
    startedAt: nowIso,
    updatedAt: nowIso,
    attempt: 1,
    fallbackUsed: false,
    ...(input.judge ? { judge: input.judge } : {}),
    ...(input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
    logPath,
    logTail: "",
  };

  withFileLock(path, () => {
    const runs = readRunsRaw(path).filter((r) => r.id !== id);
    runs.unshift(record);
    writeRunsRaw(path, runs);
  });

  const activeIds = collectActiveRunIds(chatsDir, legacyPath);
  activeIds.add(id);
  pruneOldLogs(logsDir, activeIds);

  if (chatId) {
    pruneOldChatFiles(chatsDir);
  }
  return record;
}

export function updateLiveRun(
  id: string,
  patch: Partial<Omit<LiveRunRecord, "id">>,
  opts?: LiveRunsStoreOptions,
): LiveRunRecord | null {
  const filePath = findOwningRunFilePath(id, opts);
  if (!filePath) return null;
  return withFileLock(filePath, () => {
    const runs = readRunsRaw(filePath);
    const idx = runs.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const updated: LiveRunRecord = {
      ...runs[idx]!,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    runs[idx] = updated;
    writeRunsRaw(filePath, runs);
    return updated;
  });
}

const stdoutLineBuffers = new Map<string, { runner: RunnerKind; text: string }>();
const liveMetricsTrackers = new Map<string, LiveRunMetricsTracker>();

export function getLiveRunMetrics(id: string): RunUsage | undefined {
  return liveMetricsTrackers.get(id)?.getUsage();
}

function ingestLiveMetricsText(
  id: string,
  runner: RunnerKind,
  text: string,
): RunUsage | null {
  if (!JSON_STREAMING_RUNNERS.has(runner) || !text) return null;
  let tracker = liveMetricsTrackers.get(id);
  if (!tracker) {
    tracker = new LiveRunMetricsTracker(runner);
    liveMetricsTrackers.set(id, tracker);
  }
  let latest: RunUsage | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const updated = tracker.ingestLine(line);
    if (updated) latest = updated;
  }
  return latest;
}

function commitFormattedLiveRunChunk(
  id: string,
  formatted: string,
  opts?: LiveRunsStoreOptions,
  usage?: RunUsage | null,
): void {
  if (!formatted && !usage) return;

  if (formatted) {
    const logsDir = opts?.logsDir ?? runLogsDir();
    const logPath = join(logsDir, `${id}.log`);
    try {
      mkdirSync(logsDir, { recursive: true });
      appendFileSync(logPath, formatted, "utf8");
    } catch {
      // Ignore log append error.
    }
  }

  const filePath = findOwningRunFilePath(id, opts);
  if (!filePath) return;
  withFileLock(filePath, () => {
    const runs = readRunsRaw(filePath);
    const idx = runs.findIndex((r) => r.id === id);
    if (idx === -1) return;
    const current = runs[idx]!;
    runs[idx] = {
      ...current,
      ...(formatted ? { logTail: appendTail(current.logTail ?? "", formatted) } : {}),
      ...(usage ? { usage } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeRunsRaw(filePath, runs);
  });
}

function capPendingStdoutLine(text: string): string {
  return text.length > MAX_PENDING_STDOUT_LINE_CHARS
    ? text.slice(text.length - MAX_PENDING_STDOUT_LINE_CHARS)
    : text;
}

function takeBufferedStdoutLines(
  id: string,
): { runner: RunnerKind; text: string } | null {
  const buffered = stdoutLineBuffers.get(id);
  stdoutLineBuffers.delete(id);
  if (!buffered || !buffered.text) return null;
  return buffered;
}

export function resetLiveRunStdoutBuffer(
  id: string,
  opts?: {
    flush?: boolean;
    runner?: RunnerKind;
    store?: LiveRunsStoreOptions;
    clearUsage?: boolean;
  },
): void {
  const buffered = takeBufferedStdoutLines(id);
  if (opts?.flush && buffered && buffered.text) {
    const runner = opts.runner ?? buffered.runner;
    const liveUsage = ingestLiveMetricsText(id, runner, buffered.text);
    const formatted = formatLiveChunk(runner, buffered.text, "stdout");
    if (formatted || liveUsage) {
      commitFormattedLiveRunChunk(id, formatted, opts.store, liveUsage);
    }
  }
  liveMetricsTrackers.delete(id);
  if (opts?.clearUsage) {
    updateLiveRun(id, { usage: undefined }, opts.store);
  }
}

export function clearLiveRunAttemptMetrics(
  id: string,
  opts?: { flush?: boolean; runner?: RunnerKind; store?: LiveRunsStoreOptions },
): void {
  resetLiveRunStdoutBuffer(id, { ...opts, clearUsage: true });
}

export function flushLiveRunStdoutBuffer(
  id: string,
  opts?: { runner?: RunnerKind; store?: LiveRunsStoreOptions },
): void {
  const buffered = takeBufferedStdoutLines(id);
  if (!buffered || !buffered.text) return;
  const runner = opts?.runner ?? buffered.runner;
  const liveUsage = ingestLiveMetricsText(id, runner, buffered.text);
  const formatted = formatLiveChunk(runner, buffered.text, "stdout");
  if (formatted || liveUsage) {
    commitFormattedLiveRunChunk(id, formatted, opts?.store, liveUsage);
  }
}

function flushBufferedStdoutLine(id: string, opts?: LiveRunsStoreOptions): void {
  flushLiveRunStdoutBuffer(id, { store: opts });
}

export function appendLiveRunChunk(
  id: string,
  runner: RunnerKind,
  rawChunk: string,
  stream: "stdout" | "stderr",
  opts?: LiveRunsStoreOptions,
): void {
  let chunkToFormat = rawChunk;
  let trackLiveMetrics = false;
  if (stream === "stdout" && JSON_STREAMING_RUNNERS.has(runner)) {
    trackLiveMetrics = true;
    const buffered = stdoutLineBuffers.get(id);
    const combined = (buffered?.text ?? "") + rawChunk;
    const lastNewline = combined.lastIndexOf("\n");
    if (lastNewline === -1) {
      if (combined) {
        stdoutLineBuffers.set(id, { runner, text: capPendingStdoutLine(combined) });
      } else {
        stdoutLineBuffers.delete(id);
      }
      return;
    }
    chunkToFormat = combined.slice(0, lastNewline + 1);
    const remainder = combined.slice(lastNewline + 1);
    if (remainder) {
      stdoutLineBuffers.set(id, { runner, text: capPendingStdoutLine(remainder) });
    } else {
      stdoutLineBuffers.delete(id);
    }
  }

  const liveUsage = trackLiveMetrics ? ingestLiveMetricsText(id, runner, chunkToFormat) : null;
  const formatted = formatLiveChunk(runner, chunkToFormat, stream);
  if (formatted || liveUsage) {
    commitFormattedLiveRunChunk(id, formatted, opts, liveUsage);
  }
}

export function finishLiveRun(
  id: string,
  outcome: {
    ok: boolean;
    runner: RunnerKind;
    model?: string;
    variant?: string;
    durationMs: number;
    fallbackUsed: boolean;
    fallbackTrace?: import("./types.ts").FallbackAttemptRecord[];
    output: string;
    usage?: RunUsage;
    error?: string;
    errorKind?: ErrorKind;
    worktreeBranch?: string;
    changedFiles?: string[];
  },
  opts?: LiveRunsStoreOptions,
): LiveRunRecord | null {
  flushBufferedStdoutLine(id, opts);
  liveMetricsTrackers.delete(id);
  const logsDir = opts?.logsDir ?? runLogsDir();
  const nowIso = new Date().toISOString();
  const logPath = join(logsDir, `${id}.log`);

  try {
    mkdirSync(logsDir, { recursive: true });
    appendFileSync(
      logPath,
      `\n[${nowIso}] finished ok=${outcome.ok} durationMs=${outcome.durationMs}${outcome.error ? ` error=${outcome.error}` : ""}\n`,
      "utf8",
    );
  } catch {
    // Ignore log error.
  }

  const preview =
    outcome.output.length > MAX_RESULT_PREVIEW_CHARS
      ? `${outcome.output.slice(0, MAX_RESULT_PREVIEW_CHARS)}\n… [truncated]`
      : outcome.output;

  const updated = updateLiveRun(
    id,
    {
      status: outcome.ok ? "ok" : "failed",
      runner: outcome.runner,
      ...(outcome.model ? { model: outcome.model } : {}),
      ...(outcome.variant ? { variant: outcome.variant } : {}),
      finishedAt: nowIso,
      durationMs: outcome.durationMs,
      fallbackUsed: outcome.fallbackUsed,
      ...(outcome.fallbackTrace && outcome.fallbackTrace.length > 0
        ? { fallbackTrace: outcome.fallbackTrace }
        : {}),
      usage: outcome.usage,
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.errorKind ? { errorKind: outcome.errorKind } : {}),
      ...(outcome.worktreeBranch ? { worktreeBranch: outcome.worktreeBranch } : {}),
      ...(outcome.changedFiles ? { changedFiles: outcome.changedFiles } : {}),
      resultPreview: preview,
    },
    opts,
  );
  if (updated?.chatId || normalizeChatId(opts?.chatId)) {
    pruneOldChatFiles(resolveChatsDir(opts));
  }
  return updated;
}

function isRunStale(run: LiveRunRecord, now: number): boolean {
  if (run.status !== "running") return false;
  const updatedMs = Date.parse(run.updatedAt || run.startedAt);
  return Number.isFinite(updatedMs) && now - updatedMs > STALE_RUNNING_MS;
}

function loadAndNormalizeRunsFile(path: string, now: number, readOnly = false): LiveRunRecord[] {
  const initial = readRunsRaw(path);
  if (!initial.some((run) => isRunStale(run, now))) {
    return initial;
  }
  function normalize(fresh: LiveRunRecord[]) {
    let mutated = false;
    const normalized = fresh.map((run) => {
      if (isRunStale(run, now)) {
        mutated = true;
        stdoutLineBuffers.delete(run.id);
        liveMetricsTrackers.delete(run.id);
        return {
          ...run,
          status: "failed" as const,
          finishedAt: new Date(now).toISOString(),
          error: run.error ?? "Subagent process exited unexpectedly (stale running state).",
          errorKind: "execution_error" as const,
        };
      }
      return run;
    });
    if (mutated && !readOnly) {
      writeRunsRaw(path, normalized);
    }
    return normalized;
  }
  if (readOnly) return normalize(initial);
  return withFileLock(path, () => normalize(readRunsRaw(path)));
}

function sortRunsNewestFirst(runs: LiveRunRecord[]): LiveRunRecord[] {
  return runs.sort((a, b) => {
    const aMs = Date.parse(a.startedAt) || 0;
    const bMs = Date.parse(b.startedAt) || 0;
    return bMs - aMs;
  });
}

export function listLiveRuns(
  opts?: LiveRunsStoreOptions & { now?: number; scope?: "chat" | "global"; readOnly?: boolean },
): LiveRunRecord[] {
  const now = opts?.now ?? Date.now();
  const load = (path: string) => loadAndNormalizeRunsFile(path, now, opts?.readOnly);
  const scope = opts?.scope;
  const chatId = normalizeChatId(opts?.chatId);
  const chatsDir = resolveChatsDir(opts);

  if (scope === "chat") {
    if (!chatId) return [];
    const path = chatRunsFilePath(chatId, chatsDir);
    const runs = load(path).filter((r) => r.chatId === chatId);
    return sortRunsNewestFirst(runs);
  }

  if (scope !== "global" && chatId) {
    const path = chatRunsFilePath(chatId, chatsDir);
    const runs = load(path).filter((r) => r.chatId === chatId);
    return sortRunsNewestFirst(runs);
  }

  const legacyPath = opts?.runsPath ?? activeRunsPath();
  const seen = new Set<string>();
  const merged: LiveRunRecord[] = [];
  for (const filePath of [...listChatFiles(chatsDir), legacyPath]) {
    for (const run of load(filePath)) {
      if (seen.has(run.id)) continue;
      seen.add(run.id);
      merged.push(run);
    }
  }
  return sortRunsNewestFirst(merged);
}

export function findLiveRun(
  id: string,
  opts?: LiveRunsStoreOptions & { scope?: "chat" | "global" },
): LiveRunRecord | null {
  return listLiveRuns(opts).find((r) => r.id === id) ?? null;
}

export function readRunLog(id: string, opts?: LiveRunsStoreOptions): string | null {
  const logsDir = opts?.logsDir ?? runLogsDir();
  if (!id || /[^a-zA-Z0-9_-]/.test(id)) return null;
  const full = join(logsDir, `${id}.log`);
  if (!existsSync(full)) return null;
  try {
    return readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

export function readScopedRunLog(
  id: string,
  opts: LiveRunsStoreOptions & { scope: "chat" | "global" },
): { allowed: true; log: string | null } | { allowed: false; error: string } {
  if (opts.scope === "chat") {
    const chatId = normalizeChatId(opts.chatId);
    if (!chatId) {
      return { allowed: false, error: "Chat scope requires a chatId." };
    }
    const run = findLiveRun(id, { ...opts, scope: "chat", chatId });
    if (!run || run.chatId !== chatId) {
      return { allowed: false, error: "Run not found in this chat." };
    }
    return { allowed: true, log: readRunLog(id, opts) };
  }
  return { allowed: true, log: readRunLog(id, opts) };
}

export function shortChatId(chatId: string): string {
  return chatId.length > 12 ? chatId.slice(0, 8) : chatId;
}

export function formatChatLabel(
  chatId: string | null,
  cwd?: string,
  title?: string,
): string {
  if (!chatId) return "Unassigned / CLI";
  const dirName = cwd ? basename(cwd) : "";
  const cleanTitle = title?.trim();
  if (cleanTitle) {
    if (dirName && cleanTitle.toLowerCase() !== dirName.toLowerCase()) {
      return `${cleanTitle} · ${dirName}`;
    }
    return cleanTitle;
  }
  const shortId = shortChatId(chatId);
  return dirName ? `${dirName} · ${shortId}` : shortId;
}

export function summarizeChats(
  runs: LiveRunRecord[],
  titles?: ChatTitlesMap,
): ChatSummary[] {
  const groups = new Map<string | null, LiveRunRecord[]>();
  for (const run of runs) {
    const key = normalizeChatId(run.chatId) ?? null;
    const bucket = groups.get(key);
    if (bucket) {
      bucket.push(run);
    } else {
      groups.set(key, [run]);
    }
  }

  const summaries: ChatSummary[] = [];
  for (const [chatId, groupRuns] of groups) {
    let runningCount = 0;
    let lastActivityAt = groupRuns[0]!.updatedAt || groupRuns[0]!.startedAt;
    let lastActivityMs = Date.parse(lastActivityAt) || 0;
    let latestStartedRun = groupRuns[0]!;
    let latestStartedMs = Date.parse(latestStartedRun.startedAt) || 0;

    for (const run of groupRuns) {
      if (run.status === "running") runningCount++;
      const actIso = run.updatedAt || run.startedAt;
      const actMs = Date.parse(actIso) || 0;
      if (actMs > lastActivityMs) {
        lastActivityMs = actMs;
        lastActivityAt = actIso;
      }
      const startMs = Date.parse(run.startedAt) || 0;
      if (startMs > latestStartedMs) {
        latestStartedMs = startMs;
        latestStartedRun = run;
      }
    }

    const titleEntry = chatId ? titles?.[chatId] : undefined;
    summaries.push({
      chatId,
      label: formatChatLabel(chatId, latestStartedRun.cwd, titleEntry?.title),
      ...(titleEntry ? { title: titleEntry.title, titleSource: titleEntry.source } : {}),
      ...(latestStartedRun.cwd ? { cwd: latestStartedRun.cwd } : {}),
      runningCount,
      totalCount: groupRuns.length,
      lastActivityAt,
      ...(latestStartedRun.task ? { latestTask: latestStartedRun.task } : {}),
    });
  }

  // Disambiguate distinct chats that ended up with identical labels.
  const labelCounts = new Map<string, number>();
  for (const summary of summaries) {
    if (!summary.chatId) continue;
    const key = summary.label.toLowerCase();
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1);
  }
  for (const summary of summaries) {
    if (!summary.chatId) continue;
    if ((labelCounts.get(summary.label.toLowerCase()) ?? 0) > 1) {
      summary.label = `${summary.label} · ${shortChatId(summary.chatId)}`;
    }
  }

  return summaries.sort((a, b) => {
    const aRunning = a.runningCount > 0 ? 1 : 0;
    const bRunning = b.runningCount > 0 ? 1 : 0;
    if (aRunning !== bRunning) return bRunning - aRunning;
    return (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0);
  });
}
