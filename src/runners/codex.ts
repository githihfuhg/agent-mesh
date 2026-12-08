import { isRateLimitError } from "../quota.ts";
import type { RunRequest, RunResult } from "../types.ts";
import { runSubprocess } from "./shared.ts";

export async function runCodex(req: RunRequest): Promise<RunResult> {
  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 240_000;
  const args = ["codex", "exec", "-C", req.cwd];

  if (req.target.model) {
    args.push("-m", req.target.model);
  }
  if (req.readOnly) {
    args.push("-s", "read-only");
  }
  args.push(req.prompt);

  try {
    const res = await runSubprocess(args, { cwd: req.cwd, timeoutMs });
    const stdout = res.stdout.trim();
    const stderr = res.stderr.trim();
    const rateLimited = isRateLimitError(`${stderr}\n${stdout}`);
    const ok = !res.timedOut && res.exitCode === 0 && !rateLimited;

    const error = res.timedOut
      ? `codex exec timed out after ${timeoutMs}ms`
      : !ok
        ? stderr || `codex exec exited with code ${res.exitCode}`
        : undefined;

    return {
      ok,
      runner: "codex",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: stdout || stderr,
      durationMs: res.durationMs,
      exitCode: res.exitCode,
      rateLimited,
      ...(error ? { error } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      runner: "codex",
      ...(req.target.model ? { model: req.target.model } : {}),
      output: "",
      durationMs: 0,
      exitCode: 1,
      rateLimited: isRateLimitError(message),
      error: message,
    };
  }
}
