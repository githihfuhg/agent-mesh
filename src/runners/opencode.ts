import { appendAttachmentsToPrompt } from "../attachments.ts";
import { resolveBinary, resolveOpenCodeGoogleModel } from "../providers.ts";
import type { RunRequest, RunResult, RunUsage } from "../types.ts";
import { classifyRunResult, runSubprocess } from "./shared.ts";

export interface ParsedOpenCodeEvents {
  text: string;
  events: unknown[];
  usage?: RunUsage;
  errorText?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => {
      const rec = asRecord(item);
      if (!rec) return "";
      if (rec.type === "text" && typeof rec.text === "string") return rec.text;
      return "";
    })
    .filter(Boolean)
    .join("");
}

export function parseOpenCodeJsonEvents(stdout: string): ParsedOpenCodeEvents {
  const events: unknown[] = [];
  const textChunks: string[] = [];
  const errorChunks: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cacheReadTokens = 0;
  let costUsd = 0;
  let sawUsage = false;
  let sawCost = false;

  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }

    events.push(parsed);
    const ev = asRecord(parsed);
    if (!ev) continue;

    const part = asRecord(ev.part);
    const message = asRecord(ev.message);

    if (ev.type === "error") {
      const errObj = asRecord(ev.error);
      const errData = asRecord(errObj?.data);
      const errMsg =
        (typeof errData?.message === "string" && errData.message) ||
        (typeof errObj?.message === "string" && errObj.message) ||
        (typeof ev.message === "string" && ev.message) ||
        (typeof ev.error === "string" && ev.error) ||
        JSON.stringify(ev.error ?? ev);
      errorChunks.push(errMsg);
    }

    if (ev.type === "text" && typeof part?.text === "string") {
      textChunks.push(part.text);
    } else if (typeof ev.text === "string" && ev.type !== "tool_use" && ev.type !== "tool_result") {
      textChunks.push(ev.text);
    } else if (typeof ev.delta === "string") {
      textChunks.push(ev.delta);
    } else if (message?.content !== undefined) {
      const extracted = extractTextFromContent(message.content);
      if (extracted) textChunks.push(extracted);
    } else if (ev.content !== undefined) {
      const extracted = extractTextFromContent(ev.content);
      if (extracted) textChunks.push(extracted);
    }

    const tokens = asRecord(part?.tokens) ?? asRecord(ev.tokens) ?? asRecord(ev.usage);
    if (tokens) {
      const inp =
        typeof tokens.input === "number"
          ? tokens.input
          : typeof tokens.input_tokens === "number"
            ? tokens.input_tokens
            : typeof tokens.inputTokens === "number"
              ? tokens.inputTokens
              : undefined;
      const out =
        typeof tokens.output === "number"
          ? tokens.output
          : typeof tokens.output_tokens === "number"
            ? tokens.output_tokens
            : typeof tokens.outputTokens === "number"
              ? tokens.outputTokens
              : undefined;
      const reasoning =
        typeof tokens.reasoning === "number"
          ? tokens.reasoning
          : typeof tokens.reasoning_tokens === "number"
            ? tokens.reasoning_tokens
            : typeof tokens.reasoningTokens === "number"
              ? tokens.reasoningTokens
              : undefined;
      const cacheObj = asRecord(tokens.cache);
      const cacheRead =
        typeof cacheObj?.read === "number"
          ? cacheObj.read
          : typeof tokens.cache_read_tokens === "number"
            ? tokens.cache_read_tokens
            : typeof tokens.cacheReadTokens === "number"
              ? tokens.cacheReadTokens
              : undefined;
      if (inp !== undefined) {
        inputTokens += inp;
        sawUsage = true;
      }
      if (out !== undefined) {
        outputTokens += out;
        sawUsage = true;
      }
      if (reasoning !== undefined) {
        reasoningTokens += reasoning;
        sawUsage = true;
      }
      if (cacheRead !== undefined) {
        cacheReadTokens += cacheRead;
        sawUsage = true;
      }
    }

    const rawCost =
      typeof part?.cost === "number" ? part.cost : typeof ev.cost === "number" ? ev.cost : undefined;
    if (rawCost !== undefined) {
      costUsd += rawCost;
      sawCost = true;
    }
  }

  const text =
    textChunks.length > 0
      ? textChunks.join("").trim()
      : events.length === 0
        ? stdout.trim()
        : "";

  const totalTokens = inputTokens + outputTokens + reasoningTokens + cacheReadTokens;
  const usage: RunUsage | undefined =
    sawUsage || sawCost
      ? {
          ...(sawUsage
            ? {
                inputTokens,
                outputTokens,
                ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
                ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
                ...(totalTokens > 0 ? { totalTokens } : {}),
              }
            : {}),
          ...(sawCost ? { costUsd } : {}),
        }
      : undefined;

  return {
    text,
    events,
    ...(usage ? { usage } : {}),
    ...(errorChunks.length > 0 ? { errorText: errorChunks.join("\n") } : {}),
  };
}

export async function listOpenCodeModels(
  timeoutMs: number = 15_000,
): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const binary = resolveBinary("opencode");
  if (!binary) {
    return { ok: false, models: [], error: "opencode binary not found in PATH" };
  }
  try {
    const res = await runSubprocess([binary, "models"], {
      cwd: process.cwd(),
      timeoutMs,
    });
    if (res.exitCode !== 0) {
      return {
        ok: false,
        models: [],
        error: res.stderr.trim() || res.stdout.trim() || `opencode models exited with ${res.exitCode}`,
      };
    }

    const models = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[a-z0-9._-]+\/[a-z0-9._:/-]+$/i.test(line));

    return { ok: true, models };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, models: [], error: message };
  }
}

export function buildOpenCodeRunArgs(
  binary: string,
  req: Pick<RunRequest, "prompt" | "target" | "attachments">,
  includeVariant: boolean = true,
): string[] {
  const args = [binary, "run", "--format", "json", "--archived"];

  if (req.target.model) {
    const modelArg =
      includeVariant && req.target.variant && !req.target.model.includes("#")
        ? `${req.target.model}#${req.target.variant}`
        : req.target.model;
    args.push("--model", modelArg);
  }
  if (req.target.agent) {
    args.push("--agent", req.target.agent);
  }
  for (const att of req.attachments ?? []) {
    args.push("-f", att.path);
  }
  const finalPrompt = appendAttachmentsToPrompt(req.prompt, req.attachments);
  args.push("--", finalPrompt);
  return args;
}

export async function runOpenCode(req: RunRequest): Promise<RunResult> {
  const binary = resolveBinary("opencode");
  if (!binary) {
    return {
      ok: false,
      runner: "opencode",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: "",
      durationMs: 0,
      exitCode: 127,
      rateLimited: false,
      errorKind: "not_installed",
      error: "opencode CLI is not installed or not found in PATH.",
    };
  }

  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 900_000;
  const args = buildOpenCodeRunArgs(binary, req, true);

  const bridgeServers = (req.mcpServers ?? []).filter(
    (s) => s.portable && !s.excluded && s.name !== "agent-mesh" && s.source !== "opencode",
  );
  let envOverlay: Record<string, string | undefined> | undefined;
  if (bridgeServers.length > 0) {
    const mcpMap: Record<string, unknown> = {};
    for (const s of bridgeServers) {
      if (s.transport === "stdio" && s.command) {
        mcpMap[s.name] = {
          type: "local",
          command: [s.command, ...(s.args ?? [])],
          enabled: true,
          ...(s.env ? { environment: s.env } : {}),
        };
      } else if (s.transport === "remote" && s.url) {
        mcpMap[s.name] = {
          type: "remote",
          url: s.url,
          enabled: true,
          ...(s.headers ? { headers: s.headers } : {}),
        };
      }
    }
    if (Object.keys(mcpMap).length > 0) {
      let existingOverlay: Record<string, unknown> = {};
      if (process.env.OPENCODE_CONFIG_CONTENT) {
        try {
          existingOverlay = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) as Record<
            string,
            unknown
          >;
        } catch {
          existingOverlay = {};
        }
      }
      const prevMcp =
        existingOverlay.mcp && typeof existingOverlay.mcp === "object"
          ? (existingOverlay.mcp as Record<string, unknown>)
          : {};
      envOverlay = {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...existingOverlay,
          mcp: { ...mcpMap, ...prevMcp },
        }),
      };
    }
  }

  try {
    let res = await runSubprocess(args, {
      cwd: req.cwd,
      timeoutMs,
      ...(envOverlay ? { env: envOverlay } : {}),
      ...(req.onOutputChunk
        ? {
            onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
            onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
          }
        : {}),
    });
    let parsed = parseOpenCodeJsonEvents(res.stdout);
    let combinedErrors = [res.stderr.trim(), parsed.errorText ?? ""].filter(Boolean).join("\n");

    // Some OpenCode models reject specific #variant suffixes (e.g. "Variant unavailable for ...").
    // Retry once without the variant suffix so the request falls back to the model's default effort.
    if (
      res.exitCode !== 0 &&
      !res.timedOut &&
      req.target.variant &&
      req.target.model &&
      /variant unavailable/i.test(combinedErrors)
    ) {
      const retryArgs = buildOpenCodeRunArgs(binary, req, false);
      const remainingTimeout = Math.max(5_000, timeoutMs - res.durationMs);
      const retryRes = await runSubprocess(retryArgs, {
        cwd: req.cwd,
        timeoutMs: remainingTimeout,
        ...(envOverlay ? { env: envOverlay } : {}),
        ...(req.onOutputChunk
          ? {
              onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
              onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
            }
          : {}),
      });
      res = {
        ...retryRes,
        durationMs: res.durationMs + retryRes.durationMs,
      };
      parsed = parseOpenCodeJsonEvents(res.stdout);
      combinedErrors = [res.stderr.trim(), parsed.errorText ?? ""].filter(Boolean).join("\n");
    }

    // If a Google AI Ultra model uses `google/...` while OpenCode exposes another prefix
    // (e.g. `google-ultra/...`), auto-discover the live prefix and retry once.
    if (
      res.exitCode !== 0 &&
      !res.timedOut &&
      req.target.model &&
      /^google(?:-[a-z0-9_-]+)?\//i.test(req.target.model) &&
      /(?:provider|model)\s+not\s+found|unknown\s+provider/i.test(combinedErrors)
    ) {
      const discovered = await listOpenCodeModels(8_000);
      const resolvedModel = discovered.ok
        ? resolveOpenCodeGoogleModel(req.target.model, discovered.models)
        : undefined;
      if (resolvedModel && resolvedModel !== req.target.model) {
        const retryArgs = buildOpenCodeRunArgs(
          binary,
          {
            prompt: req.prompt,
            target: { ...req.target, model: resolvedModel },
            ...(req.attachments ? { attachments: req.attachments } : {}),
          },
          true,
        );
        const remainingTimeout = Math.max(5_000, timeoutMs - res.durationMs);
        const retryRes = await runSubprocess(retryArgs, {
          cwd: req.cwd,
          timeoutMs: remainingTimeout,
          ...(envOverlay ? { env: envOverlay } : {}),
          ...(req.onOutputChunk
            ? {
                onStdoutChunk: (chunk) => req.onOutputChunk?.(chunk, "stdout"),
                onStderrChunk: (chunk) => req.onOutputChunk?.(chunk, "stderr"),
              }
            : {}),
        });
        res = {
          ...retryRes,
          durationMs: res.durationMs + retryRes.durationMs,
        };
        parsed = parseOpenCodeJsonEvents(res.stdout);
        combinedErrors = [res.stderr.trim(), parsed.errorText ?? ""].filter(Boolean).join("\n");
      }
    }

    const classified = classifyRunResult({
      runner: "opencode",
      timedOut: res.timedOut,
      exitCode: res.exitCode,
      hasExplicitError: Boolean(parsed.errorText),
      diagnosticText: `${combinedErrors}\n${parsed.text}`,
    });

    const error = res.timedOut
      ? `opencode run timed out after ${timeoutMs}ms`
      : !classified.ok
        ? combinedErrors || `opencode run failed with exit code ${res.exitCode}`
        : undefined;

    return {
      ok: classified.ok,
      runner: "opencode",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
      output: parsed.text || combinedErrors,
      rawEvents: parsed.events,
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
      runner: "opencode",
      timedOut: false,
      exitCode: 1,
      hasExplicitError: true,
      diagnosticText: message,
    });
    return {
      ok: false,
      runner: "opencode",
      ...(req.target.model ? { model: req.target.model } : {}),
      ...(req.target.variant ? { variant: req.target.variant } : {}),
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
