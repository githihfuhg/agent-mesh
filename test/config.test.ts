import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultAgentForRole,
  defaultQuotaPolicyConfig,
  loadProfiles,
  ProfilesConfigSchema,
  resolveQuotaPolicyConfig,
  resolveRoleChain,
  RoleConfigSchema,
  saveProfiles,
} from "../src/config.ts";
import { exampleProfilesPath } from "../src/paths.ts";
import type { ProfilesConfig } from "../src/types.ts";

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
    expect(loaded.config.roles.manual_tester?.readOnly).toBe(false);
    expect(loaded.config.roles.manual_tester?.chain[0]?.runner).toBe("opencode");
    expect(loaded.config.roles.manual_tester?.chain[0]?.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(loaded.config.router?.judgeFallback?.length).toBeGreaterThanOrEqual(1);
  });

  it("validates router.judgeFallback when present and remains backwards-compatible when omitted", () => {
    const loaded = loadProfiles();
    const withFallback = structuredClone(loaded.config);
    withFallback.router = {
      ...withFallback.router!,
      judgeFallback: [
        {
          runner: "opencode",
          agent: "research",
          model: "opencode-go/qwen3.8-flash",
          variant: "low",
          timeoutMs: 25_000,
        },
      ],
    };
    const parsedWith = ProfilesConfigSchema.safeParse(withFallback);
    expect(parsedWith.success).toBe(true);
    if (parsedWith.success) {
      expect(parsedWith.data.router?.judgeFallback).toHaveLength(1);
      expect(parsedWith.data.router?.judgeFallback?.[0]?.model).toBe("opencode-go/qwen3.8-flash");
    }

    const withoutFallback = structuredClone(loaded.config);
    if (withoutFallback.router) {
      delete withoutFallback.router.judgeFallback;
    }
    const parsedWithout = ProfilesConfigSchema.safeParse(withoutFallback);
    expect(parsedWithout.success).toBe(true);
    if (parsedWithout.success) {
      expect(parsedWithout.data.router?.judgeFallback).toBeUndefined();
    }
  });

  it("defaults inactivityTimeoutMs to 300000 and supports optional maxTimeoutMs", () => {
    expect(defaultQuotaPolicyConfig().inactivityTimeoutMs).toBe(300_000);
    expect(defaultQuotaPolicyConfig().maxTimeoutMs).toBeUndefined();
    expect(defaultQuotaPolicyConfig().queueTimeoutMs).toBe(600_000);

    const base = loadProfiles();
    expect(base.config.roles.research?.maxConcurrency).toBe(8);
    const withoutMax = resolveQuotaPolicyConfig(base.config);
    expect(withoutMax.inactivityTimeoutMs).toBe(300_000);
    expect(withoutMax.maxTimeoutMs).toBeUndefined();
    expect(withoutMax.queueTimeoutMs).toBe(600_000);

    const withMaxQueue = structuredClone(base.config);
    withMaxQueue.quotaPolicy = { ...(withMaxQueue.quotaPolicy ?? {}), queueTimeoutMs: 1_800_000 };
    expect(ProfilesConfigSchema.safeParse(withMaxQueue).success).toBe(true);
    const withTooHighQueue = structuredClone(base.config);
    withTooHighQueue.quotaPolicy = { ...(withTooHighQueue.quotaPolicy ?? {}), queueTimeoutMs: 1_800_001 };
    expect(ProfilesConfigSchema.safeParse(withTooHighQueue).success).toBe(false);

    const withMax = structuredClone(base.config);
    withMax.quotaPolicy = { ...(withMax.quotaPolicy ?? {}), maxTimeoutMs: 1_800_000 };
    expect(ProfilesConfigSchema.safeParse(withMax).success).toBe(true);
    expect(resolveQuotaPolicyConfig(withMax).maxTimeoutMs).toBe(1_800_000);

    const invalid = structuredClone(base.config);
    invalid.quotaPolicy = { ...(invalid.quotaPolicy ?? {}), maxTimeoutMs: 0 };
    expect(ProfilesConfigSchema.safeParse(invalid).success).toBe(false);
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

  it("inherits configured runner target model, variant, and agent when overriding runner without model", () => {
    const customConfig: ProfilesConfig = {
      version: 1,
      defaultTimeoutMs: 60_000,
      roles: {
        coder_routine: {
          description: "Routine coding",
          chain: [
            {
              runner: "antigravity",
              model: "gemini-4-neon-medium",
              variant: "medium",
            },
            {
              runner: "opencode",
              model: "opencode-go/qwen3.8-max",
              variant: "high",
              agent: "coder",
            },
          ],
        },
      },
    };

    const resolved = resolveRoleChain(customConfig, "coder_routine", {
      runner: "opencode",
    });

    expect(resolved.chain[0]).toEqual({
      runner: "opencode",
      model: "opencode-go/qwen3.8-max",
      variant: "high",
      agent: "coder",
    });
    expect(resolved.chain[0]?.model).toBeDefined();
    expect(resolved.chain[1]).toEqual({
      runner: "antigravity",
      model: "gemini-4-neon-medium",
      variant: "medium",
    });
    expect(resolved.chain).toHaveLength(2);
  });

  it("throws when overriding runner without model on a role with no matching runner target", () => {
    const customConfig: ProfilesConfig = {
      version: 1,
      defaultTimeoutMs: 60_000,
      roles: {
        coder_routine: {
          description: "Routine coding",
          chain: [
            {
              runner: "antigravity",
              model: "gemini-4-neon-medium",
              variant: "medium",
            },
          ],
        },
      },
    };

    expect(() =>
      resolveRoleChain(customConfig, "coder_routine", {
        runner: "opencode",
      }),
    ).toThrow(/Runner override "opencode" requires an explicit model/);
  });

  it("ignores placeholder model values like default and never emits model: default", () => {
    const customConfig: ProfilesConfig = {
      version: 1,
      defaultTimeoutMs: 60_000,
      roles: {
        coder_routine: {
          description: "Routine coding",
          chain: [
            {
              runner: "antigravity",
              model: "gemini-4-neon-medium",
              variant: "medium",
            },
            {
              runner: "opencode",
              model: "opencode-go/qwen3.8-max",
              variant: "high",
              agent: "coder",
            },
          ],
        },
        antigravity_only: {
          description: "Antigravity only",
          chain: [
            {
              runner: "antigravity",
              model: "gemini-4-neon-medium",
              variant: "medium",
            },
          ],
        },
      },
    };

    const withPlaceholderOnly = resolveRoleChain(customConfig, "coder_routine", {
      model: "default",
    });
    expect(withPlaceholderOnly.chain).toEqual(customConfig.roles.coder_routine!.chain);
    expect(withPlaceholderOnly.chain[0]?.model).not.toBe("default");

    const withRunnerAndPlaceholder = resolveRoleChain(customConfig, "coder_routine", {
      runner: "opencode",
      model: "default",
    });
    expect(withRunnerAndPlaceholder.chain[0]).toEqual({
      runner: "opencode",
      model: "opencode-go/qwen3.8-max",
      variant: "high",
      agent: "coder",
    });

    expect(() =>
      resolveRoleChain(customConfig, "antigravity_only", {
        runner: "opencode",
        model: "default",
      }),
    ).toThrow(/Runner override "opencode" requires an explicit model/);
  });

  it("parses and saves RoleConfigSchema with systemPreamble, bypassSameModelSkip, and fallbackOnRefusal", () => {
    const validRole = {
      description: "Defensive security baseline reviewer",
      readOnly: true,
      neverDowngrade: true,
      systemPreamble: "Perform an owner-authorized read-only defensive security baseline review.",
      bypassSameModelSkip: true,
      fallbackOnRefusal: true,
      chain: [
        {
          runner: "antigravity" as const,
          model: "gemini-4-neon-xhigh",
        },
      ],
    };

    const parsedRole = RoleConfigSchema.safeParse(validRole);
    expect(parsedRole.success).toBe(true);
    if (parsedRole.success) {
      expect(parsedRole.data.systemPreamble).toBe(validRole.systemPreamble);
      expect(parsedRole.data.bypassSameModelSkip).toBe(true);
      expect(parsedRole.data.fallbackOnRefusal).toBe(true);
    }

    expect(
      RoleConfigSchema.safeParse({
        ...validRole,
        systemPreamble: "",
      }).success,
    ).toBe(false);

    expect(
      RoleConfigSchema.safeParse({
        ...validRole,
        systemPreamble: "   \n\t  ",
      }).success,
    ).toBe(false);

    const trimmedParsed = RoleConfigSchema.safeParse({
      ...validRole,
      systemPreamble: "  Trimmed preamble. \n",
    });
    expect(trimmedParsed.success).toBe(true);
    if (trimmedParsed.success) {
      expect(trimmedParsed.data.systemPreamble).toBe("Trimmed preamble.");
    }

    const cfg: ProfilesConfig = {
      version: 1,
      defaultTimeoutMs: 60_000,
      roles: {
        security: validRole,
      },
    };
    const outPath = join(tempHome, "profiles-security.json");
    saveProfiles(cfg, outPath);
    const reloaded = loadProfiles(outPath);
    expect(reloaded.config.roles.security?.systemPreamble).toBe(validRole.systemPreamble);
    expect(reloaded.config.roles.security?.bypassSameModelSkip).toBe(true);
    expect(reloaded.config.roles.security?.fallbackOnRefusal).toBe(true);
  });

  it("maps defaultAgentForRole for architect and security alongside existing roles", () => {
    expect(defaultAgentForRole("research")).toBe("research");
    expect(defaultAgentForRole("checker")).toBe("checker");
    expect(defaultAgentForRole("architect")).toBe("architect");
    expect(defaultAgentForRole("security")).toBe("security");
    expect(defaultAgentForRole("coder_routine")).toBe("coder");
  });

  it("preserves neverDowngrade guardrails and baked-effort models on architect and security roles", () => {
    const customConfig: ProfilesConfig = {
      version: 1,
      defaultTimeoutMs: 120_000,
      roles: {
        architect: {
          description: "Pre-implementation architecture reviewer",
          readOnly: true,
          neverDowngrade: true,
          bypassSameModelSkip: true,
          chain: [
            {
              runner: "antigravity",
              model: "gemini-4-neon-xhigh",
            },
            {
              runner: "opencode",
              model: "openai/gpt-6.2-sol",
              variant: "high",
              agent: "mesh-architect",
            },
          ],
        },
        security: {
          description: "Defensive security auditor",
          readOnly: true,
          neverDowngrade: true,
          fallbackOnRefusal: true,
          chain: [
            {
              runner: "antigravity",
              model: "gemini-4-neon-xhigh",
            },
            {
              runner: "opencode",
              model: "openai/gpt-6.2-sol",
              variant: "high",
              agent: "mesh-security",
            },
          ],
        },
      },
    };

    // Baked-effort model without variant works cleanly with timeout override (variant stays undefined).
    const archTimeout = resolveRoleChain(customConfig, "architect", { timeoutMs: 180_000 });
    expect(archTimeout.chain[0]).toEqual({
      runner: "antigravity",
      model: "gemini-4-neon-xhigh",
      timeoutMs: 180_000,
    });

    // Attempting to downgrade variant on baked-effort base preserves variant: undefined (no redundant #high).
    const archLow = resolveRoleChain(customConfig, "architect", { variant: "low" });
    expect(archLow.chain[0]?.variant).toBeUndefined();

    // Preserves mesh-architect / mesh-security when switching to opencode.
    const archOpencode = resolveRoleChain(customConfig, "architect", { runner: "opencode" });
    expect(archOpencode.chain[0]?.agent).toBe("mesh-architect");

    const secOpencode = resolveRoleChain(customConfig, "security", { runner: "opencode" });
    expect(secOpencode.chain[0]?.agent).toBe("mesh-security");

    // Rewrites research/coder/checker agent overrides to role's read-only default ("architect" / "security").
    const archDowngradedAgent = resolveRoleChain(customConfig, "architect", {
      runner: "opencode",
      agent: "research",
    });
    expect(archDowngradedAgent.chain[0]?.agent).toBe("architect");

    const secDowngradedAgent = resolveRoleChain(customConfig, "security", {
      runner: "opencode",
      agent: "coder",
    });
    expect(secDowngradedAgent.chain[0]?.agent).toBe("security");

    const secCheckerAgent = resolveRoleChain(customConfig, "security", {
      runner: "opencode",
      agent: "checker",
    });
    expect(secCheckerAgent.chain[0]?.agent).toBe("security");

    // Rejects weak and lower-effort model overrides on both architect and security.
    expect(() =>
      resolveRoleChain(customConfig, "architect", {
        model: "opencode/deepseek-v4.1-flash-free",
      }),
    ).toThrow(/neverDowngrade=true/);

    expect(() =>
      resolveRoleChain(customConfig, "architect", {
        model: "opencode/test-free",
      }),
    ).toThrow(/neverDowngrade=true/);

    expect(() =>
      resolveRoleChain(customConfig, "architect", {
        model: "gemini-4-neon-medium",
      }),
    ).toThrow(/neverDowngrade=true/);

    expect(() =>
      resolveRoleChain(customConfig, "architect", {
        model: "google/gemini-4-neon#low",
      }),
    ).toThrow(/neverDowngrade=true/);

    expect(() =>
      resolveRoleChain(customConfig, "security", {
        model: "anthropic/claude-haiku-4.5",
      }),
    ).toThrow(/neverDowngrade=true/);

    // Enforces neverDowngrade invariants for architect/security even when omitted from saved config.
    const configWithoutFlags: ProfilesConfig = {
      version: 1,
      defaultTimeoutMs: 120_000,
      roles: {
        security: {
          description: "Security without explicit flags",
          chain: [{ runner: "antigravity", model: "gemini-4-neon-xhigh" }],
        },
      },
    };
    expect(() =>
      resolveRoleChain(configWithoutFlags, "security", { model: "opencode/test-free" }),
    ).toThrow(/neverDowngrade=true/);
    expect(() =>
      resolveRoleChain(configWithoutFlags, "security", { model: "gemini-4-neon-medium" }),
    ).toThrow(/neverDowngrade=true/);
    expect(
      resolveRoleChain(configWithoutFlags, "security", { variant: "low" }).chain[0]?.variant,
    ).toBeUndefined();

    // Preserves matched fallback's variant ("high" / "max") on runner-only override against baked-effort base.
    expect(archOpencode.chain[0]?.variant).toBe("high");

    const codexMaxConfig: ProfilesConfig = {
      version: 1,
      defaultTimeoutMs: 120_000,
      roles: {
        architect: {
          description: "Architect with codex max fallback",
          readOnly: true,
          neverDowngrade: true,
          chain: [
            { runner: "antigravity", model: "gemini-4-neon-xhigh" },
            { runner: "codex", model: "gpt-6.3-astra", variant: "max" },
          ],
        },
      },
    };
    const codexOverride = resolveRoleChain(codexMaxConfig, "architect", { runner: "codex" });
    expect(codexOverride.chain[0]).toEqual({
      runner: "codex",
      model: "gpt-6.3-astra",
      variant: "max",
    });

    // Rejects runner-only override when the matched chain entry has a -free or -medium model.
    const weakRunnerFallbackConfig: ProfilesConfig = {
      version: 1,
      defaultTimeoutMs: 120_000,
      roles: {
        checker_free: {
          description: "Checker with weak -free opencode fallback",
          neverDowngrade: true,
          chain: [
            { runner: "antigravity", model: "gemini-4-neon-xhigh" },
            { runner: "opencode", model: "opencode/test-free", variant: "high", agent: "checker" },
          ],
        },
        checker_medium: {
          description: "Checker with lower-effort -medium opencode fallback",
          neverDowngrade: true,
          chain: [
            { runner: "antigravity", model: "gemini-4-neon-xhigh" },
            { runner: "opencode", model: "opencode-go/gemini-4-neon-medium", agent: "checker" },
          ],
        },
      },
    };
    expect(() =>
      resolveRoleChain(weakRunnerFallbackConfig, "checker_free", { runner: "opencode" }),
    ).toThrow(/neverDowngrade=true/);
    expect(() =>
      resolveRoleChain(weakRunnerFallbackConfig, "checker_medium", { runner: "opencode" }),
    ).toThrow(/neverDowngrade=true/);
  });
});
