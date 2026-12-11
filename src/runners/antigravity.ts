import { appendAttachmentsToPrompt, collectExternalAttachmentDirs } from "../attachments.ts";
import { resolveBinary } from "../providers.ts";
import type { RunRequest, RunResult, RunUsage } from "../types.ts";
import { classifyRunResult, runSubprocess } from "./shared.ts";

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

export function parseAgyJsonOutput(stdout: string): {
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
          : typeof parsed.response === "string"
            ? parsed.response
            : trimmed;
    const isError = parsed.is_error === true || parsed.error !== undefined;
    const usage = extractAgyUsage(parsed);

    return { text, ...(usage ? { usage } : {}), isError, raw: parsed };
  } catch {
    // Support stream-json NDJSON fallback
    const lines = trimmed.split(/\r?\n/);
    const chunks: string[] = [];
    const events: unknown[] = [];
    let isError = false;
    let lastUsage: RunUsage | undefined;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        events.push(obj);
        if (obj.is_error === true || obj.type === "error") isError = true;
        if (typeof obj.result === "string") chunks.push(obj.result);
        else if (typeof asObj(obj.result)?.text === "string") {
          chunks.push(asObj(obj.result)!.text as string);
        } else if (typeof obj.text === "string") chunks.push(obj.text);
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
        text: chunks.join("").trim() || trimmed,
        ...(lastUsage ? { usage: lastUsage } : {}),
        isError,
        raw: events,
      };
    }
    return { text: trimmed, isError: false };
  }
}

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
    args.push("--mode", "plan");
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
      ...(req.onOutputChunk
        ? {
            onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
            onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
          }
        : {}),
    });
    const parsed = parseAgyJsonOutput(res.stdout);
    const stderr = res.stderr.trim();
    const classified = classifyRunResult({
      runner: "antigravity",
      timedOut: res.timedOut,
      exitCode: res.exitCode,
      hasExplicitError: parsed.isError,
      diagnosticText: `${stderr}\n${parsed.text}`,
    });

    const error = res.timedOut
      ? `agy timed out after ${timeoutMs}ms`
      : !classified.ok
        ? stderr || (parsed.isError ? parsed.text : `agy exited with code ${res.exitCode}`)
        : undefined;

    return {
      ok: classified.ok,
      runner: "antigravity",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: parsed.text || stderr,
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
      diagnosticText: message,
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
