import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultQuotaPolicyConfig,
  loadProfiles,
  ProfilesConfigSchema,
  resolveQuotaPolicyConfig,
  resolveRoleChain,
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
});
