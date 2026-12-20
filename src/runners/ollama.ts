import {
  appendAttachmentsToPrompt,
  DEFAULT_MAX_TOTAL_IMAGE_BYTES,
  readImageBase64,
} from "../attachments.ts";
import { authFixCommandFor, isRateLimitError } from "../quota.ts";
import type { RunRequest, RunResult, RunUsage } from "../types.ts";

export function buildOllamaChatPayload(
  req: Pick<RunRequest, "prompt" | "cwd" | "target" | "attachments">,
): {
  model: string;
  messages: Array<{ role: "user"; content: string; images?: string[] }>;
  stream: false;
} {
  let remainingImageBudget = DEFAULT_MAX_TOTAL_IMAGE_BYTES;
  const images: string[] = [];
  for (const att of req.attachments ?? []) {
    if (att.kind !== "image" || remainingImageBudget <= 0) continue;
    const b64 = readImageBase64(att, Math.min(10 * 1024 * 1024, remainingImageBudget));
    if (b64) {
      images.push(b64);
      remainingImageBudget -= Math.ceil((b64.length * 3) / 4);
    }
  }
  const content = appendAttachmentsToPrompt(req.prompt, req.attachments, {
    inlineTextFiles: true,
  });
  return {
    model: req.target.model ?? "",
    messages: [
      {
        role: "user",
        content,
        ...(images.length > 0 ? { images } : {}),
      },
    ],
    stream: false,
  };
}

export function parseOllamaChatResponse(rawText: string): {
  output: string;
  usage?: RunUsage;
} {
  const parsed = JSON.parse(rawText) as {
    message?: { content?: string };
    prompt_eval_count?: number;
    prompt_eval_cached_count?: number;
    eval_count?: number;
    eval_duration?: number;
  };

  const output = parsed.message?.content ?? "";
  const inputTokens =
    typeof parsed.prompt_eval_count === "number" &&
    Number.isFinite(parsed.prompt_eval_count) &&
    parsed.prompt_eval_count >= 0
      ? parsed.prompt_eval_count
      : undefined;
  const cacheReadTokens =
    typeof parsed.prompt_eval_cached_count === "number" &&
    Number.isFinite(parsed.prompt_eval_cached_count) &&
    parsed.prompt_eval_cached_count >= 0
      ? parsed.prompt_eval_cached_count
      : undefined;
  const outputTokens =
    typeof parsed.eval_count === "number" &&
    Number.isFinite(parsed.eval_count) &&
    parsed.eval_count >= 0
      ? parsed.eval_count
      : undefined;
  const totalTokens =
    inputTokens !== undefined || outputTokens !== undefined
      ? (inputTokens ?? 0) + (outputTokens ?? 0)
      : undefined;
  const generationMs =
    outputTokens !== undefined &&
    outputTokens > 0 &&
    typeof parsed.eval_duration === "number" &&
    Number.isFinite(parsed.eval_duration) &&
    parsed.eval_duration > 0
      ? Math.max(1, Math.round(parsed.eval_duration / 1e6))
      : undefined;
  const usage: RunUsage | undefined =
    inputTokens !== undefined || outputTokens !== undefined
      ? {
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(cacheReadTokens !== undefined && cacheReadTokens > 0 ? { cacheReadTokens } : {}),
          ...(totalTokens !== undefined && totalTokens > 0 ? { totalTokens } : {}),
          ...(generationMs !== undefined ? { generationMs } : {}),
        }
      : undefined;

  return { output, ...(usage ? { usage } : {}) };
}

export async function runOllama(req: RunRequest): Promise<RunResult> {
  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 900_000;
  const model = req.target.model;
  if (!model) {
    return {
      ok: false,
      runner: "ollama",
      output: "",
      durationMs: 0,
      exitCode: 1,
      rateLimited: false,
      errorKind: "execution_error",
      error: "Ollama runner requires a model name (e.g. qwen3:8b).",
    };
  }

  const startedAt = Date.now();
  try {
    const resp = await fetch("http://127.0.0.1:11434/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildOllamaChatPayload(req)),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const durationMs = Date.now() - startedAt;
    const rawText = await resp.text();

    if (!resp.ok) {
      const rateLimited = isRateLimitError(rawText) || resp.status === 429;
      return {
        ok: false,
        runner: "ollama",
        model,
        output: rawText,
        durationMs,
        exitCode: 1,
        rateLimited,
        errorKind: rateLimited ? "rate_limited" : "execution_error",
        error: `Ollama HTTP ${resp.status}: ${rawText.slice(0, 300)}`,
      };
    }

    const { output, usage } = parseOllamaChatResponse(rawText);

    return {
      ok: true,
      runner: "ollama",
      model,
      output,
      durationMs,
      exitCode: 0,
      rateLimited: false,
      errorKind: "none",
      ...(usage ? { usage } : {}),
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    const message = error instanceof Error ? error.message : String(error);
    const timedOut = /timeout|aborted/i.test(message);
    return {
      ok: false,
      runner: "ollama",
      model,
      output: "",
      durationMs,
      exitCode: 1,
      rateLimited: false,
      errorKind: timedOut ? "timeout" : "not_installed",
      authFixCommand: authFixCommandFor("ollama"),
      error: `Ollama request failed: ${message}`,
    };
  }
}
