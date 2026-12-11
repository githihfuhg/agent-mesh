import { appendAttachmentsToPrompt, collectExternalAttachmentDirs } from "../attachments.ts";
import { resolveBinary } from "../providers.ts";
import type { RunRequest, RunResult, RunUsage } from "../types.ts";
import { classifyRunResult, detectCliEarlyAbort, runSubprocess } from "./shared.ts";

const ANSI_RE = /\x1B\[[0-9;]*[A-Za-z]/g;

export function parseAgyModelsOutput(stdout: string): string[] {
  const cleaned = stdout.replace(ANSI_RE, "");
  const models: string[] = [];

  for (const rawLine of cleaned.split(/[\r\n]+/)) {
    const line = rawLine.trim();
    if (!line || /^[-=|+]+$/.test(line)) continue;
    if (/^(available models|models|id|name|alias|model)\b/i.test(line)) continue;

    // Handle plain list, bullet ("- gemini-3.8-flash"), or table ("| gemini-3.8-flash | ...").
    const stripped = line.replace(/^[-*•|]+\s*/, "");
    const firstToken = stripped.split(/[\s|]+/)[0]?.trim() ?? "";
    if (!firstToken) continue;

    if (
      /^(?:gemini|claude|gpt|flash|flash_lite|pro|auto)[a-z0-9._:/-]*$/i.test(firstToken) &&
      !models.includes(firstToken)
    ) {
      models.push(firstToken);
    }
  }

  return models;
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function extractAgyUsage(parsed: Record<string, unknown>): RunUsage | undefined {
  const resultObj = asObj(parsed.result);
  const rawUsage = asObj(parsed.usage) ?? asObj(resultObj?.usage);
  const inputTokens = finiteNonNeg(rawUsage?.input_tokens) ?? finiteNonNeg(rawUsage?.inputTokens);
  const outputTokens =
    finiteNonNeg(rawUsage?.output_tokens) ?? finiteNonNeg(rawUsage?.outputTokens);
  const reasoningTokens =
    finiteNonNeg(rawUsage?.thinking_tokens) ??
    finiteNonNeg(rawUsage?.reasoning_tokens) ??
    finiteNonNeg(rawUsage?.reasoningTokens);
  const cacheReadTokens =
    finiteNonNeg(rawUsage?.cache_read_tokens) ??
    finiteNonNeg(rawUsage?.cacheReadTokens) ??
    finiteNonNeg(rawUsage?.cache_read_input_tokens);
  const cacheWriteTokens =
    finiteNonNeg(rawUsage?.cache_write_tokens) ??
    finiteNonNeg(rawUsage?.cacheWriteTokens) ??
    finiteNonNeg(rawUsage?.cache_creation_input_tokens);
  const totalTokensRaw =
    finiteNonNeg(rawUsage?.total_tokens) ?? finiteNonNeg(rawUsage?.totalTokens);
  const costUsd = finiteNonNeg(parsed.total_cost_usd) ?? finiteNonNeg(resultObj?.total_cost_usd);

  // agy reports thinking_tokens inside output_tokens and cache_read inside input_tokens,
  // so fallback total must not re-add reasoningTokens or cacheReadTokens.
  const computedTotal =
    totalTokensRaw ??
    (inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    reasoningTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    computedTotal === undefined &&
    costUsd === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {}),
    ...(cacheReadTokens !== undefined && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(computedTotal !== undefined && computedTotal > 0 ? { totalTokens: computedTotal } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function extractAgyErrorDetail(obj: Record<string, unknown> | undefined): string | undefined {
  if (!obj) return undefined;
  if (typeof obj.error === "string" && obj.error.trim()) return obj.error.trim();
  const errRec = asObj(obj.error);
  if (typeof errRec?.message === "string" && errRec.message.trim()) return errRec.message.trim();
  if (typeof obj.message === "string" && obj.is_error === true && obj.message.trim()) {
    return obj.message.trim();
  }
  return undefined;
}

function isAgyFailureStatus(status: unknown): boolean {
  return typeof status === "string" && status.trim().length > 0 && !/^success$/i.test(status.trim());
}

export function parseAgyJsonOutput(stdout: string): {
  text: string;
  usage?: RunUsage;
  isError: boolean;
  errorText?: string;
  sawJson?: boolean;
  raw?: unknown;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { text: "", isError: false };

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const resultObj = asObj(parsed.result);
    const text =
      typeof parsed.result === "string"
        ? parsed.result
        : typeof resultObj?.response === "string"
          ? resultObj.response
          : typeof resultObj?.text === "string"
            ? resultObj.text
            : typeof parsed.text === "string"
              ? parsed.text
              : typeof parsed.response === "string"
                ? parsed.response
                : "";
    const isError =
      parsed.is_error === true ||
      parsed.error !== undefined ||
      isAgyFailureStatus(parsed.status) ||
      resultObj?.is_error === true ||
      resultObj?.error !== undefined ||
      isAgyFailureStatus(resultObj?.status);
    const errorText =
      extractAgyErrorDetail(parsed) ??
      extractAgyErrorDetail(resultObj) ??
      (isError && typeof parsed.status === "string" ? `agy status: ${parsed.status}` : undefined);
    const usage = extractAgyUsage(parsed);

    return {
      text,
      ...(usage ? { usage } : {}),
      isError,
      ...(errorText ? { errorText } : {}),
      sawJson: true,
      raw: parsed,
    };
  } catch {
    // Support stream-json NDJSON fallback
    const lines = trimmed.split(/\r?\n/);
    const chunks: string[] = [];
    const errors: string[] = [];
    const events: unknown[] = [];
    let isError = false;
    let lastUsage: RunUsage | undefined;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        events.push(obj);
        const resultObj = asObj(obj.result);
        const eventError =
          obj.is_error === true ||
          obj.type === "error" ||
          obj.error !== undefined ||
          isAgyFailureStatus(obj.status) ||
          resultObj?.is_error === true ||
          resultObj?.error !== undefined ||
          isAgyFailureStatus(resultObj?.status);
        if (eventError) {
          isError = true;
          const detail =
            extractAgyErrorDetail(obj) ??
            extractAgyErrorDetail(resultObj) ??
            (isAgyFailureStatus(obj.status)
              ? `agy status: ${String(obj.status)}`
              : isAgyFailureStatus(resultObj?.status)
                ? `agy status: ${String(resultObj?.status)}`
                : undefined);
          if (detail) errors.push(detail);
        }
        if (typeof obj.result === "string") chunks.push(obj.result);
        else if (typeof resultObj?.response === "string") chunks.push(resultObj.response);
        else if (typeof resultObj?.text === "string") chunks.push(resultObj.text);
        else if (typeof obj.response === "string") chunks.push(obj.response);
        else if (typeof obj.text === "string") chunks.push(obj.text);
        const u = extractAgyUsage(obj);
        if (u) {
          // Merge so a cost-only trailing event cannot erase an earlier token breakdown.
          lastUsage = lastUsage ? { ...lastUsage, ...u } : u;
        }
      } catch {
        // Ignore non-JSON lines.
      }
    }
    if (events.length > 0) {
      return {
        text: chunks.join("").trim(),
        ...(lastUsage ? { usage: lastUsage } : {}),
        isError,
        ...(errors.length > 0 ? { errorText: errors.join("\n") } : {}),
        sawJson: true,
        raw: events,
      };
    }
    return { text: trimmed, isError: false, sawJson: false };
  }
}

const AGY_READ_ONLY_SETTINGS = JSON.stringify({
  permissions: {
    allow: [
      "read_file(*)",
      "command(ls)",
      "command(rg)",
      "command(grep)",
      "command(find)",
      "command(cat)",
      "command(head)",
      "command(tail)",
      "command(wc)",
      "command(stat)",
      "command(file)",
      "command(git status)",
      "command(git diff)",
      "command(git log)",
      "command(git show)",
      "command(git branch)",
      "command(git rev-parse)",
    ],
    deny: ["write_file(*)"],
  },
});

export function buildAntigravityRunArgs(
  binary: string,
  req: Pick<RunRequest, "prompt" | "cwd" | "target" | "readOnly" | "attachments">,
): string[] {
  const finalPrompt = appendAttachmentsToPrompt(req.prompt, req.attachments);
  const args = [binary, "-p", finalPrompt, "--output-format", "json"];

  if (req.target.model) {
    args.push("--model", req.target.model);
  }
  if (req.target.variant) {
    args.push("--effort", req.target.variant);
  }
  if (req.readOnly) {
    // Enforce a strict read-only boundary in headless mode: keep plan mode + terminal sandbox,
    // deny all file writes, and allow only read-only inspection commands without bypassing approvals.
    args.push("--mode", "plan", "--sandbox", "--settings", AGY_READ_ONLY_SETTINGS);
  } else {
    // Auto-approve workspace edits and safe sandboxed commands in headless coding mode.
    args.push("--mode", "auto", "--sandbox");
  }
  for (const dir of collectExternalAttachmentDirs(req.attachments, req.cwd)) {
    args.push("--add-dir", dir);
  }
  return args;
}

export async function runAntigravity(req: RunRequest): Promise<RunResult> {
  const binary = resolveBinary("agy");
  if (!binary) {
    return {
      ok: false,
      runner: "antigravity",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: "",
      durationMs: 0,
      exitCode: 127,
      rateLimited: false,
      errorKind: "not_installed",
      authFixCommand: "brew install --cask antigravity-cli",
      error: "agy CLI is not installed or not found in PATH.",
    };
  }

  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 900_000;
  const args = buildAntigravityRunArgs(binary, req);

  try {
    const res = await runSubprocess(args, {
      cwd: req.cwd,
      timeoutMs,
      ...(req.startupTimeoutMs ? { startupTimeoutMs: req.startupTimeoutMs } : {}),
      ...(req.inactivityTimeoutMs ? { inactivityTimeoutMs: req.inactivityTimeoutMs } : {}),
      detectEarlyAbort: (stream, chunk, recent) =>
        detectCliEarlyAbort("antigravity", stream, chunk, recent),
      ...(req.onOutputChunk
        ? {
            onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
            onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
          }
        : {}),
    });
    const parsed = parseAgyJsonOutput(res.stdout);
    const stderr = res.stderr.trim();
    const combinedErrors = [stderr, parsed.errorText ?? "", res.earlyAbort?.reason ?? ""]
      .filter(Boolean)
      .join("\n");
    const classified = res.earlyAbort
      ? {
          ok: false,
          errorKind: res.earlyAbort.errorKind,
          rateLimited: res.earlyAbort.rateLimited,
          ...(res.earlyAbort.authFixCommand ? { authFixCommand: res.earlyAbort.authFixCommand } : {}),
        }
      : classifyRunResult({
          runner: "antigravity",
          timedOut: res.timedOut,
          exitCode: res.exitCode,
          hasExplicitError: parsed.isError,
          errorText: combinedErrors,
          outputText: parsed.text,
          structuredOutput: Boolean(parsed.sawJson),
        });

    const error = res.earlyAbort
      ? combinedErrors || res.earlyAbort.reason
      : res.timedOut
        ? res.stallKind === "startup"
          ? `agy produced no output within ${Math.round((req.startupTimeoutMs ?? timeoutMs) / 1000)}s (startup stall)`
          : res.stallKind === "inactivity"
            ? `agy stalled with no output for ${Math.round((req.inactivityTimeoutMs ?? timeoutMs) / 1000)}s`
            : `agy timed out after ${timeoutMs}ms`
        : !classified.ok
          ? combinedErrors || (parsed.isError ? parsed.text : `agy exited with code ${res.exitCode}`)
          : undefined;

    return {
      ok: classified.ok,
      runner: "antigravity",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: parsed.text || combinedErrors,
      ...(parsed.raw ? { rawEvents: Array.isArray(parsed.raw) ? parsed.raw : [parsed.raw] } : {}),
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
      runner: "antigravity",
      timedOut: false,
      exitCode: 1,
      hasExplicitError: true,
      errorText: message,
      outputText: "",
    });
    return {
      ok: false,
      runner: "antigravity",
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
