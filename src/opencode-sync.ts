import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveRouterConfig } from "./config.ts";
import { repoRoot } from "./paths.ts";
import { getDefaultRolePreamble } from "./prompts.ts";
import { resolveOpenCodeGoogleModel } from "./providers.ts";
import type { ProfilesConfig, RunnerTarget, ScoreLevel } from "./types.ts";

const MANAGED_BANNER = "<!-- managed-by: agent-mesh -->";

export interface GeneratedOpenCodeAgent {
  name: string;
  filePath: string;
  model?: string;
  primaryRunner: string;
  isNativePrimary: boolean;
  readOnly: boolean;
}

export interface SyncOpenCodeResult {
  agents: GeneratedOpenCodeAgent[];
  instructionsPath: string;
  configPath?: string;
  configUpdated: boolean;
}

function formatOpenCodeModel(
  target: RunnerTarget | undefined,
  discoveredModels: string[],
): string | undefined {
  if (!target || target.runner !== "opencode" || !target.model) return undefined;
  const resolved = resolveOpenCodeGoogleModel(target.model, discoveredModels) ?? target.model;
  if (target.variant && !resolved.includes("#")) {
    return `${resolved}#${target.variant}`;
  }
  return resolved;
}

function firstOpenCodeTarget(chain: RunnerTarget[]): RunnerTarget | undefined {
  return chain.find((t) => t.runner === "opencode");
}

function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escape = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  // Remove trailing commas before } or ]
  return out.replace(/,\s*([}\]])/g, "$1");
}

export function buildDesktopSafePath(homeDir: string): string {
  const parts = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homeDir, ".bun", "bin"),
    join(homeDir, ".local", "bin"),
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  return [...new Set(parts)].join(":");
}

function renderAgentMarkdown(spec: {
  description: string;
  model?: string;
  readOnly?: boolean;
  denyShell?: boolean;
  body: string;
}): string {
  const lines = ["---", `description: ${spec.description}`, "mode: subagent"];
  if (spec.model) {
    lines.push(`model: ${spec.model}`);
  }
  const deniedActions: string[] = [];
  if (spec.readOnly) {
    deniedActions.push("edit", "write");
  }
  if (spec.denyShell) {
    deniedActions.push("shell");
  }
  if (deniedActions.length > 0) {
    lines.push("permissions:");
    for (const action of deniedActions) {
      lines.push(
        `  - action: ${action}`,
        '    resource: "*"',
        "    effect: deny",
      );
    }
  }
  lines.push("---", MANAGED_BANNER, "", spec.body.trim(), "");
  return lines.join("\n");
}

function canSafelyOverwriteAgent(filePath: string, force: boolean): boolean {
  if (force || !existsSync(filePath)) return true;
  try {
    const content = readFileSync(filePath, "utf8");
    return content.includes(MANAGED_BANNER);
  } catch {
    return false;
  }
}

export function resolveNativeSubagentName(opts: {
  intent: "research" | "ui" | "review" | "qa" | "architect" | "security" | "coding" | "general";
  score?: number;
}): string {
  if (opts.intent === "research") return "mesh-research";
  if (opts.intent === "ui") return "mesh-ui";
  if (opts.intent === "review") return "mesh-checker";
  if (opts.intent === "qa") return "mesh-tester";
  if (opts.intent === "architect") return "mesh-architect";
  if (opts.intent === "security") return "mesh-security";
  if (opts.intent === "coding" && opts.score && opts.score >= 2 && opts.score <= 5) {
    return `mesh-coder-s${opts.score}`;
  }
  return "mesh-coder";
}

function renderOpenCodeInstructions(
  config: ProfilesConfig,
  agents: GeneratedOpenCodeAgent[],
): string {
  const presetLabel = config.activePreset ?? "custom";
  const nativeList = ["`mesh-research`", "`mesh-coder-s2..s5`", "`mesh-ui`", "`mesh-checker`"];
  if (config.roles.architect?.chain?.length) nativeList.push("`mesh-architect`");
  if (config.roles.security?.chain?.length) nativeList.push("`mesh-security`");
  if (config.roles.manual_tester?.chain?.length) nativeList.push("`mesh-tester`");
  const nativeSubagents = nativeList.join(", ");
  const rows = agents
    .map((a) => {
      const targetNote = a.model
        ? `\`${a.model}\`${a.isNativePrimary ? "" : ` (fallback; primary is ${a.primaryRunner})`}`
        : `inherits session model (primary is ${a.primaryRunner})`;
      const mode = a.readOnly ? "read-only" : "read-write";
      return `- \`@${a.name}\` (${mode}): ${targetNote}`;
    })
    .join("\n");

  return [
    MANAGED_BANNER,
    "# Agent Mesh — Native OpenCode Routing (CLI & Desktop)",
    "",
    `Active preset: \`${presetLabel}\`.`,
    "",
    "When running inside OpenCode (CLI or Desktop App), ALWAYS prefer OpenCode's **native `task` tool** with the managed `@mesh-*` subagents below whenever the target model is hosted in OpenCode (including Google AI Ultra Gemini 4 and OpenCode Go). Native subagents run as first-class child sessions with full live progress, diffs, and cancellation in both CLI and Desktop UI — no nested subprocess crutches.",
    "",
    "## Native Subagents (auto-synced from agent-mesh)",
    rows,
    "",
    "## Routing Rules",
    "- **Thin Orchestrator Discipline:** Stay a thin orchestrator — clarify intent, plan, split work into focused subagents, and synthesize concise results. Never read dozens of source files or implement multi-file fixes/features/debugging/builds inline in the primary context; even after inspecting 1–2 files or writing a plan, delegate edits and test runs to subagents, keeping only trivial 1–2 line single-file tweaks or plan/report artifacts inline.",
    "- **Research & Exploration:** Split broad exploration into narrow parallel `task` calls with `subagent_type: \"mesh-research\"` (one focused area/bug per worker, scaled to available provider slots) instead of sending one monolithic query or loading large files into the primary context.",
    "- **Scoped Coding (by complexity score 2..5):** Use native `task` with `subagent_type: \"mesh-coder-s2\"` (small edits/tests), `\"mesh-coder-s3\"` (routine features), `\"mesh-coder-s4\"` (multi-file logic), or `\"mesh-coder-s5\"` (architecture/security).",
    "- **UI / Visual Design:** Use native `task` with `subagent_type: \"mesh-ui\"`.",
    config.roles.checker?.chain[0]?.runner === "opencode"
      ? "- **Code Review & Audits:** Use native `task` with `subagent_type: \"mesh-checker\"`."
      : "- **Code Review & Audits:** The checker role's primary model is hosted on an external harness, so call MCP `mesh_delegate` with `role: \"checker\"`. Omit runner, model and variant to use the current profile.",
    ...(config.roles.architect?.chain?.length
      ? [
          config.roles.architect.chain[0]?.runner === "opencode"
            ? "- **Architecture & Plan Gate (`@mesh-architect`):** Use native `task` with `subagent_type: \"mesh-architect\"` for pre-implementation ADR/plan, NFR, migration, and decomposition challenges."
            : "- **Architecture & Plan Gate (`@mesh-architect`):** Primary model is on an external harness; call MCP `mesh_delegate` with `role: \"architect\"` (omit runner, model, variant).",
        ]
      : []),
    ...(config.roles.security?.chain?.length
      ? [
          config.roles.security.chain[0]?.runner === "opencode"
            ? "- **Security Audits (`@mesh-security`):** Use native `task` with `subagent_type: \"mesh-security\"` for owner-authorized read-only defensive InfoSec, auth, secrets, sandbox, and release reviews."
            : "- **Security Audits (`@mesh-security`):** Primary model is on an external harness; call MCP `mesh_delegate` with `role: \"security\"` (omit runner, model, variant).",
        ]
      : []),
    ...(config.roles.manual_tester?.chain?.length
      ? [
          "- **Manual QA & Test Environments (`mesh-tester`):** Use native `task` with `subagent_type: \"mesh-tester\"` for manual/interactive testing, Playwright or Chrome DevTools browser verification, spinning up local servers, and seeding fixtures; pass relevant screenshots/traces via `attachments` when using MCP `mesh_delegate` (`role: \"manual_tester\"`) for an external harness or `worktree: true`.",
        ]
      : []),
    "- **Delegation Routing:** Stay a thin orchestrator: use OpenCode's native `task` subagents (" +
      nativeSubagents +
      ") for OpenCode-hosted models, and use MCP `mesh_delegate` when a role's primary model is hosted on an external harness (such as Codex/Antigravity) or when `worktree: true` is needed. Never abandon a detached `mesh_research` or `mesh_delegate` run as \"deadlocked\" — check `logTail` for active tool progress and keep calling `mesh_wait` until completion instead of falling back to inline reading/editing.",
    "- **Presets:** Call MCP `mesh_presets` (`apply` / `list` / `save`) to switch between `opencode-ultra`, `antigravity-20`, `antigravity-100`, or custom presets; switching automatically updates all `@mesh-*` subagents for both CLI and Desktop.",
    "",
  ].join("\n");
}

export function mergeOpenCodeConfigFile(opts: {
  homeDir: string;
  sourceRoot?: string;
  bunPath?: string;
  instructionsPath: string;
}): { configPath: string; updated: boolean } {
  const opencodeDir = join(opts.homeDir, ".config", "opencode");
  mkdirSync(opencodeDir, { recursive: true });
  const jsoncPath = join(opencodeDir, "opencode.jsonc");
  const jsonPath = join(opencodeDir, "opencode.json");
  const configPath = existsSync(jsoncPath)
    ? jsoncPath
    : existsSync(jsonPath)
      ? jsonPath
      : jsoncPath;

  let doc: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
  };
  if (existsSync(configPath)) {
    try {
      const raw = readFileSync(configPath, "utf8");
      const parsed = JSON.parse(stripJsonComments(raw)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        doc = parsed as Record<string, unknown>;
      }
    } catch {
      // Do not clobber an unparseable user config file.
      return { configPath, updated: false };
    }
  }

  const root = opts.sourceRoot ?? repoRoot();
  const bunBin = opts.bunPath ?? Bun.which("bun") ?? "/opt/homebrew/bin/bun";
  const mcpServerPath = join(root, "src", "mcp", "server.ts");
  const desktopPath = buildDesktopSafePath(opts.homeDir);

  const prevMcp =
    doc.mcp && typeof doc.mcp === "object" && !Array.isArray(doc.mcp)
      ? (doc.mcp as Record<string, unknown>)
      : {};

  const nextMcp = {
    ...prevMcp,
    "agent-mesh": {
      type: "local",
      command: [bunBin, mcpServerPath],
      environment: {
        PATH: desktopPath,
      },
      enabled: true,
    },
  };

  const prevInstructions = Array.isArray(doc.instructions)
    ? doc.instructions.filter((v): v is string => typeof v === "string")
    : [];
  const nextInstructions = prevInstructions.includes(opts.instructionsPath)
    ? prevInstructions
    : [...prevInstructions, opts.instructionsPath];

  const updatedDoc: Record<string, unknown> = {
    ...doc,
    mcp: nextMcp,
    instructions: nextInstructions,
  };

  writeFileSync(configPath, `${JSON.stringify(updatedDoc, null, 2)}\n`, "utf8");
  return { configPath, updated: true };
}

export function syncOpenCodeNativeSetup(
  config: ProfilesConfig,
  opts?: {
    homeDir?: string;
    sourceRoot?: string;
    bunPath?: string;
    discoveredModels?: string[];
    mergeConfig?: boolean;
    force?: boolean;
  },
): SyncOpenCodeResult {
  const home = opts?.homeDir ?? homedir();
  const opencodeDir = join(home, ".config", "opencode");
  const agentsDir = join(opencodeDir, "agents");
  mkdirSync(agentsDir, { recursive: true });

  const discoveredModels = opts?.discoveredModels ?? [];
  const router = resolveRouterConfig(config);
  const force = Boolean(opts?.force);

  const hasManualTester = Boolean(config.roles.manual_tester?.chain?.length);
  const hasArchitect = Boolean(config.roles.architect?.chain?.length);
  const hasSecurity = Boolean(config.roles.security?.chain?.length);

  const specs: Array<{
    name: string;
    description: string;
    chain: RunnerTarget[];
    readOnly?: boolean;
    denyShell?: boolean;
    body: string;
  }> = [
    {
      name: "mesh-research",
      description:
        "Fast read-only codebase researcher returning concise facts with exact file:line citations.",
      chain: config.roles.research?.chain ?? [],
      readOnly: true,
      denyShell: true,
      body: [
        "You are a read-only codebase research subagent managed by agent-mesh.",
        "Never edit, create, or delete files.",
        "Return concise, factual findings with exact `path:line` citations and verified symbol names only.",
      ].join("\n"),
    },
    {
      name: "mesh-coder",
      description:
        "Focused implementation subagent for scoped coding tasks, refactors, and unit tests.",
      chain: config.roles.coder_routine?.chain ?? [],
      body: [
        "You are a focused implementation subagent managed by agent-mesh.",
        "Execute the specification cleanly, follow existing codebase conventions, and verify edits with targeted tests.",
      ].join("\n"),
    },
    {
      name: "mesh-ui",
      description:
        "Frontend & visual design subagent for layouts, CSS/Tailwind styling, typography, and UI polish.",
      chain: [
        ...(router.uiRoute?.enabled ? [router.uiRoute.target, ...(router.uiRoute.fallback ?? [])] : []),
        ...(config.roles.ui_design?.chain ?? []),
      ],
      body: [
        "You are a visual design and frontend implementation subagent managed by agent-mesh.",
        "Deliver cohesive, accessible, slop-free UI matching the repository's existing design system and run typechecks/builds before reporting.",
      ].join("\n"),
    },
    {
      name: "mesh-checker",
      description:
        "Independent read-only code reviewer for bugs, regressions, security issues, and spec compliance.",
      chain: config.roles.checker?.chain ?? [],
      readOnly: true,
      denyShell: true,
      body: [
        "You are an independent read-only code review subagent managed by agent-mesh.",
        "Never modify repository files. Report concrete bugs, race conditions, security flaws, and spec gaps with exact `path:line` citations.",
      ].join("\n"),
    },
  ];

  // Only emit `mesh-architect` / `mesh-security` when configured; clean up stale managed files when absent.
  if (hasArchitect) {
    const architectPreamble =
      config.roles.architect?.systemPreamble?.trim() || getDefaultRolePreamble("architect") || "";
    specs.push({
      name: "mesh-architect",
      description:
        "Read-only architectural reviewer challenging plans, ADRs, NFR budgets, migrations, and task decomposition.",
      chain: config.roles.architect?.chain ?? [],
      readOnly: true,
      denyShell: true,
      body: [
        "You are a read-only architectural review subagent managed by agent-mesh.",
        architectPreamble,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
  } else {
    const staleArchitectPath = join(agentsDir, "mesh-architect.md");
    if (canSafelyOverwriteAgent(staleArchitectPath, false) && existsSync(staleArchitectPath)) {
      rmSync(staleArchitectPath, { force: true });
    }
  }

  if (hasSecurity) {
    const securityPreamble =
      config.roles.security?.systemPreamble?.trim() || getDefaultRolePreamble("security") || "";
    specs.push({
      name: "mesh-security",
      description:
        "Owner-authorized read-only defensive security reviewer for OWASP/CWE/CIS baselines, auth, secrets, and release hygiene.",
      chain: config.roles.security?.chain ?? [],
      readOnly: true,
      denyShell: true,
      body: [
        "You are an owner-authorized read-only defensive security review subagent managed by agent-mesh.",
        securityPreamble,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
  } else {
    const staleSecurityPath = join(agentsDir, "mesh-security.md");
    if (canSafelyOverwriteAgent(staleSecurityPath, false) && existsSync(staleSecurityPath)) {
      rmSync(staleSecurityPath, { force: true });
    }
  }

  // Only emit `mesh-tester` when the profile actually defines a manual_tester chain; legacy
  // profiles would otherwise get an empty, unpinned agent file.
  if (hasManualTester) {
    specs.push({
      name: "mesh-tester",
      description:
        "Manual QA & test-environment subagent for Playwright / Chrome DevTools browser verification, local servers, and fixture seeding.",
      chain: config.roles.manual_tester?.chain ?? [],
      body: [
        "You are a manual QA and test-environment subagent managed by agent-mesh.",
        "Drive Playwright or Chrome DevTools to verify flows in a real browser, capture screenshots/traces, and report exact repro steps with `path:line` references where relevant.",
        "You may start and stop local test environments/servers and seed fixtures, but keep production code changes minimal and scoped to testability fixes.",
        "Never modify release artifacts or production data; clean up background servers before reporting.",
      ].join("\n"),
    });
  } else {
    // Switching to a legacy profile without `manual_tester` must not leave a stale managed
    // `mesh-tester.md` behind: remove it when agent-mesh owns the file (never touch user files).
    const staleTesterPath = join(agentsDir, "mesh-tester.md");
    if (
      canSafelyOverwriteAgent(staleTesterPath, false) &&
      existsSync(staleTesterPath)
    ) {
      rmSync(staleTesterPath, { force: true });
    }
  }

  for (const level of ["2", "3", "4", "5"] as ScoreLevel[]) {
    const tier = router.scoreMap[level];
    if (!tier) continue;
    specs.push({
      name: `mesh-coder-s${level}`,
      description: `Score ${level}/5 (${tier.label}) coding subagent: ${tier.description}`,
      chain: [tier.target, ...(tier.fallback ?? []), ...(config.roles.coder_routine?.chain ?? [])],
      body: [
        `You are the Score ${level}/5 (${tier.label}) engineering subagent managed by agent-mesh.`,
        `Scope: ${tier.description}`,
        "Implement cleanly, keep diffs minimal and idiomatic, and verify with tests or typechecks.",
      ].join("\n"),
    });
  }

  const generated: GeneratedOpenCodeAgent[] = [];
  for (const spec of specs) {
    const primary = spec.chain[0];
    const nativeTarget = firstOpenCodeTarget(spec.chain);
    const model = formatOpenCodeModel(nativeTarget, discoveredModels);
    const filePath = join(agentsDir, `${spec.name}.md`);

    if (canSafelyOverwriteAgent(filePath, force)) {
      writeFileSync(
        filePath,
        renderAgentMarkdown({
          description: spec.description,
          model,
          readOnly: spec.readOnly,
          denyShell: spec.denyShell,
          body: spec.body,
        }),
        "utf8",
      );
    }

    generated.push({
      name: spec.name,
      filePath,
      ...(model ? { model } : {}),
      primaryRunner: primary?.runner ?? "opencode",
      isNativePrimary: primary?.runner === "opencode",
      readOnly: Boolean(spec.readOnly),
    });
  }

  const instructionsPath = join(opencodeDir, "AGENTS.agent-mesh.md");
  writeFileSync(instructionsPath, renderOpenCodeInstructions(config, generated), "utf8");

  let configPath: string | undefined;
  let configUpdated = false;
  if (opts?.mergeConfig) {
    const merged = mergeOpenCodeConfigFile({
      homeDir: home,
      sourceRoot: opts.sourceRoot,
      bunPath: opts.bunPath,
      instructionsPath,
    });
    configPath = merged.configPath;
    configUpdated = merged.updated;
  }

  return {
    agents: generated,
    instructionsPath,
    ...(configPath ? { configPath } : {}),
    configUpdated,
  };
}
