import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendAttachmentsToPrompt, collectExternalAttachmentDirs } from "../attachments.ts";
import { resolveBinary } from "../providers.ts";
import type { DiscoveredMcpServer, RunRequest, RunResult, RunUsage } from "../types.ts";
import { classifyRunResult, detectCliEarlyAbort, runSubprocess } from "./shared.ts";

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function parseClaudeJson(stdout: string): {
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
    const costUsd = finiteNonNeg(parsed.total_cost_usd);

    // Claude Code reports per-model aggregates across main + native subagent calls in `modelUsage`.
    // Prefer summing `modelUsage` when available, falling back to top-level `usage`.
    let rawInput: number | undefined;
    let outputTokens: number | undefined;
    let cacheReadTokens: number | undefined;
    let cacheWriteTokens: number | undefined;

    const modelUsage =
      parsed.modelUsage && typeof parsed.modelUsage === "object" && !Array.isArray(parsed.modelUsage)
        ? (parsed.modelUsage as Record<string, unknown>)
        : undefined;
    if (modelUsage) {
      let sawModelUsage = false;
      let sumIn = 0;
      let sumOut = 0;
      let sumCacheRead = 0;
      let sumCacheWrite = 0;
      for (const entry of Object.values(modelUsage)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const mIn = finiteNonNeg(rec.inputTokens) ?? finiteNonNeg(rec.input_tokens);
        const mOut = finiteNonNeg(rec.outputTokens) ?? finiteNonNeg(rec.output_tokens);
        const mRead =
          finiteNonNeg(rec.cacheReadInputTokens) ?? finiteNonNeg(rec.cache_read_input_tokens);
        const mWrite =
          finiteNonNeg(rec.cacheCreationInputTokens) ??
          finiteNonNeg(rec.cache_creation_input_tokens);
        if (mIn !== undefined || mOut !== undefined || mRead !== undefined || mWrite !== undefined) {
          sawModelUsage = true;
          sumIn += mIn ?? 0;
          sumOut += mOut ?? 0;
          sumCacheRead += mRead ?? 0;
          sumCacheWrite += mWrite ?? 0;
        }
      }
      if (sawModelUsage) {
        rawInput = sumIn;
        outputTokens = sumOut;
        cacheReadTokens = sumCacheRead;
        cacheWriteTokens = sumCacheWrite;
      }
    }

    if (rawInput === undefined && outputTokens === undefined) {
      const rawUsage =
        parsed.usage && typeof parsed.usage === "object" && !Array.isArray(parsed.usage)
          ? (parsed.usage as Record<string, unknown>)
          : undefined;
      rawInput = finiteNonNeg(rawUsage?.input_tokens);
      outputTokens = finiteNonNeg(rawUsage?.output_tokens);
      cacheReadTokens = finiteNonNeg(rawUsage?.cache_read_input_tokens);
      cacheWriteTokens = finiteNonNeg(rawUsage?.cache_creation_input_tokens);
    }

    // Anthropic/Claude reports uncached `input_tokens` separately from cache read/creation.
    // Normalize to canonical inclusive inputTokens = rawInput + cacheRead + cacheWrite.
    const hasInput =
      rawInput !== undefined || cacheReadTokens !== undefined || cacheWriteTokens !== undefined;
    const inputTokens = hasInput
      ? (rawInput ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
      : undefined;
    const totalTokens =
      inputTokens !== undefined || outputTokens !== undefined
        ? (inputTokens ?? 0) + (outputTokens ?? 0)
        : undefined;
    const rawDurationApiMs =
      typeof parsed.duration_api_ms === "number" &&
      Number.isFinite(parsed.duration_api_ms) &&
      parsed.duration_api_ms > 0
        ? Math.round(parsed.duration_api_ms)
        : undefined;
    const generationMs =
      outputTokens !== undefined &&
      outputTokens > 0 &&
      rawDurationApiMs !== undefined &&
      rawDurationApiMs > 0
        ? rawDurationApiMs
        : undefined;

    const usage: RunUsage | undefined =
      inputTokens !== undefined || outputTokens !== undefined || costUsd !== undefined
        ? {
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(cacheReadTokens !== undefined && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
            ...(totalTokens !== undefined && totalTokens > 0 ? { totalTokens } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
            ...(generationMs !== undefined ? { generationMs } : {}),
          }
        : undefined;

    return { text, usage, isError, raw: parsed };
  } catch {
    return { text: trimmed, isError: false };
  }
}

export function buildClaudeRunArgs(
  binary: string,
  req: Pick<RunRequest, "prompt" | "cwd" | "target" | "readOnly" | "attachments">,
  tempMcpPath: string | null,
): string[] {
  const finalPrompt = appendAttachmentsToPrompt(req.prompt, req.attachments);
  const args = [binary, "-p", finalPrompt, "--output-format", "json"];

  if (req.target.model) {
    args.push("--model", req.target.model);
  }
  if (req.readOnly) {
    args.push("--permission-mode", "plan", "--allowedTools", "Read,Glob,Grep");
  }
  for (const dir of collectExternalAttachmentDirs(req.attachments, req.cwd)) {
    args.push("--add-dir", dir);
  }
  if (tempMcpPath) {
    args.push("--mcp-config", tempMcpPath);
  }
  return args;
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

  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 900_000;

  const bridgeServers = (req.mcpServers ?? []).filter(
    (s) => s.portable && !s.excluded && s.name !== "agent-mesh" && s.source !== "claude",
  );
  let tempMcpPath: string | null = null;
  if (bridgeServers.length > 0) {
    const mcpServers: Record<string, unknown> = {};
    for (const s of bridgeServers) {
      if (s.transport === "stdio" && s.command) {
        mcpServers[s.name] = {
          command: s.command,
          args: s.args ?? [],
          ...(s.env ? { env: s.env } : {}),
        };
      } else if (s.transport === "remote" && s.url) {
        mcpServers[s.name] = {
          type: "http",
          url: s.url,
          ...(s.headers ? { headers: s.headers } : {}),
        };
      }
    }
    if (Object.keys(mcpServers).length > 0) {
      tempMcpPath = join(
        tmpdir(),
        `agent-mesh-claude-mcp-${process.pid}-${Date.now().toString(36)}.json`,
      );
      writeFileSync(tempMcpPath, JSON.stringify({ mcpServers }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      chmodSync(tempMcpPath, 0o600);
    }
  }
  const args = buildClaudeRunArgs(binary, req, tempMcpPath);

  try {
    // claude uses non-streaming `--output-format json`, which buffers all stdout until the
    // entire turn finishes. A startup/inactivity stall watchdog would falsely kill normal
    // long-running Claude tasks, so rely on the overall timeoutMs instead.
    const res = await runSubprocess(args, {
      cwd: req.cwd,
      timeoutMs,
      detectEarlyAbort: (stream, chunk, recent) =>
        detectCliEarlyAbort("claude", stream, chunk, recent),
      ...(req.onOutputChunk
        ? {
            onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
            onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
          }
        : {}),
    });
    const parsed = parseClaudeJson(res.stdout);
    const stderr = res.stderr.trim();
    const combinedErrors = [
      stderr,
      parsed.isError ? parsed.text : "",
      res.earlyAbort?.reason ?? "",
    ]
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
          runner: "claude",
          timedOut: res.timedOut,
          exitCode: res.exitCode,
          hasExplicitError: parsed.isError,
          errorText: combinedErrors,
          outputText: parsed.text,
          structuredOutput: parsed.raw !== undefined,
        });

    const error = res.earlyAbort
      ? combinedErrors || res.earlyAbort.reason
      : res.timedOut
        ? `claude timed out after ${timeoutMs}ms`
        : !classified.ok
          ? combinedErrors || (parsed.isError ? parsed.text : `claude exited with code ${res.exitCode}`)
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
      errorText: message,
      outputText: "",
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
  } finally {
    if (tempMcpPath) {
      try {
        rmSync(tempMcpPath, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
}
