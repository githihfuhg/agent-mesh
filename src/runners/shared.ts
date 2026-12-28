import { delimiter, dirname, isAbsolute } from "node:path";
import {
  authFixCommandFor,
  isAuthError,
  isNotInstalledError,
  isRateLimitError,
} from "../quota.ts";
import type { ErrorKind, RunnerKind } from "../types.ts";

export interface EarlyAbortMatch {
  errorKind: ErrorKind;
  rateLimited: boolean;
  reason: string;
  authFixCommand?: string;
}

export interface SubprocessOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  stallKind?: "startup" | "inactivity";
  earlyAbort?: EarlyAbortMatch;
}

const STREAM_TAIL_LIMIT = 4096;
const STREAM_LINE_LIMIT = 64 * 1024;

const CODEX_RECONNECT_RE = /\breconnecting\b/i;

/**
 * Returns true only when a parsed error field actually carries error information.
 * Null, undefined, false, blank strings, zero, and empty objects/arrays are not errors.
 */
export function hasErrorValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value === "bigint") return value !== 0n;
  if (Array.isArray(value)) return value.some((item) => hasErrorValue(item));
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((item) => hasErrorValue(item));
  }
  return true;
}

const EARLY_ABORT_ERROR_KEYS = [
  "error",
  "message",
  "status",
  "code",
  "error_code",
  "errorCode",
  "reason",
  "detail",
  "data",
] as const;

const EARLY_ABORT_RESULT_ERROR_KEYS = [
  "error",
  "status",
  "message",
  "code",
  "error_code",
  "errorCode",
  "reason",
  "detail",
] as const;

const EARLY_ABORT_FAILURE_STATUSES = new Set([
  "ERROR",
  "FAILED",
  "FAILURE",
  "CANCELLED",
  "CANCELED",
  "INTERRUPTED",
  "RESOURCE_EXHAUSTED",
  "UNAUTHENTICATED",
  "PERMISSION_DENIED",
]);

function isEarlyAbortFailureStatus(status: unknown): boolean {
  return (
    typeof status === "string" && EARLY_ABORT_FAILURE_STATUSES.has(status.trim().toUpperCase())
  );
}

/**
 * Builds a JSON blob containing ONLY error-specific fields from a structured envelope.
 * Assistant prose in response/text/text_delta is deliberately excluded.
 */
function buildStructuredErrorBlob(obj: Record<string, unknown>): string {
  const payload: Record<string, unknown> = {};
  for (const key of EARLY_ABORT_ERROR_KEYS) {
    if (obj[key] !== undefined) payload[key] = obj[key];
  }
  const resultRaw = obj.result;
  if (resultRaw && typeof resultRaw === "object" && !Array.isArray(resultRaw)) {
    const resultObj = resultRaw as Record<string, unknown>;
    const resultPayload: Record<string, unknown> = {};
    for (const key of EARLY_ABORT_RESULT_ERROR_KEYS) {
      if (resultObj[key] !== undefined) resultPayload[key] = resultObj[key];
    }
    if (Object.keys(resultPayload).length > 0) payload.result = resultPayload;
  }
  const stepRaw = obj.step_update;
  if (stepRaw && typeof stepRaw === "object" && !Array.isArray(stepRaw)) {
    const stepObj = stepRaw as Record<string, unknown>;
    const stepPayload: Record<string, unknown> = {};
    for (const key of EARLY_ABORT_RESULT_ERROR_KEYS) {
      if (stepObj[key] !== undefined) stepPayload[key] = stepObj[key];
    }
    if (Object.keys(stepPayload).length > 0) payload.step_update = stepPayload;
  }
  return JSON.stringify(payload);
}

/**
 * Inspect streaming CLI output for deterministic rate-limit / quota / auth errors.
 * - stderr: checks AGY_ERROR envelopes and CLI rate-limit / auth error patterns.
 * - stdout: ONLY checks structured protocol error envelopes (never arbitrary assistant prose).
 */
export function detectCliEarlyAbort(
  runner: RunnerKind,
  stream: "stdout" | "stderr",
  chunk: string,
  recentText: string,
): EarlyAbortMatch | null {
  if (!chunk && !recentText) return null;

  if (stream === "stderr") {
    if (runner === "codex" && CODEX_RECONNECT_RE.test(chunk) && !/failed|exhausted/i.test(chunk)) {
      return null;
    }
    const agyIdx = recentText.lastIndexOf("AGY_ERROR:");
    if (agyIdx !== -1) {
      const snippet = recentText.slice(agyIdx);
      if (isRateLimitError(snippet)) {
        return {
          errorKind: "rate_limited",
          rateLimited: true,
          reason: snippet.trim().slice(0, 1500),
        };
      }
      if (isAuthError(snippet)) {
        return {
          errorKind: "auth_error",
          rateLimited: false,
          authFixCommand: authFixCommandFor(runner),
          reason: snippet.trim().slice(0, 1500),
        };
      }
    }
    if (isRateLimitError(recentText)) {
      return {
        errorKind: "rate_limited",
        rateLimited: true,
        reason: recentText.trim().slice(-1500),
      };
    }
    if (isAuthError(recentText)) {
      return {
        errorKind: "auth_error",
        rateLimited: false,
        authFixCommand: authFixCommandFor(runner),
        reason: recentText.trim().slice(-1500),
      };
    }
    return null;
  }

  // stdout: inspect recentText line-by-line so JSON envelopes split across chunks are still caught.
  // Strictly structured protocol error envelopes only (never assistant prose).
  const lines = recentText.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("AGY_ERROR:")) {
      const jsonPart = line.slice("AGY_ERROR:".length).trim();
      if (jsonPart.startsWith("{") && jsonPart.endsWith("}")) {
        let scanText = jsonPart;
        try {
          const parsed = JSON.parse(jsonPart) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            scanText = buildStructuredErrorBlob(parsed as Record<string, unknown>);
          }
        } catch {
          // Keep raw AGY_ERROR JSON text when it is not parseable.
        }
        if (isRateLimitError(scanText)) {
          return { errorKind: "rate_limited", rateLimited: true, reason: line.slice(0, 1500) };
        }
        if (isAuthError(scanText)) {
          return {
            errorKind: "auth_error",
            rateLimited: false,
            authFixCommand: authFixCommandFor(runner),
            reason: line.slice(0, 1500),
          };
        }
      }
      continue;
    }

    if (line.startsWith("{") && line.endsWith("}")) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const resultObj =
          obj.result && typeof obj.result === "object" && !Array.isArray(obj.result)
            ? (obj.result as Record<string, unknown>)
            : undefined;
        const stepUpdate =
          obj.step_update && typeof obj.step_update === "object" && !Array.isArray(obj.step_update)
            ? (obj.step_update as Record<string, unknown>)
            : undefined;
        const isStructuredErr =
          obj.type === "error" ||
          obj.type === "turn.failed" ||
          obj.event === "error" ||
          obj.is_error === true ||
          hasErrorValue(obj.error) ||
          isEarlyAbortFailureStatus(obj.status) ||
          resultObj?.is_error === true ||
          hasErrorValue(resultObj?.error) ||
          isEarlyAbortFailureStatus(resultObj?.status) ||
          stepUpdate?.is_error === true ||
          hasErrorValue(stepUpdate?.error) ||
          isEarlyAbortFailureStatus(stepUpdate?.status);
        if (!isStructuredErr) continue;

        // Scan ONLY error-specific fields (never assistant prose in response/text/text_delta).
        const errBlob = buildStructuredErrorBlob(obj);
        if (runner === "codex" && CODEX_RECONNECT_RE.test(errBlob)) {
          continue;
        }
        if (isRateLimitError(errBlob)) {
          return { errorKind: "rate_limited", rateLimited: true, reason: errBlob.slice(0, 1500) };
        }
        if (isAuthError(errBlob)) {
          return {
            errorKind: "auth_error",
            rateLimited: false,
            authFixCommand: authFixCommandFor(runner),
            reason: errBlob.slice(0, 1500),
          };
        }
      } catch {
        // Incomplete or non-JSON line; ignore.
      }
    }
  }

  return null;
}

async function readStreamWithCallback(
  stream: ReadableStream<Uint8Array> | null,
  onChunk?: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  if (!stream) return "";
  if (!onChunk && !signal) {
    return new Response(stream).text();
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const text = decoder.decode(value, { stream: true });
        if (text) {
          parts.push(text);
          try {
            onChunk?.(text);
          } catch {
            // Never let observer callbacks abort subprocess execution.
          }
        }
      }
    }
    const tail = decoder.decode();
    if (tail) {
      parts.push(tail);
      try {
        onChunk?.(tail);
      } catch {
        // Ignore callback error.
      }
    }
  } catch {
    // Stream cancelled on early abort / timeout.
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return parts.join("");
}

export interface RunSubprocessOptions {
  cwd: string;
  timeoutMs: number;
  startupTimeoutMs?: number;
  inactivityTimeoutMs?: number;
  maxTimeoutMs?: number;
  earlyAbortGraceMs?: number;
  env?: Record<string, string | undefined>;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
  detectEarlyAbort?: (
    stream: "stdout" | "stderr",
    chunk: string,
    recentText: string,
  ) => EarlyAbortMatch | null;
}

export async function runSubprocess(
  command: string[],
  opts: RunSubprocessOptions,
): Promise<SubprocessOutput> {
  const startedAt = Date.now();
  let exited = false;
  let timedOut = false;
  let stallKind: "startup" | "inactivity" | undefined;
  let earlyAbort: EarlyAbortMatch | undefined;
  let sawAnyOutput = false;
  let stdoutLineBuffer = "";
  let stderrTail = "";
  let abortScheduled = false;
  let earlyAbortTimer: ReturnType<typeof setTimeout> | undefined;
  let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let streamDrainTimer: ReturnType<typeof setTimeout> | undefined;
  const streamAbort = new AbortController();
  const baseTimeoutMs = opts.timeoutMs;
  const hardMaxTimeoutMs =
    opts.maxTimeoutMs ??
    (opts.inactivityTimeoutMs && opts.inactivityTimeoutMs > 0
      ? Math.max(baseTimeoutMs, baseTimeoutMs * 3)
      : baseTimeoutMs);
  let lastActivityAt = startedAt;
  let timeoutExtensionLogged = false;

  const env: Record<string, string | undefined> = { ...process.env, AGENT_MESH_SUBAGENT: "1", ...opts.env };
  // GUI hosts can resolve an absolute NVM CLI but its /usr/bin/env node
  // shebang still searches PATH. Preserve an explicitly selected Node first.
  const executable = command[0];
  if (executable && isAbsolute(executable)) {
    const bin = dirname(executable);
    if (!env.PATH?.split(delimiter).includes(bin) && Bun.which("node", { PATH: bin })) {
      env.PATH = env.PATH ? env.PATH + delimiter + bin : bin;
    }
  }
  const proc = Bun.spawn(command, {
    cwd: opts.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env,
  });

  const abortStreamsSoon = (delayMs = 150) => {
    if (streamDrainTimer) return;
    streamDrainTimer = setTimeout(() => {
      streamAbort.abort();
    }, delayMs);
  };

  const killGracefully = () => {
    if (exited) return;
    try {
      proc.kill("SIGTERM");
    } catch {
      // Process already exited.
    }
    abortStreamsSoon(200);
    if (sigkillTimer) {
      clearTimeout(sigkillTimer);
      sigkillTimer = undefined;
    }
    sigkillTimer = setTimeout(() => {
      sigkillTimer = undefined;
      if (exited) return;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }, 1_000);
  };

  const resetInactivityTimer = () => {
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = undefined;
    }
    if (exited || !opts.inactivityTimeoutMs || opts.inactivityTimeoutMs <= 0) return;
    inactivityTimer = setTimeout(() => {
      inactivityTimer = undefined;
      if (exited || earlyAbort || timedOut) return;
      timedOut = true;
      stallKind = "inactivity";
      killGracefully();
    }, opts.inactivityTimeoutMs);
  };

  const handleChunk = (stream: "stdout" | "stderr", chunk: string) => {
    if (chunk.length > 0 && !exited) {
      lastActivityAt = Date.now();
    }
    if (!sawAnyOutput) {
      sawAnyOutput = true;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
    }
    if (!exited) resetInactivityTimer();

    let completedStdoutLines = "";
    if (stream === "stdout") {
      const combined = stdoutLineBuffer + chunk;
      const lastNewline = combined.lastIndexOf("\n");
      if (lastNewline === -1) {
        stdoutLineBuffer =
          combined.length > STREAM_LINE_LIMIT
            ? combined.slice(-STREAM_LINE_LIMIT)
            : combined;
      } else {
        completedStdoutLines = combined.slice(0, lastNewline + 1);
        const remainder = combined.slice(lastNewline + 1);
        stdoutLineBuffer =
          remainder.length > STREAM_LINE_LIMIT
            ? remainder.slice(-STREAM_LINE_LIMIT)
            : remainder;
      }
      opts.onStdoutChunk?.(chunk);
    } else {
      stderrTail = (stderrTail + chunk).slice(-STREAM_TAIL_LIMIT);
      opts.onStderrChunk?.(chunk);
    }

    if (!exited && !timedOut && !earlyAbort && !abortScheduled && opts.detectEarlyAbort) {
      // For stdout, scan complete lines from the bounded incremental line buffer so large
      // JSON envelopes (>4KB) retain their opening brace and error fields. Stderr keeps
      // its existing recent-tail behavior.
      const scanText =
        stream === "stdout" ? `${completedStdoutLines}${stdoutLineBuffer}` : stderrTail;
      const match = opts.detectEarlyAbort(stream, chunk, scanText);
      if (match) {
        abortScheduled = true;
        earlyAbort = match;
        const graceMs = opts.earlyAbortGraceMs ?? 500;
        if (earlyAbortTimer) clearTimeout(earlyAbortTimer);
        earlyAbortTimer = setTimeout(() => {
          earlyAbortTimer = undefined;
          if (exited || timedOut) return;
          killGracefully();
        }, graceMs);
      }
    }
  };

  if (opts.startupTimeoutMs && opts.startupTimeoutMs > 0) {
    startupTimer = setTimeout(() => {
      startupTimer = undefined;
      if (exited || sawAnyOutput || earlyAbort || timedOut) return;
      timedOut = true;
      stallKind = "startup";
      killGracefully();
    }, opts.startupTimeoutMs);
  }

  const armDeadlineTimer = (delayMs: number) => {
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined;
      if (exited || earlyAbort || timedOut) return;
      const now = Date.now();
      const elapsed = now - startedAt;
      const idleMs = now - lastActivityAt;
      const inactivityTimeoutMs = opts.inactivityTimeoutMs;
      if (
        sawAnyOutput &&
        inactivityTimeoutMs &&
        inactivityTimeoutMs > 0 &&
        idleMs < inactivityTimeoutMs
      ) {
        const remainingCap = hardMaxTimeoutMs - elapsed;
        if (remainingCap > 0) {
          // The agent is actively producing output past the base timeout: extend up to hardMaxTimeoutMs.
          if (!timeoutExtensionLogged) {
            timeoutExtensionLogged = true;
            try {
              opts.onStderrChunk?.(
                `[agent-mesh] active output detected past ${Math.round(baseTimeoutMs / 1000)}s; extending timeout up to ${Math.round(hardMaxTimeoutMs / 1000)}s\n`,
              );
            } catch {
              // Never let observer callbacks abort subprocess execution.
            }
          }
          const inactivityRemaining = inactivityTimeoutMs - idleMs;
          const nextDelayMs = Math.min(
            remainingCap,
            Math.max(50, inactivityRemaining + 50),
          );
          armDeadlineTimer(nextDelayMs);
          return;
        }
      }
      timedOut = true;
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
      abortStreamsSoon(150);
    }, delayMs);
  };
  armDeadlineTimer(Math.min(baseTimeoutMs, hardMaxTimeoutMs));

  const needsCallbacks = Boolean(
    opts.onStdoutChunk ||
      opts.onStderrChunk ||
      opts.detectEarlyAbort ||
      opts.startupTimeoutMs ||
      opts.inactivityTimeoutMs,
  );

  try {
    const stdoutPromise = readStreamWithCallback(
      proc.stdout,
      needsCallbacks ? (chunk) => handleChunk("stdout", chunk) : undefined,
      streamAbort.signal,
    );
    const stderrPromise = readStreamWithCallback(
      proc.stderr,
      needsCallbacks ? (chunk) => handleChunk("stderr", chunk) : undefined,
      streamAbort.signal,
    );

    const exitCode = await proc.exited;
    exited = true;
    // Stop all process-lifetime timers immediately on exit, before draining pipes, so a
    // lingering child holding stdio open can never flip timedOut/earlyAbort after exit.
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    if (inactivityTimer) {
      clearTimeout(inactivityTimer);
      inactivityTimer = undefined;
    }
    if (earlyAbortTimer) {
      clearTimeout(earlyAbortTimer);
      earlyAbortTimer = undefined;
    }
    if (sigkillTimer) {
      clearTimeout(sigkillTimer);
      sigkillTimer = undefined;
    }
    // Always bound post-exit pipe drain so orphaned child processes retaining stdio cannot hang past exit or hard timeout.
    abortStreamsSoon(earlyAbort || timedOut ? 150 : 250);
    const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
    return {
      exitCode: timedOut ? 124 : earlyAbort ? 1 : exitCode,
      stdout,
      stderr,
      durationMs: Date.now() - startedAt,
      timedOut,
      ...(stallKind ? { stallKind } : {}),
      ...(earlyAbort ? { earlyAbort } : {}),
    };
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (startupTimer) clearTimeout(startupTimer);
    if (inactivityTimer) clearTimeout(inactivityTimer);
    if (earlyAbortTimer) clearTimeout(earlyAbortTimer);
    if (sigkillTimer) clearTimeout(sigkillTimer);
    if (streamDrainTimer) clearTimeout(streamDrainTimer);
  }
}

export interface ClassifiedError {
  ok: boolean;
  errorKind: ErrorKind;
  rateLimited: boolean;
  authFixCommand?: string;
}

const EMPTY_OUTPUT_STDERR_ERROR_RE =
  /(?:no output produced|auto-denied|\berror\b|\bfailed\b|\bdenied\b|\bfatal\b|\bpanic\b|\bexception\b)/i;

function classifySpecificError(
  runner: RunnerKind,
  text: string,
): ClassifiedError | null {
  if (!text) return null;
  if (isNotInstalledError(text)) {
    return { ok: false, errorKind: "not_installed", rateLimited: false };
  }
  if (isAuthError(text)) {
    return {
      ok: false,
      errorKind: "auth_error",
      rateLimited: false,
      authFixCommand: authFixCommandFor(runner),
    };
  }
  if (isRateLimitError(text)) {
    return { ok: false, errorKind: "rate_limited", rateLimited: true };
  }
  return null;
}

export function classifyRunResult(opts: {
  runner: RunnerKind;
  timedOut: boolean;
  exitCode: number;
  hasExplicitError?: boolean;
  /** Error-channel text (stderr + explicit protocol error events). */
  errorText?: string;
  /** Assistant output text (parsed model response / stdout). */
  outputText?: string;
  /** True when stdout was parsed as structured JSON/NDJSON rather than raw plain text. */
  structuredOutput?: boolean;
  /** Legacy combined diagnostic text (used when errorText/outputText are not passed). */
  diagnosticText?: string;
}): ClassifiedError {
  if (opts.timedOut) {
    return { ok: false, errorKind: "timeout", rateLimited: false };
  }

  const failed = opts.exitCode !== 0 || Boolean(opts.hasExplicitError);
  const hasSplitChannels = opts.errorText !== undefined || opts.outputText !== undefined;

  if (hasSplitChannels) {
    const errorChannel = (opts.errorText ?? "").trim();
    const outputChannel = (opts.outputText ?? "").trim();

    if (!failed) {
      // Even on exitCode === 0, a fatal auth/rate-limit/not-installed error on stderr/errorChannel
      // must not be masked by partial output. (Harmless stderr warnings do not match these regexes.)
      const stderrFatal = classifySpecificError(opts.runner, errorChannel);
      if (stderrFatal) {
        return stderrFatal;
      }

      if (outputChannel.length > 0) {
        // If stdout was unstructured plain text (not JSON/NDJSON) and is a short CLI error line
        // (e.g. "HTTP 401 Unauthorized" printed to stdout with exit 0), classify it as an error.
        // Never scan structured JSON assistant responses or long prose for error regexes.
        if (opts.structuredOutput === false && outputChannel.length <= 500) {
          const plainTextErr = classifySpecificError(opts.runner, outputChannel);
          if (plainTextErr) {
            return plainTextErr;
          }
        }
        return { ok: true, errorKind: "none", rateLimited: false };
      }

      // exitCode === 0 with empty assistant output: fail only when stderr carries an error signal
      // (e.g. headless permission auto-denial) rather than benign warnings.
      if (errorChannel.length > 0 && EMPTY_OUTPUT_STDERR_ERROR_RE.test(errorChannel)) {
        return { ok: false, errorKind: "execution_error", rateLimited: false };
      }
      return { ok: true, errorKind: "none", rateLimited: false };
    }

    // Failed run (non-zero exit or explicit protocol error): prioritize errorChannel first so
    // partial assistant prose mentioning "ENOENT" or "401" never overrides a real 429 in stderr/error.
    const fromErrorChannel = classifySpecificError(opts.runner, errorChannel);
    if (fromErrorChannel) {
      return fromErrorChannel;
    }
    const fromOutputChannel = classifySpecificError(opts.runner, outputChannel);
    if (fromOutputChannel) {
      return fromOutputChannel;
    }
    return { ok: false, errorKind: "execution_error", rateLimited: false };
  }

  const diag = opts.diagnosticText ?? "";
  const fromDiag = classifySpecificError(opts.runner, diag);
  if (fromDiag) {
    return fromDiag;
  }
  if (failed) {
    return { ok: false, errorKind: "execution_error", rateLimited: false };
  }
  return { ok: true, errorKind: "none", rateLimited: false };
}
