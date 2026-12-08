import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSetup } from "../src/installer.ts";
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
});
