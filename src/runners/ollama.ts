import { authFixCommandFor, isRateLimitError } from "../quota.ts";
import type { RunRequest, RunResult } from "../types.ts";

export async function runOllama(req: RunRequest): Promise<RunResult> {
  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 120_000;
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
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: req.prompt }],
        stream: false,
      }),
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

    const parsed = JSON.parse(rawText) as {
      message?: { content?: string };
      prompt_eval_count?: number;
      eval_count?: number;
    };

    const output = parsed.message?.content ?? "";
    const usage =
      typeof parsed.prompt_eval_count === "number" || typeof parsed.eval_count === "number"
        ? {
            ...(typeof parsed.prompt_eval_count === "number"
              ? { inputTokens: parsed.prompt_eval_count }
              : {}),
            ...(typeof parsed.eval_count === "number"
              ? { outputTokens: parsed.eval_count }
              : {}),
          }
        : undefined;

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
