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

export async function runSubprocess(
  command: string[],
  opts: { cwd: string; timeoutMs: number; env?: Record<string, string | undefined> },
): Promise<SubprocessOutput> {
  const startedAt = Date.now();
  let timedOut = false;

  const proc = Bun.spawn(command, {
    cwd: opts.cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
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
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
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
