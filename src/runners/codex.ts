import {
  appendAttachmentsToPrompt,
  collectExternalAttachmentDirs,
  isCodexNativeImage,
} from "../attachments.ts";
import { resolveBinary } from "../providers.ts";
import type { RunRequest, RunResult, RunUsage } from "../types.ts";
import { classifyRunResult, detectCliEarlyAbort, runSubprocess } from "./shared.ts";

export function parseCodexJsonOutput(stdout: string): {
  text: string;
  usage?: RunUsage;
  errorText?: string;
  hasError?: boolean;
  sawJson?: boolean;
} {
  const trimmed = stdout.trim();
  if (!trimmed) return { text: "" };

  const messages: string[] = [];
  const fatalErrors: string[] = [];
  const transientErrors: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let sawUsage = false;
  let sawJson = false;
  let sawTurnCompleted = false;
  let sawTurnFailed = false;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    sawJson = true;

    if (ev.type === "turn.failed") {
      sawTurnFailed = true;
      const errObj =
        ev.error && typeof ev.error === "object" ? (ev.error as Record<string, unknown>) : undefined;
      const errMsg =
        (typeof errObj?.message === "string" && errObj.message.trim()) ||
        (typeof ev.message === "string" && ev.message.trim()) ||
        (typeof ev.error === "string" && ev.error.trim()) ||
        "Codex turn failed";
      fatalErrors.push(errMsg);
    } else if (ev.type === "error") {
      const errObj =
        ev.error && typeof ev.error === "object" ? (ev.error as Record<string, unknown>) : undefined;
      const errMsg =
        (typeof errObj?.message === "string" && errObj.message.trim()) ||
        (typeof ev.message === "string" && ev.message.trim()) ||
        (typeof ev.error === "string" && ev.error.trim()) ||
        "Codex error";
      // Codex emits transient reconnect notices as top-level error events that may later recover.
      if (/\breconnecting\b/i.test(errMsg)) {
        transientErrors.push(errMsg);
      } else {
        fatalErrors.push(errMsg);
      }
    }

    if (ev.type === "item.completed" && ev.item && typeof ev.item === "object") {
      const item = ev.item as Record<string, unknown>;
      if (item.type === "agent_message" && typeof item.text === "string") {
        messages.push(item.text);
      }
    }

    if (ev.type === "turn.completed") {
      sawTurnCompleted = true;
    }

    if (ev.type === "turn.completed" && ev.usage && typeof ev.usage === "object") {
      const u = ev.usage as Record<string, unknown>;
      if (typeof u.input_tokens === "number" && Number.isFinite(u.input_tokens) && u.input_tokens >= 0) {
        inputTokens += u.input_tokens;
        sawUsage = true;
      }
      if (typeof u.output_tokens === "number" && Number.isFinite(u.output_tokens) && u.output_tokens >= 0) {
        outputTokens += u.output_tokens;
        sawUsage = true;
      }
      if (
        typeof u.cached_input_tokens === "number" &&
        Number.isFinite(u.cached_input_tokens) &&
        u.cached_input_tokens >= 0
      ) {
        cacheReadTokens += u.cached_input_tokens;
        sawUsage = true;
      }
      if (
        typeof u.cache_write_input_tokens === "number" &&
        Number.isFinite(u.cache_write_input_tokens) &&
        u.cache_write_input_tokens >= 0
      ) {
        cacheWriteTokens += u.cache_write_input_tokens;
        sawUsage = true;
      }
      if (
        typeof u.reasoning_output_tokens === "number" &&
        Number.isFinite(u.reasoning_output_tokens) &&
        u.reasoning_output_tokens >= 0
      ) {
        reasoningTokens += u.reasoning_output_tokens;
        sawUsage = true;
      }
    }
  }

  const totalTokens = inputTokens + outputTokens;
  const usage: RunUsage | undefined = sawUsage
    ? {
        inputTokens,
        outputTokens,
        ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
        ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
        ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
        ...(totalTokens > 0 ? { totalTokens } : {}),
      }
    : undefined;

  const hasError =
    sawTurnFailed ||
    (!sawTurnCompleted && (fatalErrors.length > 0 || transientErrors.length > 0));
  const collectedErrors = hasError
    ? [...fatalErrors, ...(fatalErrors.length === 0 ? transientErrors : [])]
    : [];

  return {
    text: messages.length > 0 ? messages.join("\n").trim() : sawJson ? "" : trimmed,
    ...(usage ? { usage } : {}),
    ...(sawJson ? { sawJson: true } : {}),
    ...(hasError ? { hasError: true } : {}),
    ...(collectedErrors.length > 0 ? { errorText: collectedErrors.join("\n") } : {}),
  };
}

function codexEffortForVariant(variant: RunRequest["target"]["variant"]): string | undefined {
  if (!variant) return undefined;
  return variant === "max" ? "xhigh" : variant;
}

export function buildCodexExecArgs(
  binary: string,
  req: Pick<RunRequest, "prompt" | "cwd" | "target" | "readOnly" | "mcpServers" | "attachments">,
): string[] {
  const args = [binary, "exec", "--json", "-C", req.cwd];

  if (req.target.model) {
    args.push("-m", req.target.model);
  }
  const effort = codexEffortForVariant(req.target.variant);
  if (effort) {
    args.push("-c", `model_reasoning_effort="${effort}"`);
  }
  if (req.readOnly) {
    args.push("-s", "read-only");
  }

  for (const att of req.attachments ?? []) {
    if (isCodexNativeImage(att)) {
      args.push("-i", att.path);
    }
  }
  // Codex's `--add-dir` grants writable access in workspace-write mode, so only pass it
  // in read-only mode (`-s read-only`) to never break worktree write isolation.
  if (req.readOnly) {
    for (const dir of collectExternalAttachmentDirs(req.attachments, req.cwd)) {
      args.push("--add-dir", dir);
    }
  }

  const bridgeServers = (req.mcpServers ?? []).filter(
    (s) => s.portable && !s.excluded && s.name !== "agent-mesh" && s.source !== "codex",
  );
  for (const s of bridgeServers) {
    const safeName = s.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!safeName) continue;
    if (s.transport === "stdio" && s.command) {
      args.push("-c", `mcp_servers.${safeName}.command=${JSON.stringify(s.command)}`);
      args.push("-c", `mcp_servers.${safeName}.args=${JSON.stringify(s.args ?? [])}`);
      if (s.env) {
        for (const [k, v] of Object.entries(s.env)) {
          if (/^[A-Za-z0-9_]+$/.test(k)) {
            args.push("-c", `mcp_servers.${safeName}.env.${k}=${JSON.stringify(v)}`);
          }
        }
      }
    } else if (s.transport === "remote" && s.url && !s.headers) {
      args.push("-c", `mcp_servers.${safeName}.url=${JSON.stringify(s.url)}`);
    }
  }

  args.push(appendAttachmentsToPrompt(req.prompt, req.attachments));
  return args;
}

export async function runCodex(req: RunRequest): Promise<RunResult> {
  const binary = resolveBinary("codex");
  if (!binary) {
    return {
      ok: false,
      runner: "codex",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: "",
      durationMs: 0,
      exitCode: 127,
      rateLimited: false,
      errorKind: "not_installed",
      error: "codex CLI is not installed or not found in PATH.",
    };
  }

  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 900_000;
  const args = buildCodexExecArgs(binary, req);

  try {
    const res = await runSubprocess(args, {
      cwd: req.cwd,
      timeoutMs,
      ...(req.startupTimeoutMs ? { startupTimeoutMs: req.startupTimeoutMs } : {}),
      ...(req.inactivityTimeoutMs ? { inactivityTimeoutMs: req.inactivityTimeoutMs } : {}),
      ...(req.maxTimeoutMs ? { maxTimeoutMs: req.maxTimeoutMs } : {}),
      detectEarlyAbort: (stream, chunk, recent) =>
        detectCliEarlyAbort("codex", stream, chunk, recent),
      ...(req.onOutputChunk
        ? {
            onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
            onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
          }
        : {}),
    });
    const parsed = parseCodexJsonOutput(res.stdout);
    const stdout = parsed.text;
    const stderr = res.stderr.trim();
    // Keep the actionable failure visible in the monitor's truncated fallback reason.
    const combinedErrors = [parsed.errorText ?? "", res.earlyAbort?.reason ?? "", stderr]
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
          runner: "codex",
          timedOut: res.timedOut,
          exitCode: res.exitCode,
          hasExplicitError: Boolean(parsed.hasError || parsed.errorText),
          errorText: combinedErrors,
          outputText: stdout,
          structuredOutput: Boolean(parsed.sawJson),
        });

    const hardMaxTimeoutMs =
      req.maxTimeoutMs ??
      (req.inactivityTimeoutMs && req.inactivityTimeoutMs > 0
        ? Math.max(timeoutMs, timeoutMs * 3)
        : timeoutMs);
    const timedOutAfterMs =
      res.durationMs > timeoutMs && hardMaxTimeoutMs > timeoutMs
        ? Math.round(res.durationMs)
        : timeoutMs;
    const error = res.earlyAbort
      ? combinedErrors || res.earlyAbort.reason
      : res.timedOut
        ? res.stallKind === "startup"
          ? `codex produced no output within ${Math.round((req.startupTimeoutMs ?? timeoutMs) / 1000)}s (startup stall)`
          : res.stallKind === "inactivity"
            ? `codex stalled with no output for ${Math.round((req.inactivityTimeoutMs ?? timeoutMs) / 1000)}s`
            : `codex exec timed out after ${timedOutAfterMs}ms`
        : !classified.ok
          ? combinedErrors || stdout || `codex exec exited with code ${res.exitCode}`
          : undefined;

    return {
      ok: classified.ok,
      runner: "codex",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: stdout || stderr,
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
      runner: "codex",
      timedOut: false,
      exitCode: 1,
      hasExplicitError: true,
      errorText: message,
      outputText: "",
    });
    return {
      ok: false,
      runner: "codex",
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
