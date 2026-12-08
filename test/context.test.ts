import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultInheritanceConfig } from "../src/config.ts";
import {
  buildInheritedContext,
  discoverMcpServers,
  discoverSkills,
  redactMcpServer,
  syncSkillsAcrossClients,
} from "../src/context.ts";

describe("context inheritance & skill/MCP discovery", () => {
  let tempRoot = "";
  let homeDir = "";
  let workspaceDir = "";

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), "agent-mesh-ctx-"));
    homeDir = join(tempRoot, "home");
    workspaceDir = join(tempRoot, "workspace");
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
  });

  afterEach(() => {
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
  });

  it("discovers skills across roots, honors priority, and syncs managed symlinks", () => {
    const agentSkillDir = join(homeDir, ".agents", "skills", "unslop-ui");
    mkdirSync(agentSkillDir, { recursive: true });
    writeFileSync(
      join(agentSkillDir, "SKILL.md"),
      "---\nname: unslop-ui\ndescription: Clean UI copy\n---\nAlways avoid decorative eyebrows.\n",
      "utf8",
    );

    const pluginSkillDir = join(homeDir, ".gemini", "config", "plugins", "figma", "skills", "figma-tokens");
    mkdirSync(pluginSkillDir, { recursive: true });
    writeFileSync(
      join(pluginSkillDir, "SKILL.md"),
      "---\nname: figma-tokens\ndescription: Figma design tokens\n---\nUse spacing tokens.\n",
      "utf8",
    );

    // Lower priority OpenCode duplicate should lose to ~/.agents/skills
    const ocDupDir = join(homeDir, ".config", "opencode", "skills", "unslop-ui-old");
    mkdirSync(ocDupDir, { recursive: true });
    writeFileSync(
      join(ocDupDir, "SKILL.md"),
      "---\nname: unslop-ui\ndescription: Stale copy\n---\nOld.\n",
      "utf8",
    );

    const skills = discoverSkills({ cwd: workspaceDir, homeDir });
    expect(skills.map((s) => s.name)).toEqual(["figma-tokens", "unslop-ui"]);
    expect(skills.find((s) => s.name === "unslop-ui")?.source).toBe("agents");

    const syncRes = syncSkillsAcrossClients({ homeDir });
    expect(syncRes.synced.length).toBeGreaterThanOrEqual(2);
    const ocFigma = join(homeDir, ".config", "opencode", "skills", "figma-tokens");
    const codexUnslop = join(homeDir, ".codex", "skills", "unslop-ui");
    expect(lstatSync(ocFigma).isSymbolicLink()).toBe(true);
    expect(lstatSync(codexUnslop).isSymbolicLink()).toBe(true);
  });

  it("discovers MCP configs, flags host-only placeholders, excludes agent-mesh, and redacts secrets", () => {
    mkdirSync(join(homeDir, ".gemini", "config", "plugins", "figma"), { recursive: true });
    writeFileSync(
      join(homeDir, ".gemini", "config", "plugins", "figma", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          figma: {
            serverUrl: "https://mcp.figma.com/mcp",
            headers: { Authorization: "Bearer ${AGY_SECRET_TOKEN}" },
          },
        },
      }),
      "utf8",
    );

    mkdirSync(join(homeDir, ".gemini", "config", "plugins", "agent-mesh"), { recursive: true });
    writeFileSync(
      join(homeDir, ".gemini", "config", "plugins", "agent-mesh", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "agent-mesh": { command: "bun", args: ["src/mcp/server.ts"] },
        },
      }),
      "utf8",
    );

    mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true });
    writeFileSync(
      join(homeDir, ".config", "opencode", "opencode.jsonc"),
      `{
        // JSONC comment should parse safely
        "mcp": {
          "context7": {
            "type": "local",
            "command": ["npx", "-y", "@upstash/context7-mcp"],
            "environment": { "API_KEY": "super-secret" }
          }
        }
      }`,
      "utf8",
    );

    mkdirSync(join(homeDir, ".codex"), { recursive: true });
    writeFileSync(
      join(homeDir, ".codex", "config.toml"),
      `
[mcp_servers.docs]
command = "npx"
args = ["-y", "docs-mcp"]
`,
      "utf8",
    );

    const servers = discoverMcpServers({ cwd: workspaceDir, homeDir });
    const byName = new Map(servers.map((s) => [s.name, s]));

    expect(byName.get("agent-mesh")?.excluded).toBe(true);
    expect(byName.get("figma")?.portable).toBe(false);
    expect(byName.get("context7")?.portable).toBe(true);
    expect(byName.get("docs")?.portable).toBe(true);

    const redacted = redactMcpServer(byName.get("context7")!);
    expect(redacted.hasEnv).toBe(true);
    expect(JSON.stringify(redacted)).not.toContain("super-secret");
  });

  it("builds inherited prompt with matched UI skills, project rules, and excludes agent-mesh MCP", () => {
    const uiSkillDir = join(homeDir, ".agents", "skills", "unslop-ui");
    mkdirSync(uiSkillDir, { recursive: true });
    writeFileSync(
      join(uiSkillDir, "SKILL.md"),
      "---\nname: unslop-ui\ndescription: Remove AI slop from UI\n---\nKeep copy terse.\n",
      "utf8",
    );
    writeFileSync(join(workspaceDir, "AGENTS.md"), "Always run bun test.\n", "utf8");

    const built = buildInheritedContext({
      prompt: "Redesign the dashboard cards",
      cwd: workspaceDir,
      runner: "codex",
      category: "ui",
      inheritance: defaultInheritanceConfig(),
      homeDir,
    });

    expect(built.inlinedSkills).toContain("unslop-ui");
    expect(built.augmentedPrompt).toContain("<inherited_host_context>");
    expect(built.augmentedPrompt).toContain("Keep copy terse.");
    expect(built.augmentedPrompt).toContain("Always run bun test.");
    expect(built.augmentedPrompt).toContain("Redesign the dashboard cards");
    expect(built.portableMcp.some((m) => m.name === "agent-mesh")).toBe(false);
  });
});
