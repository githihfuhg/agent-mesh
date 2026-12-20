#!/usr/bin/env bun
import { resolveAttachments } from "./attachments.ts";
import {
  clearManualChatTitle,
  loadChatTitles,
  setManualChatTitle,
  syncHostChatTitles,
} from "./chat-titles.ts";
import {
  loadProfiles,
  resolveInheritanceConfig,
  resolveRouterConfig,
  resolveWorktreeConfig,
  RunnerKindSchema,
  VariantLevelSchema,
} from "./config.ts";
import { captureContextSnapshot, syncSkillsAcrossClients } from "./context.ts";
import {
  evaluateHookPayloadAsync,
  evaluatePreToolUseHook,
  type HookHarness,
} from "./hooks.ts";
import { initConfig, installAdapters, installHooks, runSetup } from "./installer.ts";
import { buildResearchPrompt } from "./mcp/server.ts";
import { applyPreset, deleteUserPreset, listPresets, saveUserPreset } from "./presets.ts";
import { discoverProviders } from "./providers.ts";
import { isCoolingDown, loadQuotaState } from "./quota.ts";
import { ensureFreshQuotaBudget, refreshQuotaBudget } from "./quota-monitor.ts";
import { formatPoolShortLabel } from "./quota-pools.ts";
import { classifyTask } from "./router.ts";
import { defaultRunTarget, executeWithFallback } from "./runners/index.ts";
import { listLiveRuns, summarizeChats } from "./runs.ts";
import { listVendoredSuperpowers, syncSuperpowers } from "./superpowers.ts";
import type { RunnerKind, VariantLevel } from "./types.ts";
import {
  createIsolatedWorktree,
  finalizeIsolatedWorktree,
  listManagedWorktrees,
  pruneManagedWorktrees,
  removeIsolatedWorktree,
} from "./worktree.ts";

interface ParsedFlags {
  flags: Record<string, string | boolean>;
  multi: Record<string, string[]>;
  positionals: string[];
}

const BOOLEAN_FLAGS = new Set([
  "no-open",
  "force",
  "antigravity",
  "opencode",
  "codex",
  "claude",
  "auto-route",
  "no-inherit",
  "worktree",
  "keep-worktree",
  "branches",
]);

function parseArgs(argv: string[]): ParsedFlags {
  const flags: Record<string, string | boolean> = {};
  const multi: Record<string, string[]> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "-f") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Flag -f requires a file path argument.");
      }
      flags.file = next;
      (multi.file ??= []).push(next);
      i++;
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    const eq = key.indexOf("=");
    if (eq !== -1) {
      const name = key.slice(0, eq);
      const val = key.slice(eq + 1);
      flags[name] = val;
      (multi[name] ??= []).push(val);
      continue;
    }
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      (multi[key] ??= []).push(next);
      i++;
    } else {
      flags[key] = true;
    }
  }

  return { flags, multi, positionals };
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
  agent-mesh setup [--antigravity] [--opencode] [--codex] [--claude] [--force]
  agent-mesh status
  agent-mesh quota [--refresh] [--json]
  agent-mesh models
  agent-mesh presets [list|use <id>|save <id> [--name <n>] [--description <d>]|delete <id>]
  agent-mesh chats [list|rename <chatId|prefix> "<title>"|reset <chatId|prefix>|sync]
  agent-mesh hook <antigravity|claude|codex|opencode> [pre-tool]
  agent-mesh install-hooks [--antigravity] [--opencode] [--codex] [--claude]
  agent-mesh route [--role <r>] "<task>"
  agent-mesh sync-context
  agent-mesh worktrees [list|clean] [--branches] [--older-than <hours>]
  agent-mesh init-config [--force]
  agent-mesh install-adapters [--antigravity] [--opencode] [--codex] [--claude] [--force]
  agent-mesh sync-superpowers [--ref <branch-or-tag>]
  agent-mesh research --cwd <dir> [--role <r>] [--runner <runner>] [--model <p/m>] [--variant <v>] [--skill <name>] [--no-inherit] "<query>"
  agent-mesh delegate --cwd <dir> [--role <r|auto|ui_design>] [--auto-route] [--runner <runner>] [--model <p/m>] [--variant <v>] [--skill <name>] [--no-inherit] [--worktree] [--keep-worktree] "<task>"
`);
}

async function cmdStatus() {
  const { config, source } = loadProfiles();
  const router = resolveRouterConfig(config);
  const inheritance = resolveInheritanceConfig(config);
  const worktreePolicy = resolveWorktreeConfig(config);
  const context = captureContextSnapshot({ cwd: process.cwd(), inheritance });
  const worktrees = listManagedWorktrees();
  const quota = loadQuotaState();
  const now = Date.now();
  const cooling = Object.values(quota).filter((entry) => isCoolingDown(entry, now));
  const authBlocks = Object.values(quota).filter((entry) => entry.authError);
  const providers = await discoverProviders();
  const superpowers = listVendoredSuperpowers();

  console.log(`Profiles source: ${source}`);
  if (config.activePreset) {
    console.log(`Active preset: ${config.activePreset}`);
  }
  console.log(`Default timeout: ${config.defaultTimeoutMs}ms`);
  console.log(
    `Complexity router: ${router.enabled ? "enabled" : "disabled"} (judge=${router.judge.runner}:${router.judge.model ?? "default"})`,
  );
  if (router.uiRoute) {
    console.log(
      `UI/Design route: ${router.uiRoute.enabled ? "enabled" : "disabled"} (${router.uiRoute.target.runner}:${router.uiRoute.target.model ?? "default"})`,
    );
  }
  console.log(
    `Context inheritance: ${inheritance.enabled ? "enabled" : "disabled"} (${context.skills.length} skills, ${context.mcpServers.filter((m) => m.portable && !m.excluded).length}/${context.mcpServers.length} portable MCPs)`,
  );
  console.log(
    `Worktree policy: cleanup=${worktreePolicy.alwaysCleanupDirectory} | lingering=${worktrees.length}`,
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
    quotaState: loadQuotaState(),
    recordQuota: true,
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

function cmdInstallAdapters(opts: {
  antigravity: boolean;
  opencode: boolean;
  codex: boolean;
  claude: boolean;
  force: boolean;
}) {
  const res = installAdapters(opts);
  for (const line of res.actions) {
    console.log(line);
  }
}

function cmdInstallHooks(opts: {
  antigravity: boolean;
  opencode: boolean;
  codex: boolean;
  claude: boolean;
}) {
  const res = installHooks(opts);
  for (const line of res.actions) {
    console.log(line);
  }
}

async function cmdHook(argv: string[]) {
  const harness = argv[0] as HookHarness | undefined;
  if (!harness || !["antigravity", "claude", "codex", "opencode"].includes(harness)) {
    console.log("{}");
    return;
  }

  let raw = "";
  try {
    raw = await new Response(Bun.stdin.stream()).text();
  } catch {
    raw = "";
  }

  let payload: unknown = {};
  if (raw.trim()) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = {};
    }
  }

  const isPreToolArg = argv[1] === "pre-tool";
  const payloadRec =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  const isPreToolEvent =
    payloadRec?.hookEventName === "PreToolUse" || payloadRec?.hook_event_name === "PreToolUse";

  try {
    const out =
      isPreToolArg || isPreToolEvent
        ? evaluatePreToolUseHook(harness, payload)
        : await evaluateHookPayloadAsync(harness, payload);
    console.log(JSON.stringify(out));
  } catch {
    // Hooks always fail open so host harnesses are never blocked.
    console.log("{}");
  }
}

function cmdSetup(opts: {
  antigravity: boolean;
  opencode: boolean;
  codex: boolean;
  claude: boolean;
  force: boolean;
}) {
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
  const { flags, multi, positionals } = parseArgs(argv);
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
  const noInherit = boolFlag(flags, "no-inherit");
  const skills = (multi.skill ?? [])
    .flatMap((item) => item.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  const rawFiles = [...(multi.file ?? []), ...(multi.attachment ?? [])];
  const attachments = resolveAttachments(rawFiles, cwd);

  const runner: RunnerKind | undefined = rawRunner ? RunnerKindSchema.parse(rawRunner) : undefined;
  const variant: VariantLevel | undefined = rawVariant
    ? VariantLevelSchema.parse(rawVariant)
    : undefined;

  const { config } = loadProfiles();
  const worktreePolicy = resolveWorktreeConfig(config);
  let wt: Awaited<ReturnType<typeof createIsolatedWorktree>> | null = null;

  try {
    let execCwd = cwd;
    if (op === "delegate" && useWorktree) {
      wt = await createIsolatedWorktree(cwd, promptText.slice(0, 48), {
        autoPruneStaleHours: worktreePolicy.autoPruneStaleHours,
      });
      execCwd = wt.worktreePath;
    }

    const res = await executeWithFallback({
      op,
      role,
      prompt: op === "research" ? buildResearchPrompt(promptText) : promptText,
      cwd: execCwd,
      autoRoute,
      ...(skills.length > 0 ? { skills } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(noInherit ? { inheritContext: false } : {}),
      ...(op === "research" ? { readOnly: true } : {}),
      override: {
        ...(runner ? { runner } : {}),
        ...(model ? { model } : {}),
        ...(variant ? { variant } : {}),
      },
      config,
    });

    if (wt) {
      const finalized = await finalizeIsolatedWorktree(wt, {
        keepWorktree,
        alwaysCleanupDirectory: worktreePolicy.alwaysCleanupDirectory,
        deleteEmptyBranch: worktreePolicy.deleteEmptyBranch,
      });
      console.log(
        `[worktree] branch=${finalized.branch} cleanedUp=${finalized.cleanedUp} hasChanges=${finalized.hasChanges} autoCommitted=${finalized.autoCommitted}`,
      );
      if (finalized.diffStat) console.log(finalized.diffStat);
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
        codex: boolFlag(flags, "codex"),
        claude: boolFlag(flags, "claude"),
        force: boolFlag(flags, "force"),
      });
      break;
    }
    case "status":
      await cmdStatus();
      break;
    case "quota": {
      const { flags } = parseArgs(rest);
      const refresh = boolFlag(flags, "refresh");
      const asJson = boolFlag(flags, "json");
      const { config } = loadProfiles();
      const budget = refresh
        ? await refreshQuotaBudget({ force: true, config })
        : await ensureFreshQuotaBudget({ config });
      if (asJson) {
        console.log(JSON.stringify(budget, null, 2));
        break;
      }
      console.log(`Quota & Concurrency Budget (updated ${budget.updatedAt}):`);
      for (const p of Object.values(budget.pools)) {
        const label = `${formatPoolShortLabel(p.poolId)} (${p.poolId})`.padEnd(32);
        const rem =
          p.remainingPct !== null
            ? `${p.remainingPct.toFixed(1)}% ${p.window}`.padEnd(14)
            : "n/a".padEnd(14);
        const burn =
          p.burnRatePctPerHour !== null
            ? `${p.burnRatePctPerHour}%/h${p.timeToExhaustionHours !== null ? ` (TTE ${p.timeToExhaustionHours}h)` : ""}`.padEnd(
                22,
              )
            : "-".padEnd(22);
        const resetStr = p.resetAt
          ? `resets ${new Date(p.resetAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`.padEnd(
              15,
            )
          : "-".padEnd(15);
        const slots = `slots ${p.activeSlots}/${p.allowedConcurrency} (max ${p.maxConcurrency})`.padEnd(
          22,
        );
        const note = p.reason ? ` — ${p.reason}` : "";
        console.log(`  ${label} ${rem} ${burn} ${resetStr} ${slots} [${p.state}]${note}`);
      }
      break;
    }
    case "models":
      await cmdModels();
      break;
    case "preset":
    case "presets": {
      const { flags, positionals } = parseArgs(rest);
      const sub = positionals[0] ?? "list";
      if (sub === "list") {
        const presets = listPresets();
        if (flags.json) {
          console.log(JSON.stringify(presets.map(({ id, name, active }) => ({ id, name, active }))));
          break;
        }
        if (presets.length === 0) {
          console.log("No presets found.");
        } else {
          for (const p of presets) {
            const mark = p.active ? "*" : " ";
            console.log(`${mark} ${p.id} [${p.source}] — ${p.name}`);
            console.log(`    ${p.description}`);
            console.log(
              `    judge=${p.judgeModel ?? "—"} | s2=${p.scoreHeads["2"]} | s3=${p.scoreHeads["3"]} | s4=${p.scoreHeads["4"]} | s5=${p.scoreHeads["5"]} | ui=${p.uiTarget ?? "—"}`,
            );
          }
        }
      } else if (sub === "use" || sub === "apply") {
        const id = positionals[1];
        if (!id) {
          console.error("Usage: agent-mesh presets use <preset-id>");
          process.exitCode = 1;
          break;
        }
        const applied = applyPreset(id);
        console.log(`Applied preset "${applied.preset.id}" (${applied.preset.name}) -> ${applied.savedTo}`);
      } else if (sub === "save") {
        const id = positionals[1];
        if (!id) {
          console.error('Usage: agent-mesh presets save <preset-id> [--name "..."] [--description "..."]');
          process.exitCode = 1;
          break;
        }
        const saved = saveUserPreset(id, {
          name: stringFlag(flags, "name"),
          description: stringFlag(flags, "description"),
        });
        console.log(`Saved preset "${saved.preset.id}" -> ${saved.savedTo}`);
      } else if (sub === "delete" || sub === "rm") {
        const id = positionals[1];
        if (!id) {
          console.error("Usage: agent-mesh presets delete <preset-id>");
          process.exitCode = 1;
          break;
        }
        const res = deleteUserPreset(id);
        console.log(
          res.resetToBuiltin
            ? `Removed custom override "${res.deleted}" (reverted to built-in preset).`
            : `Deleted custom preset "${res.deleted}".`,
        );
      } else {
        // Convenience: `agent-mesh presets antigravity-100`
        const applied = applyPreset(sub);
        console.log(`Applied preset "${applied.preset.id}" (${applied.preset.name}) -> ${applied.savedTo}`);
      }
      break;
    }
    case "chats": {
      const { positionals } = parseArgs(rest);
      const sub = positionals[0] ?? "list";
      const allRuns = listLiveRuns({ scope: "global" });
      const knownChatIds = Array.from(
        new Set(allRuns.map((r) => r.chatId?.trim()).filter((id): id is string => Boolean(id))),
      );

      const resolveChatArg = (arg: string): string | null => {
        const trimmed = arg.trim();
        if (!trimmed) return null;
        if (knownChatIds.includes(trimmed)) return trimmed;
        const stored = Object.keys(loadChatTitles());
        const pool = Array.from(new Set([...knownChatIds, ...stored]));
        const matches = pool.filter((id) => id.startsWith(trimmed));
        if (matches.length === 1) return matches[0]!;
        if (matches.length > 1) {
          console.error(`Ambiguous chat prefix "${trimmed}" matches: ${matches.join(", ")}`);
          process.exitCode = 1;
          return null;
        }
        return trimmed;
      };

      if (sub === "sync") {
        const { titles, updated } = await syncHostChatTitles(knownChatIds, { force: true });
        const summaries = summarizeChats(allRuns, titles);
        console.log(`Synced chat titles (${updated} updated, ${summaries.length} chat groups).`);
        for (const c of summaries) {
          const idDisplay = c.chatId ?? "__unassigned__";
          const src = c.titleSource ? ` [${c.titleSource}]` : "";
          console.log(`- ${c.label}${src} (${c.totalCount} runs) id=${idDisplay}`);
        }
      } else if (sub === "rename") {
        const rawId = positionals[1];
        const title = positionals.slice(2).join(" ").trim();
        if (!rawId || !title) {
          console.error('Usage: agent-mesh chats rename <chatId|prefix> "<title>"');
          process.exitCode = 1;
          break;
        }
        const resolvedId = resolveChatArg(rawId);
        if (!resolvedId) break;
        const entry = setManualChatTitle(resolvedId, title);
        if (!entry) {
          console.error("Failed to save chat title.");
          process.exitCode = 1;
        } else {
          console.log(`Renamed ${resolvedId} -> "${entry.title}" [manual]`);
        }
      } else if (sub === "reset" || sub === "clear") {
        const rawId = positionals[1];
        if (!rawId) {
          console.error("Usage: agent-mesh chats reset <chatId|prefix>");
          process.exitCode = 1;
          break;
        }
        const resolvedId = resolveChatArg(rawId);
        if (!resolvedId) break;
        clearManualChatTitle(resolvedId);
        const { titles } = await syncHostChatTitles([resolvedId], { force: true });
        const next = titles[resolvedId];
        console.log(
          next
            ? `Reset ${resolvedId} -> "${next.title}" [${next.source}]`
            : `Cleared custom title for ${resolvedId} (reverted to automatic).`,
        );
      } else {
        const { titles } = await syncHostChatTitles(knownChatIds);
        const summaries = summarizeChats(allRuns, titles);
        if (summaries.length === 0) {
          console.log("No tracked chats found.");
        } else {
          for (const c of summaries) {
            const idDisplay = c.chatId ?? "__unassigned__";
            const src = c.titleSource ? ` [${c.titleSource}]` : "";
            const running = c.runningCount > 0 ? `, ${c.runningCount} running` : "";
            console.log(`- ${c.label}${src} (${c.totalCount} runs${running}) id=${idDisplay}`);
          }
        }
      }
      break;
    }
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
        codex: boolFlag(flags, "codex"),
        claude: boolFlag(flags, "claude"),
        force: boolFlag(flags, "force"),
      });
      break;
    }
    case "install-hooks": {
      const { flags } = parseArgs(rest);
      cmdInstallHooks({
        antigravity: boolFlag(flags, "antigravity"),
        opencode: boolFlag(flags, "opencode"),
        codex: boolFlag(flags, "codex"),
        claude: boolFlag(flags, "claude"),
      });
      break;
    }
    case "hook":
      await cmdHook(rest);
      // Flush stdout, then exit immediately: a timed-out judge child subprocess must never
      // keep the hook CLI alive past the host's 14s/15s deadline.
      await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
      process.exit(0);
      break;
    case "sync-superpowers": {
      const { flags } = parseArgs(rest);
      await cmdSyncSuperpowers(stringFlag(flags, "ref"));
      break;
    }
    case "sync-context": {
      const { config } = loadProfiles();
      const inheritance = resolveInheritanceConfig(config);
      const synced = syncSkillsAcrossClients({ extraDirs: inheritance.extraSkillDirs });
      const snap = captureContextSnapshot({ cwd: process.cwd(), inheritance });
      console.log(
        `Synced ${synced.synced.length} skill link(s), skipped ${synced.skipped.length}.`,
      );
      for (const item of synced.synced) {
        console.log(`  - ${item.action}: ${item.skill} -> ${item.target}`);
      }
      console.log(
        `Discovered MCP servers: ${snap.mcpServers.map((m) => `${m.name}(${m.portable ? "portable" : "host-only"})`).join(", ") || "none"}`,
      );
      break;
    }
    case "worktrees": {
      const { flags, positionals } = parseArgs(rest);
      const sub = positionals[0] ?? "list";
      if (sub === "clean") {
        const hoursRaw = stringFlag(flags, "older-than");
        const maxAgeMs = hoursRaw ? Number(hoursRaw) * 3600_000 : undefined;
        const res = await pruneManagedWorktrees({
          deleteBranches: boolFlag(flags, "branches"),
          ...(maxAgeMs !== undefined && Number.isFinite(maxAgeMs) ? { maxAgeMs } : {}),
        });
        console.log(
          `Removed ${res.removedCount} worktree(s), freed ${(res.freedBytes / 1024).toFixed(1)} KB.`,
        );
        if (res.errors.length > 0) {
          for (const err of res.errors) console.error(`  - ${err.path}: ${err.error}`);
        }
      } else {
        const list = listManagedWorktrees();
        if (list.length === 0) {
          console.log("No managed worktrees present.");
        } else {
          for (const w of list) {
            const kb = (w.sizeBytes / 1024).toFixed(1);
            const mins = Math.round(w.ageMs / 60_000);
            console.log(
              `- ${w.name} (${kb} KB, ${mins}m old${w.orphaned ? ", orphaned" : ""}) branch=${w.branch ?? "?"} path=${w.worktreePath}`,
            );
          }
        }
      }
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
