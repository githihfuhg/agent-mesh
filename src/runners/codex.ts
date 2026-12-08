import { resolveBinary } from "../providers.ts";
import type { RunRequest, RunResult } from "../types.ts";
import { classifyRunResult, runSubprocess } from "./shared.ts";

function codexEffortForVariant(variant: RunRequest["target"]["variant"]): string | undefined {
  if (!variant) return undefined;
  return variant === "max" ? "xhigh" : variant;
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

  const timeoutMs = req.timeoutMs ?? req.target.timeoutMs ?? 240_000;
  const args = [binary, "exec", "-C", req.cwd];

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

  args.push(req.prompt);

  try {
    const res = await runSubprocess(args, { cwd: req.cwd, timeoutMs });
    const stdout = res.stdout.trim();
    const stderr = res.stderr.trim();
    const classified = classifyRunResult({
      runner: "codex",
      timedOut: res.timedOut,
      exitCode: res.exitCode,
      diagnosticText: `${stderr}\n${stdout}`,
    });

    const error = res.timedOut
      ? `codex exec timed out after ${timeoutMs}ms`
      : !classified.ok
        ? stderr || stdout || `codex exec exited with code ${res.exitCode}`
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
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const classified = classifyRunResult({
      runner: "codex",
      timedOut: false,
      exitCode: 1,
      hasExplicitError: true,
      diagnosticText: message,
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
