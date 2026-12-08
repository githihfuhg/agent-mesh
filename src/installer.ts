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
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { exampleProfilesPath, profilesPath, repoRoot } from "./paths.ts";
import { listVendoredSuperpowers, superpowersDir } from "./superpowers.ts";

const MANAGED_MARKER = ".agent-mesh-managed.json";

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

export function installAdapters(opts?: {
  antigravity?: boolean;
  opencode?: boolean;
  force?: boolean;
  homeDir?: string;
  sourceRoot?: string;
}): InstallAdaptersResult {
  const installAll = !opts?.antigravity && !opts?.opencode;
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
      copyFileSync(join(adapterSrcDir, "mcp_config.json"), join(targetPluginDir, "mcp_config.json"));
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

    actions.push(
      `OpenCode MCP snippet: ${join(root, "adapters", "opencode", "opencode.mcp.example.json")}`,
    );
    actions.push(
      `OpenCode routing bridge: ${join(root, "adapters", "opencode", "AGENTS.mesh-bridge.md")}`,
    );
  }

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

export function runSetup(opts?: {
  antigravity?: boolean;
  opencode?: boolean;
  force?: boolean;
  homeDir?: string;
  binDir?: string;
  profilesTargetPath?: string;
  sourceRoot?: string;
  bunPath?: string;
}): SetupResult {
  const config = initConfig({
    force: opts?.force,
    targetPath: opts?.profilesTargetPath,
    sourceRoot: opts?.sourceRoot,
  });
  const adapters = installAdapters({
    antigravity: opts?.antigravity,
    opencode: opts?.opencode,
    force: opts?.force,
    homeDir: opts?.homeDir,
    sourceRoot: opts?.sourceRoot,
  });
  const bin = installGlobalBin({
    binDir: opts?.binDir,
    homeDir: opts?.homeDir,
    sourceRoot: opts?.sourceRoot,
    bunPath: opts?.bunPath,
  });
  return { config, adapters, bin };
}
