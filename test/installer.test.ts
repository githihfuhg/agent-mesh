import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installAdapters, installHooks, runSetup } from "../src/installer.ts";
import { CURATED_SUPERPOWERS_SKILLS, listVendoredSuperpowers } from "../src/superpowers.ts";

describe("installer & vendored superpowers", () => {
  let tempHome = "";

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agent-mesh-install-"));
  });

  afterEach(() => {
    if (tempHome) rmSync(tempHome, { recursive: true, force: true });
  });

  it("includes all 9 curated superpowers skills vendored in repo", () => {
    const installed = listVendoredSuperpowers();
    expect(installed).toEqual([...CURATED_SUPERPOWERS_SKILLS].sort());
  });

  it("runs 1-command setup into isolated home and preserves existing profiles.json", () => {
    const profilesTarget = join(tempHome, ".agent-mesh", "profiles.json");
    const binDir = join(tempHome, "bin");

    const first = runSetup({
      homeDir: tempHome,
      binDir,
      profilesTargetPath: profilesTarget,
    });
    expect(first.config.status).toBe("created");
    expect(existsSync(profilesTarget)).toBe(true);
    expect(first.bin.path).toBe(join(binDir, "agent-mesh"));
    expect(existsSync(first.bin.path)).toBe(true);
    expect((statSync(first.bin.path).mode & 0o111) !== 0).toBe(true);

    // Customize profiles.json and confirm second setup without --force preserves it.
    writeFileSync(profilesTarget, '{"custom": true}\n', "utf8");
    const second = runSetup({
      homeDir: tempHome,
      binDir,
      profilesTargetPath: profilesTarget,
    });
    expect(second.config.status).toBe("exists");
    expect(readFileSync(profilesTarget, "utf8")).toBe('{"custom": true}\n');

    // Verify Antigravity real plugin directory layout.
    const agyPluginDir = join(tempHome, ".gemini", "config", "plugins", "agent-mesh");
    expect(lstatSync(agyPluginDir).isSymbolicLink()).toBe(false);
    expect(lstatSync(agyPluginDir).isDirectory()).toBe(true);
    expect(existsSync(join(agyPluginDir, "plugin.json"))).toBe(true);
    expect(existsSync(join(agyPluginDir, "mcp_config.json"))).toBe(true);
    expect(existsSync(join(agyPluginDir, "rules", "AGENTS.md"))).toBe(true);
    expect(existsSync(join(agyPluginDir, "skills", "agent-mesh", "SKILL.md"))).toBe(true);

    for (const skill of CURATED_SUPERPOWERS_SKILLS) {
      expect(existsSync(join(agyPluginDir, "skills", skill, "SKILL.md"))).toBe(true);
    }

    // Verify OpenCode agents and skills layout.
    const ocDir = join(tempHome, ".config", "opencode");
    expect(existsSync(join(ocDir, "agents", "research.md"))).toBe(true);
    expect(existsSync(join(ocDir, "agents", "coder.md"))).toBe(true);
    expect(existsSync(join(ocDir, "agents", "checker.md"))).toBe(true);
    expect(existsSync(join(ocDir, "skills", "agent-mesh", "SKILL.md"))).toBe(true);

    for (const skill of CURATED_SUPERPOWERS_SKILLS) {
      expect(existsSync(join(ocDir, "skills", skill, "SKILL.md"))).toBe(true);
    }
  });

  it("installs PreToolUse hooks for Antigravity, Claude Code, Codex CLI, and OpenCode tool.execute.before", async () => {
    const binPath = "/tmp/bin/agent-mesh";
    installHooks({ homeDir: tempHome, binPath });

    // 1. Antigravity hooks.json
    const agyHooksPath = join(tempHome, ".gemini", "config", "plugins", "agent-mesh", "hooks.json");
    const agyHooks = JSON.parse(readFileSync(agyHooksPath, "utf8")) as {
      "agent-mesh-router": {
        PreInvocation: Array<{ type: string; command: string; timeout: number }>;
        PreToolUse: Array<{
          matcher: string;
          hooks: Array<{ type: string; command: string; timeout: number }>;
        }>;
      };
    };
    const agyPreTool = agyHooks["agent-mesh-router"].PreToolUse;
    expect(agyPreTool).toHaveLength(1);
    const expectedAntigravityPreToolMatcher =
      "call_mcp_tool|mcp_tool|.*mesh_(research|delegate|monitor|wait|list_models|presets|global_monitor|app_.*)|edit_file|write_file|invoke_subagent";
    expect(agyPreTool[0]?.matcher).toBe(expectedAntigravityPreToolMatcher);
    const repoAdapterHooks = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "adapters", "antigravity", "hooks.json"),
        "utf8",
      ),
    ) as {
      "agent-mesh-router": {
        PreToolUse: Array<{ matcher: string }>;
      };
    };
    expect(repoAdapterHooks["agent-mesh-router"].PreToolUse[0]?.matcher).toBe(
      expectedAntigravityPreToolMatcher,
    );
    expect(agyPreTool[0]?.hooks).toEqual([
      {
        type: "command",
        command: `${binPath} hook antigravity pre-tool`,
        timeout: 5,
      },
    ]);
    const agyMatcherRe = new RegExp(`^(?:${agyPreTool[0]!.matcher})$`);
    for (const sample of [
      "call_mcp_tool",
      "mesh_research",
      "mesh_delegate",
      "mesh_monitor",
      "mesh_wait",
      "mesh_list_models",
      "mesh_presets",
      "mesh_global_monitor",
      "mesh_app_snapshot",
      "edit_file",
      "write_file",
      "invoke_subagent",
    ]) {
      expect(agyMatcherRe.test(sample)).toBe(true);
    }

    // 2. Codex hooks.json
    const codexHooks = JSON.parse(readFileSync(join(tempHome, ".codex", "hooks.json"), "utf8")) as {
      hooks: {
        PreToolUse: Array<{
          matcher: string;
          hooks: Array<{ type: string; command: string; timeout: number }>;
        }>;
      };
    };
    expect(codexHooks.hooks.PreToolUse).toHaveLength(1);
    expect(codexHooks.hooks.PreToolUse[0]?.hooks).toEqual([
      {
        type: "command",
        command: `${binPath} hook codex pre-tool`,
        timeout: 5,
      },
    ]);
    const codexMatcherRe = new RegExp(`^(?:${codexHooks.hooks.PreToolUse[0]!.matcher})$`);
    for (const sample of [
      "mesh_research",
      "mcp__agent-mesh__mesh_delegate",
      "mcp__agent_mesh__mesh_monitor",
      "mcp__agent_mesh__mesh_list_models",
      "mcp__agent_mesh__mesh_presets",
      "mcp__agent-mesh__mesh_wait",
      "mcp__plugin_agent-mesh_agent-mesh__mesh_delegate",
      "mcp__agent-mesh__mesh_global_monitor",
      "mcp__agent-mesh__mesh_app_snapshot",
    ]) {
      expect(codexMatcherRe.test(sample)).toBe(true);
    }
    for (const nonSample of [
      "mcp__other-server__mesh_research",
      "mcp__other-server__mesh_global_monitor",
      "mcp__other-server__mesh_list_models",
    ]) {
      expect(codexMatcherRe.test(nonSample)).toBe(false);
    }

    // 3. Claude settings.json
    const claudeSettings = JSON.parse(
      readFileSync(join(tempHome, ".claude", "settings.json"), "utf8"),
    ) as {
      hooks: {
        PreToolUse: Array<{
          matcher: string;
          hooks: Array<{ type: string; command: string; timeout: number }>;
        }>;
      };
    };
    expect(claudeSettings.hooks.PreToolUse).toHaveLength(1);
    expect(claudeSettings.hooks.PreToolUse[0]?.hooks).toEqual([
      {
        type: "command",
        command: `${binPath} hook claude pre-tool`,
        timeout: 5,
      },
    ]);
    const claudeMatcherRe = new RegExp(`^(?:${claudeSettings.hooks.PreToolUse[0]!.matcher})$`);
    for (const sample of [
      "mesh_research",
      "mcp__agent-mesh__mesh_delegate",
      "mcp__agent_mesh__mesh_monitor",
      "mcp__agent-mesh__mesh_wait",
      "mcp__plugin_agent-mesh_agent-mesh__mesh_delegate",
      "mcp__agent-mesh__mesh_global_monitor",
      "mcp__agent-mesh__mesh_app_snapshot",
    ]) {
      expect(claudeMatcherRe.test(sample)).toBe(true);
    }
    for (const nonSample of [
      "mcp__other-server__mesh_research",
      "mcp__other-server__mesh_global_monitor",
      "mcp__other-server__mesh_list_models",
    ]) {
      expect(claudeMatcherRe.test(nonSample)).toBe(false);
    }

    // 4. OpenCode plugin tool.execute.before
    const ocPluginPath = join(tempHome, ".config", "opencode", "plugins", "agent-mesh-hook.js");
    const prevSubagent = process.env.AGENT_MESH_SUBAGENT;
    const prevDisable = process.env.AGENT_MESH_DISABLE_HOOKS;
    delete process.env.AGENT_MESH_SUBAGENT;
    delete process.env.AGENT_MESH_DISABLE_HOOKS;

    try {
      const mod = (await import(
        `${pathToFileURL(ocPluginPath).href}?t=${Date.now()}`
      )) as {
        AgentMeshHookPlugin: (ctx: { directory: string }) => Promise<{
          "tool.execute.before"?: (
            input: { tool?: string; sessionID?: string },
            output: { args?: Record<string, unknown> },
          ) => Promise<void>;
        }>;
      };
      const handlers = await mod.AgentMeshHookPlugin({ directory: tempHome });
      const beforeTool = handlers["tool.execute.before"];
      expect(typeof beforeTool).toBe("function");

      // mesh_research injects sessionID into output.args.chatId
      const researchOut: { args?: Record<string, unknown> } = {
        args: { cwd: "/repo", query: "hi" },
      };
      await beforeTool!({ tool: "mesh_research", sessionID: "ses_123" }, researchOut);
      expect(researchOut.args).toEqual({ cwd: "/repo", query: "hi", chatId: "ses_123" });

      // Missing output.args is initialized cleanly
      const delegateOut: { args?: Record<string, unknown> } = {};
      await beforeTool!({ tool: "mesh_delegate", sessionID: "ses_123" }, delegateOut);
      expect(delegateOut.args).toEqual({ chatId: "ses_123" });

      // Prefixed mesh_monitor with spoofed chatId overwrites it to sessionID
      const monitorOut: { args?: Record<string, unknown> } = {
        args: { chatId: "ses_evil" },
      };
      await beforeTool!({ tool: "agent-mesh_mesh_monitor", sessionID: "ses_123" }, monitorOut);
      expect(monitorOut.args).toEqual({ chatId: "ses_123" });

      // mesh_wait also injects sessionID
      const waitOut: { args?: Record<string, unknown> } = {
        args: { runId: "run_abc" },
      };
      await beforeTool!({ tool: "mesh_wait", sessionID: "ses_123" }, waitOut);
      expect(waitOut.args).toEqual({ runId: "run_abc", chatId: "ses_123" });

      // Blocked global/app tools reject with per-chat isolation error
      await expect(
        beforeTool!({ tool: "mesh_global_monitor", sessionID: "ses_123" }, { args: {} }),
      ).rejects.toThrow("per-chat isolation");
      await expect(
        beforeTool!({ tool: "mesh_app_snapshot", sessionID: "ses_123" }, { args: {} }),
      ).rejects.toThrow("per-chat isolation");

      // Unrelated tool is untouched
      const bashOut: { args?: Record<string, unknown> } = { args: { command: "ls" } };
      await beforeTool!({ tool: "bash", sessionID: "ses_123" }, bashOut);
      expect(bashOut.args).toEqual({ command: "ls" });

      // Guard flags bail out cleanly without mutating or throwing
      process.env.AGENT_MESH_SUBAGENT = "1";
      const guardedOut: { args?: Record<string, unknown> } = { args: { cwd: "/repo" } };
      await beforeTool!({ tool: "mesh_global_monitor", sessionID: "ses_123" }, guardedOut);
      await beforeTool!({ tool: "mesh_research", sessionID: "ses_123" }, guardedOut);
      expect(guardedOut.args).toEqual({ cwd: "/repo" });
    } finally {
      if (prevSubagent === undefined) delete process.env.AGENT_MESH_SUBAGENT;
      else process.env.AGENT_MESH_SUBAGENT = prevSubagent;
      if (prevDisable === undefined) delete process.env.AGENT_MESH_DISABLE_HOOKS;
      else process.env.AGENT_MESH_DISABLE_HOOKS = prevDisable;
    }
  });

  it("is idempotent on repeated installHooks calls and preserves existing user PreToolUse hooks", () => {
    const codexDir = join(tempHome, ".codex");
    const claudeDir = join(tempHome, ".claude");
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(claudeDir, { recursive: true });

    const userCodexPreTool = {
      matcher: "Bash",
      hooks: [{ type: "command", command: "/usr/local/bin/my-codex-guard" }],
    };
    const userClaudePreTool = {
      matcher: "Bash",
      hooks: [{ type: "command", command: "/usr/local/bin/my-claude-guard" }],
    };

    writeFileSync(
      join(codexDir, "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [userCodexPreTool] } }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [userClaudePreTool] } }, null, 2),
      "utf8",
    );

    const binPath = "/tmp/bin/agent-mesh";
    installHooks({ homeDir: tempHome, binPath });
    installHooks({ homeDir: tempHome, binPath });

    const codexHooks = JSON.parse(readFileSync(join(codexDir, "hooks.json"), "utf8")) as {
      hooks: {
        UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }>;
        PreToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }>;
      };
    };
    expect(codexHooks.hooks.UserPromptSubmit).toHaveLength(1);
    expect(codexHooks.hooks.PreToolUse).toHaveLength(2);
    expect(codexHooks.hooks.PreToolUse[0]).toEqual(userCodexPreTool);
    expect(
      codexHooks.hooks.PreToolUse.filter((e) =>
        e.hooks.some((h) => h.command.includes("agent-mesh hook codex pre-tool")),
      ),
    ).toHaveLength(1);

    const claudeSettings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8")) as {
      hooks: {
        UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }>;
        PreToolUse: Array<{ matcher?: string; hooks: Array<{ command: string }> }>;
      };
    };
    expect(claudeSettings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(claudeSettings.hooks.PreToolUse).toHaveLength(2);
    expect(claudeSettings.hooks.PreToolUse[0]).toEqual(userClaudePreTool);
    expect(
      claudeSettings.hooks.PreToolUse.filter((e) =>
        e.hooks.some((h) => h.command.includes("agent-mesh hook claude pre-tool")),
      ),
    ).toHaveLength(1);
  });

  it("generates Antigravity mcp_config.json pointing to the selected sourceRoot instead of a hardcoded checkout path", () => {
    const customRoot = join(tempHome, "custom-checkout");
    const adapterSrc = join(customRoot, "adapters", "antigravity");
    mkdirSync(join(adapterSrc, "rules"), { recursive: true });
    mkdirSync(join(adapterSrc, "skills", "agent-mesh"), { recursive: true });
    writeFileSync(join(adapterSrc, "plugin.json"), '{"name":"agent-mesh"}\n', "utf8");
    writeFileSync(
      join(adapterSrc, "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "agent-mesh": {
            command: "/opt/homebrew/bin/bun",
            args: ["/some/hardcoded/other/checkout/src/mcp/server.ts"],
          },
        },
      }),
      "utf8",
    );
    writeFileSync(join(adapterSrc, "rules", "AGENTS.md"), "# rules\n", "utf8");
    writeFileSync(join(adapterSrc, "skills", "agent-mesh", "SKILL.md"), "# skill\n", "utf8");

    installAdapters({
      antigravity: true,
      homeDir: tempHome,
      sourceRoot: customRoot,
      bunPath: "/custom/bin/bun",
    });

    const installedMcpConfigPath = join(
      tempHome,
      ".gemini",
      "config",
      "plugins",
      "agent-mesh",
      "mcp_config.json",
    );
    const parsed = JSON.parse(readFileSync(installedMcpConfigPath, "utf8")) as {
      mcpServers: {
        "agent-mesh": { command: string; args: string[] };
      };
    };
    expect(parsed.mcpServers["agent-mesh"].command).toBe("/custom/bin/bun");
    expect(parsed.mcpServers["agent-mesh"].args).toEqual([
      join(customRoot, "src", "mcp", "server.ts"),
    ]);
  });
});
