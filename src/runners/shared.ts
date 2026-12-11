import {
  authFixCommandFor,
  isAuthError,
  isNotInstalledError,
  isRateLimitError,
} from "../quota.ts";
import type { ErrorKind, RunnerKind } from "../types.ts";

export interface SubprocessOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

async function readStreamWithCallback(
  stream: ReadableStream<Uint8Array> | null,
  onChunk?: (chunk: string) => void,
): Promise<string> {
  if (!stream) return "";
  if (!onChunk) {
    return new Response(stream).text();
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const text = decoder.decode(value, { stream: true });
        if (text) {
          parts.push(text);
          try {
            onChunk(text);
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
        onChunk(tail);
      } catch {
        // Ignore callback error.
      }
    }
  } finally {
    reader.releaseLock();
  }
  return parts.join("");
}

export async function runSubprocess(
  command: string[],
  opts: {
    cwd: string;
    timeoutMs: number;
    env?: Record<string, string | undefined>;
    onStdoutChunk?: (chunk: string) => void;
    onStderrChunk?: (chunk: string) => void;
  },
): Promise<SubprocessOutput> {
  const startedAt = Date.now();
  let timedOut = false;

  const proc = Bun.spawn(command, {
    cwd: opts.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: { ...process.env, AGENT_MESH_SUBAGENT: "1", ...(opts.env ?? {}) },
  });

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // Process already exited.
    }
  }, opts.timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readStreamWithCallback(proc.stdout, opts.onStdoutChunk),
      readStreamWithCallback(proc.stderr, opts.onStderrChunk),
      proc.exited,
    ]);
    return {
      exitCode: timedOut ? 124 : exitCode,
      stdout,
      stderr,
      durationMs: Date.now() - startedAt,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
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
