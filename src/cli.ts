#!/usr/bin/env bun
import {
  loadProfiles,
  resolveRouterConfig,
  RunnerKindSchema,
  VariantLevelSchema,
} from "./config.ts";
import { initConfig, installAdapters, runSetup } from "./installer.ts";
import { buildResearchPrompt } from "./mcp/server.ts";
import { discoverProviders } from "./providers.ts";
import { isCoolingDown, loadQuotaState } from "./quota.ts";
import { classifyTask } from "./router.ts";
import { defaultRunTarget, executeWithFallback } from "./runners/index.ts";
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
  agent-mesh ui [--port <n>] [--no-open]
  agent-mesh tui
  agent-mesh setup [--antigravity] [--opencode] [--force]
  agent-mesh status
  agent-mesh models
  agent-mesh route [--role <r>] "<task>"
  agent-mesh init-config [--force]
  agent-mesh install-adapters [--antigravity] [--opencode] [--force]
  agent-mesh sync-superpowers [--ref <branch-or-tag>]
  agent-mesh research --cwd <dir> [--role <r>] [--runner <runner>] [--model <p/m>] [--variant <v>] "<query>"
  agent-mesh delegate --cwd <dir> [--role <r|auto>] [--auto-route] [--runner <runner>] [--model <p/m>] [--variant <v>] [--worktree] [--keep-worktree] "<task>"
`);
}

async function cmdStatus() {
  const { config, source } = loadProfiles();
  const router = resolveRouterConfig(config);
  const quota = loadQuotaState();
  const now = Date.now();
  const cooling = Object.values(quota).filter((entry) => isCoolingDown(entry, now));
  const authBlocks = Object.values(quota).filter((entry) => entry.authError);
  const providers = await discoverProviders();
  const superpowers = listVendoredSuperpowers();

  console.log(`Profiles source: ${source}`);
  console.log(`Default timeout: ${config.defaultTimeoutMs}ms`);
  console.log(
    `Complexity router: ${router.enabled ? "enabled" : "disabled"} (judge=${router.judge.runner}:${router.judge.model ?? "default"})`,
  );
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
  console.log("Providers:");
  for (const p of providers) {
    const fix = p.fixCommand ? ` | fix: ${p.fixCommand}` : "";
    console.log(
      `  - ${p.runner}: ${p.authStatus.toUpperCase()} (${p.models.length} models)${fix} — ${p.authDetail}`,
    );
  }
  console.log(`Active cooldowns: ${cooling.length}, Auth blocks: ${authBlocks.length}`);
  for (const c of cooling) {
    const mins = Math.max(1, Math.ceil((c.cooldownUntil - now) / 60_000));
    console.log(`  - cooldown ${c.key}: ${c.failures} failure(s), ~${mins}m left`);
  }
  for (const a of authBlocks) {
    console.log(`  - auth_error ${a.key}: ${a.authFixCommand ?? "check credentials"}`);
  }
  console.log(
    `Vendored Superpowers skills: ${superpowers.length}${superpowers.length > 0 ? ` (${superpowers.join(", ")})` : ""}`,
  );
}

async function cmdModels() {
  const { config, source } = loadProfiles();
  const providers = await discoverProviders();
  console.log(`Profiles (${source}):`);
  for (const [name, role] of Object.entries(config.roles)) {
    console.log(`  ${name}: ${role.description}`);
  }
  console.log("");
  for (const p of providers) {
    console.log(
      `[${p.runner}] status=${p.authStatus} models=${p.models.length}${p.fixCommand ? ` fix="${p.fixCommand}"` : ""}`,
    );
    for (const m of p.models) {
      console.log(`  ${m}`);
    }
  }
}

async function cmdRoute(argv: string[]) {
  const { flags, positionals } = parseArgs(argv);
  const task = positionals.join(" ").trim();
  if (!task) {
    console.error("Missing task text.");
    process.exitCode = 1;
    return;
  }
  const role = stringFlag(flags, "role") ?? "coder_routine";
  const { config } = loadProfiles();
  const routed = await classifyTask({
    task,
    role,
    cwd: process.cwd(),
    config,
    runTargetFn: defaultRunTarget,
  });
  console.log(JSON.stringify({ judge: routed.judge, selectedTarget: routed.chain[0], chain: routed.chain }, null, 2));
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
  console.log(`Installed global CLI: ${res.bin.path}`);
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

async function cmdUi(argv: string[]) {
  const { flags } = parseArgs(argv);
  const rawPort = stringFlag(flags, "port");
  const port = rawPort ? Number(rawPort) : 4173;
  const openBrowser = !boolFlag(flags, "no-open");

  const { startWebUiServer } = await import("./web/server.ts");
  const handle = await startWebUiServer({ port, openBrowser });
  console.log(`agent-mesh Web UI running at ${handle.url}`);
  console.log("Press Ctrl+C to stop.");

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      handle.stop();
      resolve();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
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
  const autoRoute = boolFlag(flags, "auto-route") || role === "auto";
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
      autoRoute,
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

    const judgeNote = res.judge
      ? ` judge=${res.judge.rawScore}->${res.judge.effectiveScore}`
      : "";
    console.log(
      `[agent-mesh] ok=${res.result.ok} runner=${res.result.runner} model=${res.result.model ?? "default"} durationMs=${res.result.durationMs} fallbackUsed=${res.fallbackUsed}${judgeNote}`,
    );
    if (res.result.authFixCommand) {
      console.error(`Auth fix: ${res.result.authFixCommand}`);
    }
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
    case "ui":
      await cmdUi(rest);
      break;
    case "tui": {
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
    case "route":
      await cmdRoute(rest);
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
