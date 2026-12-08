#!/usr/bin/env bun
import { loadProfiles, RunnerKindSchema, VariantLevelSchema } from "./config.ts";
import { initConfig, installAdapters, runSetup } from "./installer.ts";
import { buildResearchPrompt } from "./mcp/server.ts";
import { isCoolingDown, loadQuotaState } from "./quota.ts";
import { executeWithFallback } from "./runners/index.ts";
import { listOpenCodeModels } from "./runners/opencode.ts";
import { listVendoredSuperpowers, syncSuperpowers } from "./superpowers.ts";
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
  agent-mesh tui (alias: ui)
  agent-mesh setup [--antigravity] [--opencode] [--force]
  agent-mesh status
  agent-mesh models
  agent-mesh init-config [--force]
  agent-mesh install-adapters [--antigravity] [--opencode] [--force]
  agent-mesh sync-superpowers [--ref <branch-or-tag>]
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
  const superpowers = listVendoredSuperpowers();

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
    `Vendored Superpowers skills: ${superpowers.length}${superpowers.length > 0 ? ` (${superpowers.join(", ")})` : ""}`,
  );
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
  const res = initConfig({ force });
  console.log(
    res.status === "created"
      ? `Created ${res.path}`
      : `Config already exists at ${res.path} (pass --force to overwrite).`,
  );
}

function cmdInstallAdapters(opts: { antigravity: boolean; opencode: boolean; force: boolean }) {
  const res = installAdapters(opts);
  for (const line of res.actions) {
    console.log(line);
  }
}

function cmdSetup(opts: { antigravity: boolean; opencode: boolean; force: boolean }) {
  const res = runSetup(opts);
  console.log(
    res.config.status === "created"
      ? `Created config: ${res.config.path}`
      : `Config preserved: ${res.config.path}`,
  );
  for (const line of res.adapters.actions) {
    console.log(line);
  }
}

async function cmdSyncSuperpowers(ref?: string) {
  const res = await syncSuperpowers({ ...(ref ? { ref } : {}) });
  console.log(
    `Synced ${res.skills.length} Superpowers skill(s) into ${res.targetDir} (commit ${res.commit}).`,
  );
  console.log(`Skills: ${res.skills.join(", ")}`);
  console.log("Review changes with `git diff skills/superpowers` before committing.");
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
    case "tui":
    case "ui": {
      const { launchTui } = await import("./tui/index.tsx");
      await launchTui();
      break;
    }
    case "setup": {
      const { flags } = parseArgs(rest);
      cmdSetup({
        antigravity: boolFlag(flags, "antigravity"),
        opencode: boolFlag(flags, "opencode"),
        force: boolFlag(flags, "force"),
      });
      break;
    }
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
    case "sync-superpowers": {
      const { flags } = parseArgs(rest);
      await cmdSyncSuperpowers(stringFlag(flags, "ref"));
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
