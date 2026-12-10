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
import { activeRunsPath, chatRunsDir, runLogsDir } from "./paths.ts";
import type {
  ChatSummary,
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
const STALE_RUNNING_MS = 30 * 60_000;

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
      rmSync(old.full, { force: true });
    }
  } catch {
    // Ignore chat prune errors.
  }
}

function pruneOldLogs(logsDir: string): void {
  try {
    if (!existsSync(logsDir)) return;
    const files = readdirSync(logsDir)
      .filter((name) => name.endsWith(".log"))
      .map((name) => {
        const full = join(logsDir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of files.slice(MAX_STORED_LOGS)) {
      rmSync(old.full, { force: true });
    }
  } catch {
    // Ignore log prune errors.
  }
}

function findOwningRunFile(
  id: string,
  opts?: LiveRunsStoreOptions,
): { filePath: string; runs: LiveRunRecord[]; idx: number } | null {
  const explicitChatId = normalizeChatId(opts?.chatId);
  const chatsDir = resolveChatsDir(opts);
  if (explicitChatId) {
    const filePath = chatRunsFilePath(explicitChatId, chatsDir);
    const runs = readRunsRaw(filePath);
    const idx = runs.findIndex((r) => r.id === id);
    return idx === -1 ? null : { filePath, runs, idx };
  }

  const legacyPath = opts?.runsPath ?? activeRunsPath();
  const legacyRuns = readRunsRaw(legacyPath);
  const legacyIdx = legacyRuns.findIndex((r) => r.id === id);
  if (legacyIdx !== -1) {
    return { filePath: legacyPath, runs: legacyRuns, idx: legacyIdx };
  }

  for (const filePath of listChatFiles(chatsDir)) {
    const runs = readRunsRaw(filePath);
    const idx = runs.findIndex((r) => r.id === id);
    if (idx !== -1) {
      return { filePath, runs, idx };
    }
  }
  return null;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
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
  const path = chatId ? chatRunsFilePath(chatId, chatsDir) : (opts?.runsPath ?? activeRunsPath());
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
    pruneOldLogs(logsDir);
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

  const runs = readRunsRaw(path).filter((r) => r.id !== id);
  runs.unshift(record);
  writeRunsRaw(path, runs);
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
  const owning = findOwningRunFile(id, opts);
  if (!owning) return null;
  const updated: LiveRunRecord = {
    ...owning.runs[owning.idx]!,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  owning.runs[owning.idx] = updated;
  writeRunsRaw(owning.filePath, owning.runs);
  return updated;
}

export function appendLiveRunChunk(
  id: string,
  runner: RunnerKind,
  rawChunk: string,
  stream: "stdout" | "stderr",
  opts?: LiveRunsStoreOptions,
): void {
  const formatted = formatLiveChunk(runner, rawChunk, stream);
  if (!formatted) return;

  const logsDir = opts?.logsDir ?? runLogsDir();
  const logPath = join(logsDir, `${id}.log`);
  try {
    mkdirSync(logsDir, { recursive: true });
    appendFileSync(logPath, formatted, "utf8");
  } catch {
    // Ignore log append error.
  }

  const owning = findOwningRunFile(id, opts);
  if (!owning) return;
  const current = owning.runs[owning.idx]!;
  owning.runs[owning.idx] = {
    ...current,
    logTail: appendTail(current.logTail ?? "", formatted),
    updatedAt: new Date().toISOString(),
  };
  writeRunsRaw(owning.filePath, owning.runs);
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
    output: string;
    usage?: RunUsage;
    error?: string;
    errorKind?: ErrorKind;
    worktreeBranch?: string;
    changedFiles?: string[];
  },
  opts?: LiveRunsStoreOptions,
): LiveRunRecord | null {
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
      ...(outcome.usage ? { usage: outcome.usage } : {}),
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

function loadAndNormalizeRunsFile(path: string, now: number): LiveRunRecord[] {
  const runs = readRunsRaw(path);
  let mutated = false;
  const normalized = runs.map((run) => {
    if (run.status === "running") {
      const updatedMs = Date.parse(run.updatedAt || run.startedAt);
      if (Number.isFinite(updatedMs) && now - updatedMs > STALE_RUNNING_MS) {
        mutated = true;
        return {
          ...run,
          status: "failed" as const,
          finishedAt: new Date(now).toISOString(),
          error: run.error ?? "Subagent process exited unexpectedly (stale running state).",
          errorKind: "execution_error" as const,
        };
      }
    }
    return run;
  });
  if (mutated) {
    writeRunsRaw(path, normalized);
  }
  return normalized;
}

function sortRunsNewestFirst(runs: LiveRunRecord[]): LiveRunRecord[] {
  return runs.sort((a, b) => {
    const aMs = Date.parse(a.startedAt) || 0;
    const bMs = Date.parse(b.startedAt) || 0;
    return bMs - aMs;
  });
}

export function listLiveRuns(
  opts?: LiveRunsStoreOptions & { now?: number; scope?: "chat" | "global" },
): LiveRunRecord[] {
  const now = opts?.now ?? Date.now();
  const scope = opts?.scope;
  const chatId = normalizeChatId(opts?.chatId);
  const chatsDir = resolveChatsDir(opts);

  if (scope === "chat") {
    if (!chatId) return [];
    const path = chatRunsFilePath(chatId, chatsDir);
    const runs = loadAndNormalizeRunsFile(path, now).filter((r) => r.chatId === chatId);
    return sortRunsNewestFirst(runs);
  }

  if (scope !== "global" && chatId) {
    const path = chatRunsFilePath(chatId, chatsDir);
    const runs = loadAndNormalizeRunsFile(path, now).filter((r) => r.chatId === chatId);
    return sortRunsNewestFirst(runs);
  }

  const legacyPath = opts?.runsPath ?? activeRunsPath();
  const seen = new Set<string>();
  const merged: LiveRunRecord[] = [];
  for (const filePath of [...listChatFiles(chatsDir), legacyPath]) {
    for (const run of loadAndNormalizeRunsFile(filePath, now)) {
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

function formatChatLabel(chatId: string | null, cwd?: string): string {
  if (!chatId) return "Unassigned / CLI";
  const shortId = chatId.length > 12 ? chatId.slice(0, 8) : chatId;
  const dirName = cwd ? basename(cwd) : "";
  return dirName ? `${dirName} · ${shortId}` : shortId;
}

export function summarizeChats(runs: LiveRunRecord[]): ChatSummary[] {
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

    summaries.push({
      chatId,
      label: formatChatLabel(chatId, latestStartedRun.cwd),
      ...(latestStartedRun.cwd ? { cwd: latestStartedRun.cwd } : {}),
      runningCount,
      totalCount: groupRuns.length,
      lastActivityAt,
      ...(latestStartedRun.task ? { latestTask: latestStartedRun.task } : {}),
    });
  }

  return summaries.sort((a, b) => {
    const aRunning = a.runningCount > 0 ? 1 : 0;
    const bRunning = b.runningCount > 0 ? 1 : 0;
    if (aRunning !== bRunning) return bRunning - aRunning;
    return (Date.parse(b.lastActivityAt) || 0) - (Date.parse(a.lastActivityAt) || 0);
  });
}
