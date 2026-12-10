import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { activeRunsPath, runLogsDir } from "./paths.ts";
import type {
  ErrorKind,
  JudgeSummary,
  LiveRunRecord,
  RunnerKind,
  RunUsage,
} from "./types.ts";

const MAX_STORED_RUNS = 30;
const MAX_TAIL_CHARS = 3_500;
const MAX_RESULT_PREVIEW_CHARS = 8_000;
const STALE_RUNNING_MS = 30 * 60_000;

export interface LiveRunsStoreOptions {
  runsPath?: string;
  logsDir?: string;
}

function readRunsRaw(path: string): LiveRunRecord[] {
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as LiveRunRecord[]) : [];
  } catch {
    return [];
  }
}

function writeRunsRaw(path: string, runs: LiveRunRecord[]): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(runs.slice(0, MAX_STORED_RUNS), null, 2)}\n`, "utf8");
  } catch {
    // Non-fatal state persistence failure.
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
    for (const old of files.slice(MAX_STORED_RUNS)) {
      rmSync(old.full, { force: true });
    }
  } catch {
    // Ignore log prune errors.
  }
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
    judge?: JudgeSummary;
    worktreeBranch?: string;
  },
  opts?: LiveRunsStoreOptions,
): LiveRunRecord {
  const path = opts?.runsPath ?? activeRunsPath();
  const logsDir = opts?.logsDir ?? runLogsDir();
  const id = input.id ?? generateRunId();
  const nowIso = new Date().toISOString();
  const logPath = join(logsDir, `${id}.log`);

  try {
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      logPath,
      `[${nowIso}] start op=${input.op} role=${input.role} runner=${input.runner} model=${input.model ?? "default"}${input.variant ? `#${input.variant}` : ""}\n`,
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
  return record;
}

export function updateLiveRun(
  id: string,
  patch: Partial<Omit<LiveRunRecord, "id">>,
  opts?: LiveRunsStoreOptions,
): LiveRunRecord | null {
  const path = opts?.runsPath ?? activeRunsPath();
  const runs = readRunsRaw(path);
  const idx = runs.findIndex((r) => r.id === id);
  if (idx === -1) return null;
  const updated: LiveRunRecord = {
    ...runs[idx]!,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  runs[idx] = updated;
  writeRunsRaw(path, runs);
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

  const path = opts?.runsPath ?? activeRunsPath();
  const logsDir = opts?.logsDir ?? runLogsDir();
  const logPath = join(logsDir, `${id}.log`);
  try {
    mkdirSync(logsDir, { recursive: true });
    appendFileSync(logPath, formatted, "utf8");
  } catch {
    // Ignore log append error.
  }

  const runs = readRunsRaw(path);
  const idx = runs.findIndex((r) => r.id === id);
  if (idx === -1) return;
  const current = runs[idx]!;
  runs[idx] = {
    ...current,
    logTail: appendTail(current.logTail ?? "", formatted),
    updatedAt: new Date().toISOString(),
  };
  writeRunsRaw(path, runs);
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
  const path = opts?.runsPath ?? activeRunsPath();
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

  return updateLiveRun(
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
}

export function listLiveRuns(opts?: LiveRunsStoreOptions & { now?: number }): LiveRunRecord[] {
  const path = opts?.runsPath ?? activeRunsPath();
  const now = opts?.now ?? Date.now();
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

export function readRunLog(id: string, opts?: LiveRunsStoreOptions): string | null {
  const logsDir = opts?.logsDir ?? runLogsDir();
  const safeId = id.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) return null;
  const full = join(logsDir, `${safeId}.log`);
  if (!existsSync(full)) return null;
  try {
    return readFileSync(full, "utf8");
  } catch {
    return null;
  }
}
