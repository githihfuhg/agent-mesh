import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
import { repoRoot } from "../paths.ts";
import { applyPreset, deleteUserPreset, listPresets, saveUserPreset } from "../presets.ts";
import { discoverProviders } from "../providers.ts";
import { isCoolingDown, loadQuotaState } from "../quota.ts";
import { executeWithFallback } from "../runners/index.ts";
import { listLiveRuns, readRunLog, updateLiveRun } from "../runs.ts";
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

export const SUBAGENTS_APP_URI = "ui://agent-mesh/subagents.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

const INLINE_UI_META = {
  ui: { resourceUri: SUBAGENTS_APP_URI },
};

const MONITOR_PANE_META = {
  ui: { resourceUri: SUBAGENTS_APP_URI },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Agent Mesh" },
      { type: "global", title: "Agent Mesh" },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ["app"] },
};

export function loadSubagentsAppHtml(): string {
  const override = process.env.AGENT_MESH_APP_HTML?.trim();
  const candidates = [
    ...(override ? [override] : []),
    join(repoRoot(), "dist", "mcp-app", "subagents.html"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }
  return `<!doctype html><html><body style="font-family:system-ui;padding:16px">Agent Mesh UI bundle not built yet. Run <code>bun run build:mcp-app</code>.</body></html>`;
}

function buildMonitorSnapshot(focusedRunId?: string) {
  let activePreset: string | null = null;
  let presets: Array<{ id: string; name: string; active: boolean }> = [];
  try {
    const { config } = loadProfiles();
    activePreset = config.activePreset ?? null;
    presets = listPresets({ activePreset: config.activePreset }).map((p) => ({
      id: p.id,
      name: p.name,
      active: p.active,
    }));
  } catch {
    // Fallback if profiles unreadable.
  }
  const runs = listLiveRuns();
  return {
    runs,
    activePreset,
    presets,
    ...(focusedRunId ? { focusedRunId } : {}),
  };
}

function parseChangedFilesFromDiffStat(diffStat: string | undefined, cwd: string): string[] {
  if (!diffStat) return [];
  const files: string[] = [];
  for (const line of diffStat.split(/\r?\n/)) {
    const m = /^\s*([^|]+?)\s*\|\s*\d+/.exec(line);
    if (m?.[1]) {
      const rel = m[1].trim();
      if (rel && !rel.includes("=>")) {
        files.push(rel.startsWith("/") ? rel : join(cwd, rel));
      }
    }
  }
  return files.slice(0, 20);
}

export function createAgentMeshServer(): McpServer {
  const server = new McpServer({
    name: "agent-mesh",
    version: "0.3.0",
  });

  server.registerResource(
    "agent_mesh_subagents_app",
    SUBAGENTS_APP_URI,
    {
      title: "Agent Mesh Subagents",
      description: "Live subagent execution monitor, streaming logs, and preset switcher.",
      mimeType: MCP_APP_MIME_TYPE,
      _meta: {
        ui: { prefersBorder: false },
      },
    },
    async () => ({
      contents: [
        {
          uri: SUBAGENTS_APP_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: loadSubagentsAppHtml(),
        },
      ],
    }),
  );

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
          activePreset: config.activePreset ?? null,
          presets: listPresets({ activePreset: config.activePreset }),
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
      title: "Research Subagent",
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
      _meta: INLINE_UI_META,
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

        const { result, fallbackUsed, attempts, runId } = execResult;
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
          return {
            isError: true,
            content: [
              {
                type: "text" as const,
                text: `[agent-mesh research failed] ${meta}\nError (${result.errorKind ?? "error"}): ${result.error ?? "unknown error"}${authHint}\n\n${result.output}`,
              },
            ],
            structuredContent: {
              ...(runId ? { runId } : {}),
              ok: false,
              role: targetRole,
              runner: result.runner,
              ...(result.model ? { model: result.model } : {}),
              durationMs: result.durationMs,
              error: result.error ?? "unknown error",
            },
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `[agent-mesh research] ${meta}\n\n${result.output}`,
            },
          ],
          structuredContent: {
            ...(runId ? { runId } : {}),
            ok: true,
            role: targetRole,
            runner: result.runner,
            ...(result.model ? { model: result.model } : {}),
            durationMs: result.durationMs,
            ...(result.usage ? { usage: result.usage } : {}),
          },
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_delegate",
    {
      title: "Delegate Subagent",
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
      _meta: INLINE_UI_META,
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
          ...(wtInfo ? { worktreeBranch: wtInfo.branch } : {}),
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

        if (execResult.runId && worktreeSummary) {
          const changedFiles = parseChangedFilesFromDiffStat(worktreeSummary.diffStat, cwd);
          updateLiveRun(execResult.runId, {
            worktreeBranch: worktreeSummary.branch,
            ...(changedFiles.length > 0 ? { changedFiles } : {}),
          });
        }

        const { result, fallbackUsed, attempts, judge, runId } = execResult;
        const summary = {
          ...(runId ? { runId } : {}),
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
          content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }],
          structuredContent: {
            ...(runId ? { runId } : {}),
            ok: result.ok,
            role: targetRole,
            runner: result.runner,
            ...(result.model ? { model: result.model } : {}),
            durationMs: result.durationMs,
            ...(judge ? { judge } : {}),
            ...(result.usage ? { usage: result.usage } : {}),
          },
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
    "mesh_monitor",
    {
      title: "Agent Mesh",
      description:
        "Open the live Agent Mesh subagent monitor panel showing running and recent subagents, streaming logs, final outputs, token usage, and active preset switching.",
      inputSchema: {
        runId: z.string().optional().describe("Optional run ID to focus in the monitor."),
      },
      _meta: MONITOR_PANE_META,
    },
    async ({ runId }) => {
      const snapshot = buildMonitorSnapshot(runId);
      const running = snapshot.runs.filter((r) => r.status === "running").length;
      const lines = [
        `Agent Mesh monitor — active preset: ${snapshot.activePreset ?? "custom"}, ${running} running, ${snapshot.runs.length} recent runs.`,
        ...snapshot.runs.slice(0, 8).map(
          (r) =>
            `- [${r.status}] ${r.role} (${r.runner}:${r.model ?? "default"}) ${r.task.slice(0, 80)}`,
        ),
      ];
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    "mesh_app_snapshot",
    {
      title: "Agent Mesh Live Snapshot",
      description: "App-only live snapshot of running and recent subagent runs.",
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const snapshot = buildMonitorSnapshot();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(snapshot) }],
        structuredContent: snapshot,
      };
    },
  );

  server.registerTool(
    "mesh_app_run_log",
    {
      title: "Agent Mesh Run Log",
      description: "App-only tool to fetch full log output for a subagent run.",
      inputSchema: {
        runId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async ({ runId }) => {
      const log = readRunLog(runId) ?? "No log file found for this run.";
      return {
        content: [{ type: "text" as const, text: log.slice(-100_000) }],
        structuredContent: { runId, log: log.slice(-100_000) },
      };
    },
  );

  server.registerTool(
    "mesh_app_apply_preset",
    {
      title: "Agent Mesh Apply Preset (App)",
      description: "App-only tool to switch active agent-mesh preset from the monitor UI.",
      inputSchema: {
        preset: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async ({ preset }) => {
      try {
        applyPreset(preset.trim());
        const snapshot = buildMonitorSnapshot();
        return {
          content: [{ type: "text" as const, text: JSON.stringify(snapshot) }],
          structuredContent: snapshot,
        };
      } catch (error) {
        return errorResponse(error instanceof Error ? error.message : String(error));
      }
    },
  );

  server.registerTool(
    "mesh_presets",
    {
      description:
        "List, apply, or save agent-mesh model/role presets (e.g. antigravity-20, antigravity-100) for one-step switching between subscription tiers.",
      inputSchema: {
        action: z
          .enum(["list", "apply", "save", "delete"])
          .optional()
          .describe('Action to perform: "list" (default), "apply" (switch active preset), "save" (snapshot current profiles.json as a custom preset), or "delete" (remove a custom user preset).'),
        preset: z
          .string()
          .optional()
          .describe('Preset ID for "apply", "save", or "delete" (e.g. "antigravity-20", "antigravity-100").'),
        name: z.string().optional().describe('Human-readable label when action="save".'),
        description: z.string().optional().describe('Short description when action="save".'),
      },
    },
    async ({ action, preset, name, description }) => {
      try {
        const op = action ?? "list";
        if (op === "list") {
          const { config, source } = loadProfiles();
          const presets = listPresets({ activePreset: config.activePreset });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    profilesSource: source,
                    activePreset: config.activePreset ?? null,
                    presets,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (!preset?.trim()) {
          return errorResponse(`Missing required parameter "preset" for action="${op}".`);
        }

        if (op === "apply") {
          const applied = applyPreset(preset.trim());
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ok: true,
                    activePreset: applied.preset.id,
                    savedTo: applied.savedTo,
                    preset: applied.preset,
                    presets: applied.presets,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (op === "delete") {
          const deleted = deleteUserPreset(preset.trim());
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    ok: true,
                    deleted: deleted.deleted,
                    resetToBuiltin: deleted.resetToBuiltin,
                    activePreset: deleted.config.activePreset ?? null,
                    presets: deleted.presets,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const saved = saveUserPreset(preset.trim(), { name, description });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: true,
                  activePreset: saved.preset.id,
                  savedTo: saved.savedTo,
                  preset: saved.preset,
                  presets: saved.presets,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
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
