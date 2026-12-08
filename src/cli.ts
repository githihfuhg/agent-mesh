#!/usr/bin/env bun
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadProfiles, RunnerKindSchema, VariantLevelSchema } from "./config.ts";
import { buildResearchPrompt } from "./mcp/server.ts";
import { exampleProfilesPath, profilesPath, repoRoot } from "./paths.ts";
import { isCoolingDown, loadQuotaState } from "./quota.ts";
import { executeWithFallback } from "./runners/index.ts";
import { listOpenCodeModels } from "./runners/opencode.ts";
import type { RunnerKind, VariantLevel } from "./types.ts";
import {
  createIsolatedWorktree,
  inspectWorktreeDiff,
  removeIsolatedWorktree,
} from "./worktree.ts";

interface ParsedFlags {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

function parseArgs(argv: string[]): ParsedFlags {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    const eq = key.indexOf("=");
    if (eq !== -1) {
      flags[key.slice(0, eq)] = key.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }

  return { flags, positionals };
}

function stringFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === "string" ? val : undefined;
}

function boolFlag(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true;
}

function printUsage() {
  console.log(`agent-mesh CLI

Usage:
  agent-mesh status
  agent-mesh models
  agent-mesh init-config [--force]
  agent-mesh install-adapters [--antigravity] [--opencode] [--force]
  agent-mesh research --cwd <dir> [--role <r>] [--runner <runner>] [--model <p/m>] [--variant <v>] "<query>"
  agent-mesh delegate --cwd <dir> [--role <r>] [--runner <runner>] [--model <p/m>] [--variant <v>] [--worktree] [--keep-worktree] "<task>"
`);
}

async function cmdStatus() {
  const { config, source } = loadProfiles();
  const quota = loadQuotaState();
  const now = Date.now();
  const cooling = Object.values(quota).filter((entry) => isCoolingDown(entry, now));
  const models = await listOpenCodeModels();

  console.log(`Profiles source: ${source}`);
  console.log(`Default timeout: ${config.defaultTimeoutMs}ms`);
  console.log("Roles:");
  for (const [name, role] of Object.entries(config.roles)) {
    const targets = role.chain
      .map((t) => `${t.runner}:${t.model ?? "default"}${t.variant ? `#${t.variant}` : ""}`)
      .join(" -> ");
    const tags = [
      role.readOnly ? "readOnly" : null,
      role.neverDowngrade ? "neverDowngrade" : null,
    ]
      .filter(Boolean)
      .join(", ");
    console.log(`  - ${name}${tags ? ` [${tags}]` : ""}: ${targets}`);
  }
  console.log(`Active cooldowns: ${cooling.length}`);
  for (const c of cooling) {
    const mins = Math.max(1, Math.ceil((c.cooldownUntil - now) / 60_000));
    console.log(`  - ${c.key}: ${c.failures} failure(s), ~${mins}m left`);
  }
  console.log(
    models.ok
      ? `OpenCode models detected: ${models.models.length}`
      : `OpenCode models unavailable: ${models.error ?? "unknown error"}`,
  );
}

async function cmdModels() {
  const { config, source } = loadProfiles();
  const models = await listOpenCodeModels();
  console.log(`Profiles (${source}):`);
  for (const [name, role] of Object.entries(config.roles)) {
    console.log(`  ${name}: ${role.description}`);
  }
  console.log("");
  if (!models.ok) {
    console.error(`Failed to list OpenCode models: ${models.error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`OpenCode models (${models.models.length}):`);
  for (const m of models.models) {
    console.log(`  ${m}`);
  }
}

function cmdInitConfig(force: boolean) {
  const target = profilesPath();
  const src = exampleProfilesPath();
  if (existsSync(target) && !force) {
    console.log(`Config already exists at ${target} (pass --force to overwrite).`);
    return;
  }
  mkdirSync(join(target, ".."), { recursive: true });
  copyFileSync(src, target);
  console.log(`Created ${target} from ${src}`);
}

function cmdInstallAdapters(opts: { antigravity: boolean; opencode: boolean; force: boolean }) {
  const installAll = !opts.antigravity && !opts.opencode;
  const root = repoRoot();
  const home = homedir();

  if (installAll || opts.antigravity) {
    const pluginsDir = join(home, ".gemini", "config", "plugins");
    const targetLink = join(pluginsDir, "agent-mesh");
    const sourceDir = join(root, "adapters", "antigravity");
    mkdirSync(pluginsDir, { recursive: true });

    let existing = false;
    try {
      lstatSync(targetLink);
      existing = true;
    } catch {
      existing = false;
    }

    if (existing) {
      if (!opts.force) {
        console.log(`Antigravity plugin already exists at ${targetLink} (pass --force to replace).`);
      } else {
        rmSync(targetLink, { recursive: true, force: true });
        symlinkSync(sourceDir, targetLink, "dir");
        console.log(`Replaced Antigravity plugin symlink: ${targetLink} -> ${sourceDir}`);
      }
    } else {
      symlinkSync(sourceDir, targetLink, "dir");
      console.log(`Installed Antigravity plugin symlink: ${targetLink} -> ${sourceDir}`);
    }
  }

  if (installAll || opts.opencode) {
    const agentsSrcDir = join(root, "adapters", "opencode", "agents");
    const agentsDstDir = join(home, ".config", "opencode", "agents");
    mkdirSync(agentsDstDir, { recursive: true });

    for (const file of readdirSync(agentsSrcDir)) {
      if (!file.endsWith(".md")) continue;
      const src = join(agentsSrcDir, file);
      const dst = join(agentsDstDir, file);
      if (existsSync(dst) && !opts.force) {
        console.log(`OpenCode agent skipped (exists): ${dst}`);
      } else {
        copyFileSync(src, dst);
        console.log(`Installed OpenCode agent: ${dst}`);
      }
    }
    console.log(
      `OpenCode MCP snippet is available at: ${join(root, "adapters", "opencode", "opencode.mcp.example.json")}`,
    );
  }
}

async function cmdRun(op: "research" | "delegate", argv: string[]) {
  const { flags, positionals } = parseArgs(argv);
  const promptText = positionals.join(" ").trim();
  if (!promptText) {
    console.error(`Missing ${op === "research" ? "query" : "task"} text.`);
    process.exitCode = 1;
    return;
  }

  const cwd = stringFlag(flags, "cwd") ?? process.cwd();
  const role = stringFlag(flags, "role") ?? (op === "research" ? "research" : "coder_routine");
  const rawRunner = stringFlag(flags, "runner");
  const model = stringFlag(flags, "model");
  const rawVariant = stringFlag(flags, "variant");
  const useWorktree = boolFlag(flags, "worktree");
  const keepWorktree = boolFlag(flags, "keep-worktree");

  const runner: RunnerKind | undefined = rawRunner ? RunnerKindSchema.parse(rawRunner) : undefined;
  const variant: VariantLevel | undefined = rawVariant
    ? VariantLevelSchema.parse(rawVariant)
    : undefined;

  const { config } = loadProfiles();
  let wt: Awaited<ReturnType<typeof createIsolatedWorktree>> | null = null;

  try {
    let execCwd = cwd;
    if (op === "delegate" && useWorktree) {
      wt = await createIsolatedWorktree(cwd, promptText.slice(0, 48));
      execCwd = wt.worktreePath;
    }

    const res = await executeWithFallback({
      op,
      role,
      prompt: op === "research" ? buildResearchPrompt(promptText) : promptText,
      cwd: execCwd,
      ...(op === "research" ? { readOnly: true } : {}),
      override: {
        ...(runner ? { runner } : {}),
        ...(model ? { model } : {}),
        ...(variant ? { variant } : {}),
      },
      config,
    });

    if (wt) {
      const diff = await inspectWorktreeDiff(wt.worktreePath);
      if (!diff.hasChanges && !keepWorktree) {
        await removeIsolatedWorktree(wt.repoRoot, wt.worktreePath, wt.branch, true);
        console.log(`[worktree] no changes; removed ${wt.worktreePath}`);
      } else {
        console.log(`[worktree] branch=${wt.branch} path=${wt.worktreePath}`);
        if (diff.diffStat) console.log(diff.diffStat);
      }
    }

    console.log(
      `[agent-mesh] ok=${res.result.ok} runner=${res.result.runner} model=${res.result.model ?? "default"} durationMs=${res.result.durationMs} fallbackUsed=${res.fallbackUsed}`,
    );
    if (res.result.output) console.log(res.result.output);
    if (!res.result.ok) {
      if (res.result.error) console.error(`Error: ${res.result.error}`);
      process.exitCode = 1;
    }
  } catch (error) {
    if (wt) {
      await removeIsolatedWorktree(wt.repoRoot, wt.worktreePath, wt.branch, true).catch(
        () => undefined,
      );
    }
    throw error;
  }
}

async function main() {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === "--help" || cmd === "-h") {
    printUsage();
    return;
  }

  switch (cmd) {
    case "status":
      await cmdStatus();
      break;
    case "models":
      await cmdModels();
      break;
    case "init-config": {
      const { flags } = parseArgs(rest);
      cmdInitConfig(boolFlag(flags, "force"));
      break;
    }
    case "install-adapters": {
      const { flags } = parseArgs(rest);
      cmdInstallAdapters({
        antigravity: boolFlag(flags, "antigravity"),
        opencode: boolFlag(flags, "opencode"),
        force: boolFlag(flags, "force"),
      });
      break;
    }
    case "research":
      await cmdRun("research", rest);
      break;
    case "delegate":
      await cmdRun("delegate", rest);
      break;
    default:
      console.error(`Unknown command: ${cmd}`);
      printUsage();
      process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
