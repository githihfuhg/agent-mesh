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

export function classifyRunResult(opts: {
  runner: RunnerKind;
  timedOut: boolean;
  exitCode: number;
  hasExplicitError?: boolean;
  diagnosticText: string;
}): ClassifiedError {
  if (opts.timedOut) {
    return { ok: false, errorKind: "timeout", rateLimited: false };
  }
  if (isNotInstalledError(opts.diagnosticText)) {
    return { ok: false, errorKind: "not_installed", rateLimited: false };
  }
  if (isAuthError(opts.diagnosticText)) {
    return {
      ok: false,
      errorKind: "auth_error",
      rateLimited: false,
      authFixCommand: authFixCommandFor(opts.runner),
    };
  }
  if (isRateLimitError(opts.diagnosticText)) {
    return { ok: false, errorKind: "rate_limited", rateLimited: true };
  }
  if (opts.exitCode !== 0 || opts.hasExplicitError) {
    return { ok: false, errorKind: "execution_error", rateLimited: false };
  }
  return { ok: true, errorKind: "none", rateLimited: false };
}
