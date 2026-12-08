import { resolveBinary } from "../providers.ts";
import type { RunRequest, RunResult, RunUsage } from "../types.ts";
import { classifyRunResult, runSubprocess } from "./shared.ts";

function parseClaudeJson(stdout: string): {
  text: string;
  usage?: RunUsage;
  isError: boolean;
  raw?: unknown;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { text: "", isError: false };

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const text =
      typeof parsed.result === "string"
        ? parsed.result
        : typeof parsed.text === "string"
          ? parsed.text
          : trimmed;
    const isError = parsed.is_error === true;
    const rawUsage =
      parsed.usage && typeof parsed.usage === "object"
        ? (parsed.usage as Record<string, unknown>)
        : undefined;
    const inputTokens =
      typeof rawUsage?.input_tokens === "number" ? rawUsage.input_tokens : undefined;
    const outputTokens =
      typeof rawUsage?.output_tokens === "number" ? rawUsage.output_tokens : undefined;
    const costUsd =
      typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : undefined;

    const usage: RunUsage | undefined =
      inputTokens !== undefined || outputTokens !== undefined || costUsd !== undefined
        ? {
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
          }
        : undefined;

    return { text, usage, isError, raw: parsed };
  } catch {
    return { text: trimmed, isError: false };
  }
}

export async function runClaude(req: RunRequest): Promise<RunResult> {
  const binary = resolveBinary("claude");
  if (!binary) {
    return {
      ok: false,
      runner: "claude",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: "",
      durationMs: 0,
      exitCode: 127,
      rateLimited: false,
      errorKind: "not_installed",
      error: "claude CLI is not installed or not found in PATH.",
    };
  }

  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 240_000;
  const args = [binary, "-p", req.prompt, "--output-format", "json"];

  if (req.target.model) {
    args.push("--model", req.target.model);
  }
  if (req.readOnly) {
    args.push("--permission-mode", "plan", "--allowedTools", "Read,Glob,Grep");
  }

  try {
    const res = await runSubprocess(args, { cwd: req.cwd, timeoutMs });
    const parsed = parseClaudeJson(res.stdout);
    const stderr = res.stderr.trim();
    const classified = classifyRunResult({
      runner: "claude",
      timedOut: res.timedOut,
      exitCode: res.exitCode,
      hasExplicitError: parsed.isError,
      diagnosticText: `${stderr}\n${parsed.text}`,
    });

    const error = res.timedOut
      ? `claude timed out after ${timeoutMs}ms`
      : !classified.ok
        ? stderr || (parsed.isError ? parsed.text : `claude exited with code ${res.exitCode}`)
        : undefined;

    return {
      ok: classified.ok,
      runner: "claude",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: parsed.text || stderr,
      ...(parsed.raw ? { rawEvents: [parsed.raw] } : {}),
      durationMs: res.durationMs,
      exitCode: res.exitCode,
      rateLimited: classified.rateLimited,
      errorKind: classified.errorKind,
      ...(classified.authFixCommand ? { authFixCommand: classified.authFixCommand } : {}),
      ...(error ? { error } : {}),
      ...(parsed.usage ? { usage: parsed.usage } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const classified = classifyRunResult({
      runner: "claude",
      timedOut: false,
      exitCode: 1,
      hasExplicitError: true,
      diagnosticText: message,
    });
    return {
      ok: false,
      runner: "claude",
      ...(req.target.model ? { model: req.target.model } : {}),
      output: "",
      durationMs: 0,
      exitCode: 1,
      rateLimited: classified.rateLimited,
      errorKind: classified.errorKind,
      ...(classified.authFixCommand ? { authFixCommand: classified.authFixCommand } : {}),
      error: message,
    };
  }
}
