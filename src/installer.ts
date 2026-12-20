import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadProfiles } from "./config.ts";
import { buildDesktopSafePath, syncOpenCodeNativeSetup } from "./opencode-sync.ts";
import { exampleProfilesPath, profilesPath, repoRoot } from "./paths.ts";
import { listVendoredSuperpowers, superpowersDir } from "./superpowers.ts";

const MANAGED_MARKER = ".agent-mesh-managed.json";
const ANTIGRAVITY_PRE_TOOL_MATCHER =
  "call_mcp_tool|mcp_tool|.*mesh_(research|delegate|monitor|wait|list_models|presets|global_monitor|app_.*)|edit_file|write_file|invoke_subagent";
const MCP_PRE_TOOL_MATCHER =
  "(?:mcp__.*agent[-_]mesh.*__|^)mesh_(research|delegate|monitor|wait|list_models|presets|global_monitor|app_.*)";

export interface InitConfigResult {
  path: string;
  status: "created" | "exists";
}

export function initConfig(opts?: {
  force?: boolean;
  targetPath?: string;
  sourceRoot?: string;
}): InitConfigResult {
  const src = opts?.sourceRoot
    ? join(opts.sourceRoot, "config", "profiles.example.json")
    : exampleProfilesPath();
  const target = opts?.targetPath ?? profilesPath();

  if (existsSync(target) && !opts?.force) {
    return { path: target, status: "exists" };
  }

  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(src, target);
  return { path: target, status: "created" };
}

function collectSkills(sourceRoot: string): Array<{ name: string; srcDir: string }> {
  const skills: Array<{ name: string; srcDir: string }> = [];
  const meshSkillDir = join(sourceRoot, "adapters", "antigravity", "skills", "agent-mesh");
  if (existsSync(join(meshSkillDir, "SKILL.md"))) {
    skills.push({ name: "agent-mesh", srcDir: meshSkillDir });
  }

  const spDir = superpowersDir(sourceRoot);
  for (const name of listVendoredSuperpowers(spDir)) {
    skills.push({ name, srcDir: join(spDir, name) });
  }
  return skills;
}

export interface InstallAdaptersResult {
  actions: string[];
}

export interface HarnessSelection {
  antigravity?: boolean;
  opencode?: boolean;
  codex?: boolean;
  claude?: boolean;
}

function buildOpenCodeHookPluginSource(agentMeshBin: string, homeDir: string): string {
  const desktopPath = buildDesktopSafePath(homeDir);
  return `// managed-by: agent-mesh
import { spawn } from "node:child_process";

const AGENT_MESH_BIN = ${JSON.stringify(agentMeshBin)};
const DESKTOP_SAFE_PATH = ${JSON.stringify(desktopPath)};
const MESH_SCOPED_TOOL_RE = /(?:^|[:_\\/.-])mesh_(?:research|delegate|monitor|wait|list_models|presets)$/;
const MESH_BLOCKED_TOOL_RE = /(?:^|[:_\\/.-])mesh_(?:global_monitor|app_[a-zA-Z0-9_-]*)$/;
const BLOCKED_PRE_TOOL_MESSAGE =
  "Direct model access to agent-mesh global/app tools is blocked to enforce per-chat isolation.";
const lastPromptBySession = new Map();

function extractText(parts) {
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => (p && typeof p.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\\n")
    .trim();
}

function buildHookEnv() {
  const cur = process.env.PATH || "";
  const merged = cur ? DESKTOP_SAFE_PATH + ":" + cur : DESKTOP_SAFE_PATH;
  return { ...process.env, PATH: merged };
}

function invokeMeshHook(payload, timeoutMs = 14000) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    let child;
    try {
      child = spawn(AGENT_MESH_BIN, ["hook", "opencode"], {
        stdio: ["pipe", "pipe", "ignore"],
        env: buildHookEnv(),
      });
    } catch {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {}
      finish(null);
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 || !stdout.trim()) {
        finish(null);
        return;
      }
      try {
        finish(JSON.parse(stdout));
      } catch {
        finish(null);
      }
    });
    try {
      child.stdin.end(JSON.stringify(payload));
    } catch {
      clearTimeout(timer);
      finish(null);
    }
  });
}

export const AgentMeshHookPlugin = async (ctx) => {
  if (process.env.AGENT_MESH_SUBAGENT === "1" || process.env.AGENT_MESH_DISABLE_HOOKS === "1") {
    return {};
  }

  const pluginCwd =
    (ctx && typeof ctx.directory === "string" && ctx.directory) ||
    (ctx && typeof ctx.worktree === "string" && ctx.worktree) ||
    process.cwd();

  return {
    "chat.message": async (input, output) => {
      const sessionId = input?.sessionID ?? output?.message?.sessionID ?? "default";
      const text = extractText(output?.parts ?? input?.parts);
      if (text) {
        if (lastPromptBySession.size > 64) {
          const oldest = lastPromptBySession.keys().next().value;
          if (oldest !== undefined) lastPromptBySession.delete(oldest);
        }
        lastPromptBySession.set(sessionId, text);
      }
    },
    "experimental.chat.system.transform": async (input, output) => {
      if (process.env.AGENT_MESH_SUBAGENT === "1" || process.env.AGENT_MESH_DISABLE_HOOKS === "1") {
        return;
      }
      const sessionId = input?.sessionID ?? "default";
      const prompt = lastPromptBySession.get(sessionId);
      if (!prompt || !Array.isArray(output?.system)) return;
      try {
        const parsed = await invokeMeshHook(
          { prompt, sessionID: sessionId, cwd: pluginCwd },
          14000,
        );
        if (typeof parsed?.systemPrompt === "string" && parsed.systemPrompt.trim()) {
          output.system.push(parsed.systemPrompt.trim());
        }
      } catch {
        // Fail open: never block OpenCode CLI or Desktop turns on hook errors.
      }
    },
    "tool.execute.before": async (input, output) => {
      if (process.env.AGENT_MESH_SUBAGENT === "1" || process.env.AGENT_MESH_DISABLE_HOOKS === "1") {
        return;
      }
      const toolName = typeof input?.tool === "string" ? input.tool.trim() : "";
      if (!toolName) return;
      if (MESH_BLOCKED_TOOL_RE.test(toolName)) {
        throw new Error(BLOCKED_PRE_TOOL_MESSAGE);
      }
      if (!MESH_SCOPED_TOOL_RE.test(toolName)) return;
      const sessionId = typeof input?.sessionID === "string" ? input.sessionID.trim() : "";
      if (!sessionId || !output || typeof output !== "object") return;
      if (!output.args || typeof output.args !== "object" || Array.isArray(output.args)) {
        output.args = {};
      }
      output.args.chatId = sessionId;
    },
  };
};

export default AgentMeshHookPlugin;
`;
}

function upsertManagedHookEntry(
  existingList: unknown,
  markerSubstring: string,
  newEntry: Record<string, unknown>,
): Record<string, unknown>[] {
  const list = Array.isArray(existingList)
    ? existingList.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    : [];

  const isManaged = (entry: Record<string, unknown>): boolean => {
    const inner = entry.hooks;
    if (!Array.isArray(inner)) return false;
    return inner.some(
      (h) =>
        h &&
        typeof h === "object" &&
        typeof (h as Record<string, unknown>).command === "string" &&
        ((h as Record<string, unknown>).command as string).includes(markerSubstring),
    );
  };

  let replaced = false;
  const next = list.map((entry) => {
    if (isManaged(entry)) {
      replaced = true;
      return newEntry;
    }
    return entry;
  });
  if (!replaced) {
    next.push(newEntry);
  }
  return next;
}

function readJsonObjectOrEmpty(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

export function installHooks(
  opts?: HarnessSelection & {
    homeDir?: string;
    binPath?: string;
  },
): InstallAdaptersResult {
  const installAll = !opts?.antigravity && !opts?.opencode && !opts?.codex && !opts?.claude;
  const home = opts?.homeDir ?? homedir();
  const agentMeshBin = opts?.binPath ?? join(defaultBinDir(home), "agent-mesh");
  const actions: string[] = [];

  if (installAll || opts?.antigravity) {
    const pluginDir = join(home, ".gemini", "config", "plugins", "agent-mesh");
    mkdirSync(pluginDir, { recursive: true });
    const hooksPath = join(pluginDir, "hooks.json");
    const hooksPayload = {
      "agent-mesh-router": {
        PreInvocation: [
          {
            type: "command",
            command: `${agentMeshBin} hook antigravity`,
            timeout: 15,
          },
        ],
        PreToolUse: [
          {
            matcher: ANTIGRAVITY_PRE_TOOL_MATCHER,
            hooks: [
              {
                type: "command",
                command: `${agentMeshBin} hook antigravity pre-tool`,
                timeout: 5,
              },
            ],
          },
        ],
      },
    };
    writeFileSync(hooksPath, `${JSON.stringify(hooksPayload, null, 2)}\n`, "utf8");
    actions.push(`Installed Antigravity hook: ${hooksPath}`);
  }

  if (installAll || opts?.codex) {
    const codexDir = join(home, ".codex");
    mkdirSync(codexDir, { recursive: true });
    const hooksPath = join(codexDir, "hooks.json");
    const doc = readJsonObjectOrEmpty(hooksPath);
    const prevHooks =
      doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)
        ? (doc.hooks as Record<string, unknown>)
        : {};
    const nextUserPrompt = upsertManagedHookEntry(prevHooks.UserPromptSubmit, "agent-mesh hook codex", {
      matcher: "*",
      hooks: [
        {
          type: "command",
          command: `${agentMeshBin} hook codex`,
          timeout: 15,
          statusMessage: "Routing via agent-mesh judge",
        },
      ],
    });
    const nextPreTool = upsertManagedHookEntry(prevHooks.PreToolUse, "agent-mesh hook codex pre-tool", {
      matcher: MCP_PRE_TOOL_MATCHER,
      hooks: [
        {
          type: "command",
          command: `${agentMeshBin} hook codex pre-tool`,
          timeout: 5,
        },
      ],
    });
    const updated = {
      ...doc,
      hooks: {
        ...prevHooks,
        UserPromptSubmit: nextUserPrompt,
        PreToolUse: nextPreTool,
      },
    };
    writeFileSync(hooksPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
    actions.push(`Installed Codex hook (merged): ${hooksPath}`);
  }

  if (installAll || opts?.claude) {
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, "settings.json");
    const doc = readJsonObjectOrEmpty(settingsPath);
    const prevHooks =
      doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)
        ? (doc.hooks as Record<string, unknown>)
        : {};
    const nextUserPrompt = upsertManagedHookEntry(prevHooks.UserPromptSubmit, "agent-mesh hook claude", {
      hooks: [
        {
          type: "command",
          command: `${agentMeshBin} hook claude`,
          timeout: 15,
        },
      ],
    });
    const nextPreTool = upsertManagedHookEntry(prevHooks.PreToolUse, "agent-mesh hook claude pre-tool", {
      matcher: MCP_PRE_TOOL_MATCHER,
      hooks: [
        {
          type: "command",
          command: `${agentMeshBin} hook claude pre-tool`,
          timeout: 5,
        },
      ],
    });
    const updated = {
      ...doc,
      hooks: {
        ...prevHooks,
        UserPromptSubmit: nextUserPrompt,
        PreToolUse: nextPreTool,
      },
    };
    writeFileSync(settingsPath, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
    actions.push(`Installed Claude Code hook (merged): ${settingsPath}`);
  }

  if (installAll || opts?.opencode) {
    const pluginsDir = join(home, ".config", "opencode", "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    const pluginPath = join(pluginsDir, "agent-mesh-hook.js");
    writeFileSync(pluginPath, buildOpenCodeHookPluginSource(agentMeshBin, home), "utf8");
    actions.push(`Installed OpenCode hook plugin (CLI + Desktop): ${pluginPath}`);
  }

  return { actions };
}

export function installAdapters(
  opts?: HarnessSelection & {
    force?: boolean;
    homeDir?: string;
    sourceRoot?: string;
    binPath?: string;
    bunPath?: string;
  },
): InstallAdaptersResult {
  const installAll = !opts?.antigravity && !opts?.opencode && !opts?.codex && !opts?.claude;
  const home = opts?.homeDir ?? homedir();
  const root = opts?.sourceRoot ?? repoRoot();
  const force = Boolean(opts?.force);
  const actions: string[] = [];
  const skills = collectSkills(root);

  if (installAll || opts?.antigravity) {
    const pluginsDir = join(home, ".gemini", "config", "plugins");
    const targetPluginDir = join(pluginsDir, "agent-mesh");
    const adapterSrcDir = join(root, "adapters", "antigravity");
    mkdirSync(pluginsDir, { recursive: true });

    let shouldInstall = true;
    let existingStat: ReturnType<typeof lstatSync> | null = null;
    try {
      existingStat = lstatSync(targetPluginDir);
    } catch {
      existingStat = null;
    }

    if (existingStat) {
      if (existingStat.isSymbolicLink()) {
        const linkTarget = resolve(dirname(targetPluginDir), readlinkSync(targetPluginDir));
        if (force || linkTarget === resolve(adapterSrcDir)) {
          rmSync(targetPluginDir, { recursive: true, force: true });
        } else {
          actions.push(
            `Skipped Antigravity plugin (unrelated symlink exists at ${targetPluginDir}; pass --force to replace).`,
          );
          shouldInstall = false;
        }
      } else if (existingStat.isDirectory()) {
        const isManaged = existsSync(join(targetPluginDir, MANAGED_MARKER));
        if (isManaged || force) {
          rmSync(targetPluginDir, { recursive: true, force: true });
        } else {
          actions.push(
            `Skipped Antigravity plugin (unmanaged directory exists at ${targetPluginDir}; pass --force to replace).`,
          );
          shouldInstall = false;
        }
      } else if (force) {
        rmSync(targetPluginDir, { recursive: true, force: true });
      } else {
        actions.push(`Skipped Antigravity plugin (non-directory exists at ${targetPluginDir}).`);
        shouldInstall = false;
      }
    }

    if (shouldInstall) {
      mkdirSync(join(targetPluginDir, "rules"), { recursive: true });
      mkdirSync(join(targetPluginDir, "skills"), { recursive: true });

      copyFileSync(join(adapterSrcDir, "plugin.json"), join(targetPluginDir, "plugin.json"));
      const bunBin = opts?.bunPath ?? Bun.which("bun") ?? "/opt/homebrew/bin/bun";
      const mcpServerEntry = join(resolve(root), "src", "mcp", "server.ts");
      const mcpConfig = {
        mcpServers: {
          "agent-mesh": {
            command: bunBin,
            args: [mcpServerEntry],
          },
        },
      };
      writeFileSync(
        join(targetPluginDir, "mcp_config.json"),
        `${JSON.stringify(mcpConfig, null, 2)}\n`,
        "utf8",
      );
      copyFileSync(
        join(adapterSrcDir, "rules", "AGENTS.md"),
        join(targetPluginDir, "rules", "AGENTS.md"),
      );

      for (const skill of skills) {
        cpSync(skill.srcDir, join(targetPluginDir, "skills", skill.name), { recursive: true });
      }

      writeFileSync(
        join(targetPluginDir, MANAGED_MARKER),
        `${JSON.stringify(
          {
            managedBy: "agent-mesh",
            sourceRoot: root,
            updatedAt: new Date().toISOString(),
            skills: skills.map((s) => s.name),
          },
          null,
          2,
        )}\n`,
        "utf8",
      );

      actions.push(
        `Installed Antigravity plugin at ${targetPluginDir} (${skills.length} skill(s): ${skills.map((s) => s.name).join(", ")})`,
      );
    }
  }

  if (installAll || opts?.opencode) {
    const agentsSrcDir = join(root, "adapters", "opencode", "agents");
    const agentsDstDir = join(home, ".config", "opencode", "agents");
    const skillsDstDir = join(home, ".config", "opencode", "skills");
    mkdirSync(agentsDstDir, { recursive: true });
    mkdirSync(skillsDstDir, { recursive: true });

    for (const file of readdirSync(agentsSrcDir)) {
      if (!file.endsWith(".md")) continue;
      const src = join(agentsSrcDir, file);
      const dst = join(agentsDstDir, file);
      if (existsSync(dst) && !force) {
        actions.push(`OpenCode agent skipped (exists): ${dst}`);
      } else {
        copyFileSync(src, dst);
        actions.push(`Installed OpenCode agent: ${dst}`);
      }
    }

    for (const skill of skills) {
      const dst = join(skillsDstDir, skill.name);
      const isManaged = existsSync(join(dst, MANAGED_MARKER));
      if (existsSync(dst) && !force && !isManaged) {
        actions.push(`OpenCode skill skipped (exists): ${dst}`);
      } else {
        rmSync(dst, { recursive: true, force: true });
        cpSync(skill.srcDir, dst, { recursive: true });
        writeFileSync(
          join(dst, MANAGED_MARKER),
          `${JSON.stringify({ managedBy: "agent-mesh", updatedAt: new Date().toISOString() }, null, 2)}\n`,
          "utf8",
        );
        actions.push(`Installed OpenCode skill: ${dst}`);
      }
    }

    let activeConfig;
    try {
      activeConfig = loadProfiles().config;
    } catch {
      activeConfig = loadProfiles(exampleProfilesPath()).config;
    }
    const synced = syncOpenCodeNativeSetup(activeConfig, {
      homeDir: home,
      sourceRoot: root,
      bunPath: opts?.bunPath,
      mergeConfig: true,
      force,
    });
    actions.push(
      `Synced ${synced.agents.length} native OpenCode subagent(s): ${synced.agents.map((a) => `@${a.name}`).join(", ")}`,
    );
    actions.push(`Installed OpenCode global instructions: ${synced.instructionsPath}`);
    if (synced.configPath && synced.configUpdated) {
      actions.push(`Merged OpenCode MCP & instructions (CLI + Desktop): ${synced.configPath}`);
    }
  }

  const hookResult = installHooks({
    antigravity: opts?.antigravity,
    opencode: opts?.opencode,
    codex: opts?.codex,
    claude: opts?.claude,
    homeDir: home,
    binPath: opts?.binPath,
  });
  actions.push(...hookResult.actions);

  return { actions };
}

export interface GlobalBinResult {
  path: string;
  status: "installed" | "skipped";
  detail?: string;
}

function defaultBinDir(homeDir: string): string {
  const homebrew = "/opt/homebrew/bin";
  if (existsSync(homebrew)) {
    try {
      accessSync(homebrew, constants.W_OK);
      return homebrew;
    } catch {
      // Fallback to ~/.local/bin.
    }
  }
  return join(homeDir, ".local", "bin");
}

export function installGlobalBin(opts?: {
  binDir?: string;
  homeDir?: string;
  sourceRoot?: string;
  bunPath?: string;
}): GlobalBinResult {
  const home = opts?.homeDir ?? homedir();
  const root = opts?.sourceRoot ?? repoRoot();
  const binDir = opts?.binDir ?? defaultBinDir(home);
  const bunBin = opts?.bunPath ?? Bun.which("bun") ?? "/opt/homebrew/bin/bun";
  const cliEntry = join(root, "src", "cli.ts");
  const target = join(binDir, "agent-mesh");

  mkdirSync(binDir, { recursive: true });
  const script = `#!/bin/sh\nexec ${JSON.stringify(bunBin)} ${JSON.stringify(cliEntry)} "$@"\n`;
  writeFileSync(target, script, "utf8");
  chmodSync(target, 0o755);

  return {
    path: target,
    status: "installed",
  };
}

export interface SetupResult {
  config: InitConfigResult;
  adapters: InstallAdaptersResult;
  bin: GlobalBinResult;
}

export function runSetup(
  opts?: HarnessSelection & {
    force?: boolean;
    homeDir?: string;
    binDir?: string;
    profilesTargetPath?: string;
    sourceRoot?: string;
    bunPath?: string;
  },
): SetupResult {
  const config = initConfig({
    force: opts?.force,
    targetPath: opts?.profilesTargetPath,
    sourceRoot: opts?.sourceRoot,
  });
  const bin = installGlobalBin({
    binDir: opts?.binDir,
    homeDir: opts?.homeDir,
    sourceRoot: opts?.sourceRoot,
    bunPath: opts?.bunPath,
  });
  const adapters = installAdapters({
    antigravity: opts?.antigravity,
    opencode: opts?.opencode,
    codex: opts?.codex,
    claude: opts?.claude,
    force: opts?.force,
    homeDir: opts?.homeDir,
    sourceRoot: opts?.sourceRoot,
    binPath: bin.path,
    bunPath: opts?.bunPath,
  });
  return { config, adapters, bin };
}
