import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadProfiles, RunnerKindSchema, VariantLevelSchema } from "../config.ts";
import { isCoolingDown, loadQuotaState } from "../quota.ts";
import { executeWithFallback } from "../runners/index.ts";
import { listOpenCodeModels } from "../runners/opencode.ts";
import {
  createIsolatedWorktree,
  inspectWorktreeDiff,
  removeIsolatedWorktree,
} from "../worktree.ts";

let modelCache: { at: number; ok: boolean; models: string[]; error?: string } | null = null;
const MODEL_CACHE_TTL_MS = 60_000;

async function getCachedOpenCodeModels(refresh: boolean) {
  const now = Date.now();
  if (!refresh && modelCache && now - modelCache.at < MODEL_CACHE_TTL_MS) {
    return { ...modelCache, cached: true };
  }
  const fetched = await listOpenCodeModels();
  modelCache = { at: now, ...fetched };
  return { ...modelCache, cached: false };
}

export function buildResearchPrompt(query: string, paths?: string[]): string {
  const scope =
    paths && paths.length > 0 ? `\nFocus paths:\n${paths.map((p) => `- ${p}`).join("\n")}` : "";
  return [
    "You are a read-only codebase research subagent.",
    "Do NOT edit, create, or delete any files.",
    "Return only concise, factual findings with exact `path:line` citations and short code identifiers.",
    "Skip filler, preamble, and general advice.",
    scope,
    `\nResearch query:\n${query}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function errorResponse(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function createAgentMeshServer(): McpServer {
  const server = new McpServer({
    name: "agent-mesh",
    version: "0.1.0",
  });

  server.registerTool(
    "mesh_list_models",
    {
      description:
        "List configured agent-mesh roles, active rate-limit cooldowns, and available OpenCode models.",
      inputSchema: {
        refresh: z.boolean().optional().describe("Bypass 60s OpenCode models cache."),
      },
    },
    async ({ refresh }) => {
      try {
        const { config, source } = loadProfiles();
        const quota = loadQuotaState();
        const now = Date.now();
        const activeCooldowns = Object.values(quota).filter((entry) => isCoolingDown(entry, now));
        const opencodeModels = await getCachedOpenCodeModels(Boolean(refresh));

        const payload = {
          profilesSource: source,
          defaultTimeoutMs: config.defaultTimeoutMs,
          roles: config.roles,
          activeCooldowns,
          opencodeModels: {
            ok: opencodeModels.ok,
            cached: opencodeModels.cached,
            count: opencodeModels.models.length,
            models: opencodeModels.models,
            ...(opencodeModels.error ? { error: opencodeModels.error } : {}),
          },
        };

        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_research",
    {
      description:
        "Run read-only codebase research using the configured research role (or an explicit OpenCode/Claude/Codex model and variant) and return concise findings with file:line citations.",
      inputSchema: {
        query: z.string().min(1).describe("What to find or analyze in the repository."),
        cwd: z.string().min(1).describe("Absolute path to the working directory/repository."),
        paths: z.array(z.string()).optional().describe("Optional relative paths or files to prioritize."),
        role: z.string().optional().describe('Role name from profiles.json (default: "research").'),
        runner: RunnerKindSchema.optional().describe("Optional runner override (opencode | claude | codex)."),
        model: z.string().optional().describe("Optional model id override (e.g. opencode/deepseek-v4.1-flash-free)."),
        variant: VariantLevelSchema.optional().describe("Optional reasoning variant (low | medium | high | max)."),
      },
    },
    async ({ query, cwd, paths, role, runner, model, variant }) => {
      try {
        const { config } = loadProfiles();
        const targetRole = role ?? "research";
        const execResult = await executeWithFallback({
          op: "research",
          role: targetRole,
          prompt: buildResearchPrompt(query, paths),
          cwd,
          readOnly: true,
          override: {
            ...(runner ? { runner } : {}),
            ...(model ? { model } : {}),
            ...(variant ? { variant } : {}),
          },
          config,
        });

        const { result, fallbackUsed, attempts } = execResult;
        const meta = [
          `runner=${result.runner}`,
          result.model ? `model=${result.model}` : null,
          result.variant ? `variant=${result.variant}` : null,
          `durationMs=${result.durationMs}`,
          `fallbackUsed=${fallbackUsed}`,
          `attempts=${attempts.length}`,
        ]
          .filter(Boolean)
          .join(" | ");

        if (!result.ok) {
          return errorResponse(
            `[agent-mesh research failed] ${meta}\nError: ${result.error ?? "unknown error"}\n\n${result.output}`,
          );
        }

        return {
          content: [
            {
              type: "text",
              text: `[agent-mesh research] ${meta}\n\n${result.output}`,
            },
          ],
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_delegate",
    {
      description:
        "Delegate a coding, review, or verification task to a configured role or specific model/runner, optionally inside an isolated git worktree.",
      inputSchema: {
        task: z.string().min(1).describe("Task specification, acceptance criteria, and test instructions."),
        cwd: z.string().min(1).describe("Absolute path to the target repository or working directory."),
        role: z
          .string()
          .optional()
          .describe('Role name from profiles.json (default: "coder_routine"; use "checker" for review/audit).'),
        runner: RunnerKindSchema.optional().describe("Optional runner override (opencode | claude | codex)."),
        model: z.string().optional().describe("Optional model id override."),
        variant: VariantLevelSchema.optional().describe("Optional reasoning variant (low | medium | high | max)."),
        worktree: z
          .boolean()
          .optional()
          .describe("Run inside an isolated git worktree branch under ~/.agent-mesh/worktrees."),
        keepWorktree: z
          .boolean()
          .optional()
          .describe("Keep the isolated worktree even if no git changes were produced."),
      },
    },
    async ({ task, cwd, role, runner, model, variant, worktree, keepWorktree }) => {
      let wtInfo: Awaited<ReturnType<typeof createIsolatedWorktree>> | null = null;
      try {
        const { config } = loadProfiles();
        const targetRole = role ?? "coder_routine";
        let execCwd = cwd;

        if (worktree) {
          wtInfo = await createIsolatedWorktree(cwd, task.slice(0, 48));
          execCwd = wtInfo.worktreePath;
        }

        const execResult = await executeWithFallback({
          op: "delegate",
          role: targetRole,
          prompt: task,
          cwd: execCwd,
          override: {
            ...(runner ? { runner } : {}),
            ...(model ? { model } : {}),
            ...(variant ? { variant } : {}),
          },
          config,
        });

        let worktreeSummary:
          | {
              worktreePath: string;
              branch: string;
              hasChanges: boolean;
              statusShort: string;
              diffStat: string;
              cleanedUp: boolean;
            }
          | undefined;

        if (wtInfo) {
          const diff = await inspectWorktreeDiff(wtInfo.worktreePath);
          let cleanedUp = false;
          if (!diff.hasChanges && !keepWorktree) {
            await removeIsolatedWorktree(wtInfo.repoRoot, wtInfo.worktreePath, wtInfo.branch, true);
            cleanedUp = true;
          }
          worktreeSummary = {
            worktreePath: wtInfo.worktreePath,
            branch: wtInfo.branch,
            hasChanges: diff.hasChanges,
            statusShort: diff.statusShort,
            diffStat: diff.diffStat,
            cleanedUp,
          };
        }

        const { result, fallbackUsed, attempts } = execResult;
        const summary = {
          ok: result.ok,
          role: targetRole,
          runner: result.runner,
          ...(result.model ? { model: result.model } : {}),
          ...(result.variant ? { variant: result.variant } : {}),
          durationMs: result.durationMs,
          fallbackUsed,
          attempts: attempts.length,
          ...(result.usage ? { usage: result.usage } : {}),
          ...(worktreeSummary ? { worktree: worktreeSummary } : {}),
          ...(result.error ? { error: result.error } : {}),
          output: result.output,
        };

        return {
          ...(result.ok ? {} : { isError: true }),
          content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
        };
      } catch (error) {
        if (wtInfo) {
          await removeIsolatedWorktree(wtInfo.repoRoot, wtInfo.worktreePath, wtInfo.branch, true).catch(
            () => undefined,
          );
        }
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  return server;
}

async function main() {
  const server = createAgentMeshServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[agent-mesh-mcp] listening on stdio");
}

if (import.meta.main) {
  main().catch((error) => {
    console.error("[agent-mesh-mcp] fatal error:", error);
    process.exit(1);
  });
}
