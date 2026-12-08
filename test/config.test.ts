import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfiles, resolveRoleChain } from "../src/config.ts";
import { exampleProfilesPath } from "../src/paths.ts";

describe("config", () => {
  let tempHome = "";
  const prevMeshHome = process.env.AGENT_MESH_HOME;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "agent-mesh-cfg-"));
    process.env.AGENT_MESH_HOME = tempHome;
  });

  afterEach(() => {
    if (prevMeshHome === undefined) {
      delete process.env.AGENT_MESH_HOME;
    } else {
      process.env.AGENT_MESH_HOME = prevMeshHome;
    }
    if (tempHome) rmSync(tempHome, { recursive: true, force: true });
  });

  it("loads and validates profiles.example.json as fallback", () => {
    const loaded = loadProfiles();
    expect(loaded.source).toBe(exampleProfilesPath());
    expect(loaded.config.version).toBe(1);
    expect(loaded.config.roles.research?.readOnly).toBe(true);
    expect(loaded.config.roles.checker?.neverDowngrade).toBe(true);
  });

  it("throws a clear error on invalid JSON or schema", () => {
    const badPath = join(tempHome, "bad-profiles.json");
    writeFileSync(badPath, JSON.stringify({ version: 2, roles: {} }), "utf8");
    expect(() => loadProfiles(badPath)).toThrow(/Invalid profiles configuration/);
  });

  it("prepends model and variant overrides while preserving fallback chain", () => {
    const { config } = loadProfiles();
    const resolved = resolveRoleChain(config, "research", {
      model: "opencode-go/gemini-4-argon",
      variant: "medium",
    });

    expect(resolved.chain[0]).toEqual({
      runner: "opencode",
      model: "opencode-go/gemini-4-argon",
      variant: "medium",
      agent: "research",
    });
    expect(resolved.chain.length).toBeGreaterThan(1);
  });

  it("enforces neverDowngrade guardrail on checker role", () => {
    const { config } = loadProfiles();

    // Attempting to override agent to "research" and variant to "low" should keep checker & high.
    const resolved = resolveRoleChain(config, "checker", {
      agent: "research",
      variant: "low",
      model: "openai/gpt-6.2-sol",
    });
    expect(resolved.chain[0]?.agent).toBe("checker");
    expect(resolved.chain[0]?.variant).toBe("high");

    // Attempting to pass an explicitly weak model must be rejected.
    expect(() =>
      resolveRoleChain(config, "checker", {
        model: "opencode/deepseek-v4.1-flash-free",
      }),
    ).toThrow(/neverDowngrade=true/);
  });
});
