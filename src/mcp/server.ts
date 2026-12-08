import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  loadProfiles,
  resolveInheritanceConfig,
  resolveRouterConfig,
  resolveWorktreeConfig,
  RunnerKindSchema,
  VariantLevelSchema,
} from "../config.ts";
import { captureContextSnapshot } from "../context.ts";
import { discoverProviders } from "../providers.ts";
import { isCoolingDown, loadQuotaState } from "../quota.ts";
import { executeWithFallback } from "../runners/index.ts";
import type { ProviderStatus } from "../types.ts";
import {
  createIsolatedWorktree,
  finalizeIsolatedWorktree,
  listManagedWorktrees,
  pruneManagedWorktrees,
  removeIsolatedWorktree,
} from "../worktree.ts";

let providerCache: { at: number; providers: ProviderStatus[] } | null = null;
const PROVIDER_CACHE_TTL_MS = 60_000;

async function getCachedProviders(refresh: boolean): Promise<{
  providers: ProviderStatus[];
  cached: boolean;
}> {
  const now = Date.now();
  if (!refresh && providerCache && now - providerCache.at < PROVIDER_CACHE_TTL_MS) {
    return { providers: providerCache.providers, cached: true };
  }
  const providers = await discoverProviders();
  providerCache = { at: now, providers };
  return { providers, cached: false };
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
    version: "0.2.0",
  });

  server.registerTool(
    "mesh_list_models",
    {
      description:
        "List configured agent-mesh roles, complexity + UI router config, inheritance policy, discovered skills & MCP portability, worktrees, active cooldowns/auth errors, and discovered providers/models.",
      inputSchema: {
        refresh: z.boolean().optional().describe("Bypass 60s provider discovery cache."),
        cwd: z.string().optional().describe("Optional working directory for workspace skill/MCP inspection."),
      },
    },
    async ({ refresh, cwd }) => {
      try {
        const { config, source } = loadProfiles();
        const quota = loadQuotaState();
        const now = Date.now();
        const activeCooldowns = Object.values(quota).filter((entry) => isCoolingDown(entry, now));
        const authErrors = Object.values(quota).filter((entry) => entry.authError);
        const { providers, cached } = await getCachedProviders(Boolean(refresh));
        const inheritance = resolveInheritanceConfig(config);
        const worktreePolicy = resolveWorktreeConfig(config);
        const context = captureContextSnapshot({ cwd, inheritance });
        const worktrees = listManagedWorktrees();

        const payload = {
          profilesSource: source,
          defaultTimeoutMs: config.defaultTimeoutMs,
          roles: config.roles,
          router: resolveRouterConfig(config),
          inheritance,
          worktreePolicy,
          context: {
            skillCount: context.skills.length,
            skills: context.skills.map((s) => ({
              name: s.name,
              source: s.source,
              description: s.description,
            })),
            mcpServers: context.mcpServers,
            projectRules: context.projectRules.map((r) => r.label),
          },
          worktrees: {
            count: worktrees.length,
            entries: worktrees,
          },
          activeCooldowns,
          authErrors,
          cached,
          providers: providers.map((p) => ({
            runner: p.runner,
            installed: p.installed,
            authenticated: p.authenticated,
            authStatus: p.authStatus,
            authDetail: p.authDetail,
            ...(p.fixCommand ? { fixCommand: p.fixCommand } : {}),
            modelCount: p.models.length,
            models: p.models,
          })),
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
        "Run read-only codebase research using the configured research role (or an explicit OpenCode/Codex/Antigravity/Claude/Ollama model and variant) and return concise findings with file:line citations.",
      inputSchema: {
        query: z.string().min(1).describe("What to find or analyze in the repository."),
        cwd: z.string().min(1).describe("Absolute path to the working directory/repository."),
        paths: z.array(z.string()).optional().describe("Optional relative paths or files to prioritize."),
        role: z.string().optional().describe('Role name from profiles.json (default: "research").'),
        runner: RunnerKindSchema.optional().describe("Optional runner override (opencode | codex | antigravity | claude | ollama)."),
        model: z.string().optional().describe("Optional model id override (e.g. opencode/deepseek-v4.1-flash-free)."),
        variant: VariantLevelSchema.optional().describe("Optional reasoning variant (low | medium | high | max)."),
        skills: z.array(z.string()).optional().describe("Optional skill names to inline from host skills."),
        inheritContext: z.boolean().optional().describe("Inherit host skills, project rules, and portable MCP servers (default: config inheritance.enabled)."),
      },
    },
    async ({ query, cwd, paths, role, runner, model, variant, skills, inheritContext }) => {
      try {
        const { config } = loadProfiles();
        const targetRole = role ?? "research";
        const execResult = await executeWithFallback({
          op: "research",
          role: targetRole,
          prompt: buildResearchPrompt(query, paths),
          cwd,
          readOnly: true,
          skills,
          inheritContext,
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
          const authHint = result.authFixCommand ? `\nFix: ${result.authFixCommand}` : "";
          return errorResponse(
            `[agent-mesh research failed] ${meta}\nError (${result.errorKind ?? "error"}): ${result.error ?? "unknown error"}${authHint}\n\n${result.output}`,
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
        "Delegate a coding, UI/design, review, or verification task to a configured role (e.g. coder_routine, ui_design, checker, auto), with complexity + UI routing, inherited host skills/MCP, and automatic worktree cleanup.",
      inputSchema: {
        task: z.string().min(1).describe("Task specification, acceptance criteria, and test instructions."),
        cwd: z.string().min(1).describe("Absolute path to the target repository or working directory."),
        role: z
          .string()
          .optional()
          .describe('Role name from profiles.json (default: "coder_routine"; use "ui_design" for frontend/UI, "checker" for review/audit, or "auto" for router classification).'),
        autoRoute: z
          .boolean()
          .optional()
          .describe("Use the configured complexity + UI judge to select model and variant automatically when no explicit model override is given."),
        runner: RunnerKindSchema.optional().describe("Optional runner override (opencode | codex | antigravity | claude | ollama)."),
        model: z.string().optional().describe("Optional model id override."),
        variant: VariantLevelSchema.optional().describe("Optional reasoning variant (low | medium | high | max)."),
        skills: z.array(z.string()).optional().describe("Optional host skill names to inline into the worker prompt."),
        inheritContext: z.boolean().optional().describe("Inherit host skills, project rules, and portable MCP servers (default: config inheritance.enabled)."),
        worktree: z
          .boolean()
          .optional()
          .describe("Run inside an isolated git worktree branch under ~/.agent-mesh/worktrees; commits changes to the branch and removes the worktree directory automatically on finish."),
        keepWorktree: z
          .boolean()
          .optional()
          .describe("Keep the checked-out worktree directory on disk after finishing (overrides alwaysCleanupDirectory)."),
      },
    },
    async ({ task, cwd, role, autoRoute, runner, model, variant, skills, inheritContext, worktree, keepWorktree }) => {
      let wtInfo: Awaited<ReturnType<typeof createIsolatedWorktree>> | null = null;
      try {
        const { config } = loadProfiles();
        const worktreePolicy = resolveWorktreeConfig(config);
        const targetRole = role ?? "coder_routine";
        let execCwd = cwd;

        if (worktree) {
          wtInfo = await createIsolatedWorktree(cwd, task.slice(0, 48), {
            autoPruneStaleHours: worktreePolicy.autoPruneStaleHours,
          });
          execCwd = wtInfo.worktreePath;
        }

        const execResult = await executeWithFallback({
          op: "delegate",
          role: targetRole,
          prompt: task,
          cwd: execCwd,
          autoRoute: Boolean(autoRoute || targetRole === "auto"),
          skills,
          inheritContext,
          override: {
            ...(runner ? { runner } : {}),
            ...(model ? { model } : {}),
            ...(variant ? { variant } : {}),
          },
          config,
        });

        const worktreeSummary = wtInfo
          ? await finalizeIsolatedWorktree(wtInfo, {
              keepWorktree,
              alwaysCleanupDirectory: worktreePolicy.alwaysCleanupDirectory,
              deleteEmptyBranch: worktreePolicy.deleteEmptyBranch,
            })
          : undefined;

        const { result, fallbackUsed, attempts, judge } = execResult;
        const summary = {
          ok: result.ok,
          role: targetRole,
          runner: result.runner,
          ...(result.model ? { model: result.model } : {}),
          ...(result.variant ? { variant: result.variant } : {}),
          durationMs: result.durationMs,
          fallbackUsed,
          attempts: attempts.length,
          ...(judge ? { judge } : {}),
          ...(result.errorKind && result.errorKind !== "none"
            ? { errorKind: result.errorKind }
            : {}),
          ...(result.authFixCommand ? { authFixCommand: result.authFixCommand } : {}),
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

  server.registerTool(
    "mesh_cleanup_worktrees",
    {
      description:
        "Clean up lingering agent-mesh git worktree directories under ~/.agent-mesh/worktrees to free memory and disk space.",
      inputSchema: {
        worktreePath: z.string().optional().describe("Specific worktree path to remove (omit to clean all matching worktrees)."),
        deleteBranches: z.boolean().optional().describe("Also force-delete the associated agent-mesh/* git branches."),
        olderThanHours: z.number().min(0).optional().describe("Only remove worktrees older than N hours (0 or omit removes all)."),
      },
    },
    async ({ worktreePath, deleteBranches, olderThanHours }) => {
      try {
        const res = await pruneManagedWorktrees({
          ...(worktreePath ? { targetPath: worktreePath } : {}),
          ...(olderThanHours !== undefined ? { maxAgeMs: olderThanHours * 3600_000 } : {}),
          deleteBranches: Boolean(deleteBranches),
        });
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      } catch (error) {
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
