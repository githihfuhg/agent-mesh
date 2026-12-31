import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfiles, resolveRouterConfig, saveProfiles } from "../src/config.ts";
import { applyPreset, deleteUserPreset, getPreset, listPresets, saveUserPreset } from "../src/presets.ts";

describe("presets (antigravity-20 / antigravity-100 / custom)", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-presets-"));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("ships valid antigravity-20 and antigravity-100 built-in presets with no free models and Codex read-only", () => {
    const profilesFile = join(tempDir, "profiles.json");
    const userDir = join(tempDir, "presets");

    const presets = listPresets({ profilesPath: profilesFile, userDir });
    const ids = presets.map((p) => p.id);
    expect(ids).toContain("antigravity-20");
    expect(ids).toContain("antigravity-100");

    for (const id of ["antigravity-20", "antigravity-100"]) {
      const loaded = getPreset(id, { userDir });
      expect(loaded).not.toBeNull();
      const cfg = loaded!.config;
      const router = resolveRouterConfig(cfg);
      const allTargets = [
        router.judge,
        ...(router.judgeFallback ?? []),
        ...Object.values(cfg.roles).flatMap((r) => r.chain),
        ...Object.values(router.scoreMap).flatMap((s) => [s.target, ...(s.fallback ?? [])]),
        ...(router.uiRoute ? [router.uiRoute.target, ...(router.uiRoute.fallback ?? [])] : []),
      ];

      expect(allTargets.some((t) => t.model?.includes("free"))).toBe(false);
      expect(
        allTargets.some((t) =>
          /opencode-go\/(?:step-5|glm-5\.3|kimi-k3\.1-pro)\b/i.test(t.model ?? ""),
        ),
      ).toBe(false);
      // OpenAI/Codex allowed strictly in read-only review/audit roles (checker, architect, security)
      const codexAllowedReadOnlyRoles = new Set(["checker", "architect", "security"]);
      for (const [roleName, roleDef] of Object.entries(cfg.roles)) {
        if (!codexAllowedReadOnlyRoles.has(roleName)) {
          expect(roleDef.chain.some((t) => t.runner === "codex" || t.model?.startsWith("openai/"))).toBe(false);
        } else {
          expect(roleDef.readOnly).toBe(true);
        }
      }
      expect(cfg.roles.checker?.readOnly).toBe(true);
      expect(cfg.roles.checker?.bypassSameModelSkip).toBe(true);
      expect(cfg.roles.checker?.chain[0]?.runner).toBe("codex");
      expect(router.judge.model).toBe("opencode-go/deepseek-v4.1-flash");
    }

    const p20 = getPreset("antigravity-20", { userDir })!;
    const p100 = getPreset("antigravity-100", { userDir })!;
    expect(resolveRouterConfig(p20.config).scoreMap["2"].target.model).toBe(
      "opencode-go/deepseek-v4.1-flash",
    );
    expect(resolveRouterConfig(p100.config).scoreMap["2"].target.model).toBe(
      "gemini-helium-high",
    );
    expect(p100.config.roles.architect?.chain[0]).toEqual({
      runner: "antigravity",
      model: "gemini-4-neon-xhigh",
    });
    expect(p100.config.roles.security?.chain[0]).toEqual({
      runner: "codex",
      model: "gpt-6.3-astra",
      variant: "max",
    });
    expect(p100.config.roles.checker?.chain[0]).toEqual({
      runner: "codex",
      model: "gpt-6.3-astra",
      variant: "high",
    });
    expect(p100.config.roles.coder_routine?.chain[0]).toEqual({
      runner: "antigravity",
      model: "gemini-helium-high",
      variant: "high",
    });
  });

  it("defines manual_tester and non-empty judgeFallback across built-in presets and exposes judgeFallbackModels in summaries", () => {
    const profilesFile = join(tempDir, "profiles.json");
    const userDir = join(tempDir, "presets");

    const summaries = listPresets({ profilesPath: profilesFile, userDir });
    const summaryById = new Map(summaries.map((s) => [s.id, s]));

    for (const id of ["antigravity-20", "antigravity-100", "opencode-ultra"]) {
      const loaded = getPreset(id, { userDir });
      expect(loaded).not.toBeNull();
      const cfg = loaded!.config;
      expect(JSON.stringify(loaded)).not.toMatch(/hydrogen/i);
      const manualTester = cfg.roles.manual_tester;
      expect(manualTester).toBeDefined();
      expect(manualTester?.readOnly).toBe(false);
      expect(manualTester?.maxConcurrency).toBe(3);
      expect(cfg.roles.research?.maxConcurrency).toBe(id === "opencode-ultra" ? 10 : 8);
      expect(manualTester?.chain[0]?.model).toBe("opencode-go/deepseek-v4.1-flash");
      expect(
        manualTester?.chain.some((t) => t.runner === "codex" || t.model?.startsWith("openai/")),
      ).toBe(false);
      expect(manualTester?.chain.some((t) => t.model?.includes("free"))).toBe(false);
      expect(cfg.roles.checker?.readOnly).toBe(true);
      expect(cfg.roles.checker?.neverDowngrade).toBe(true);
      expect(cfg.roles.checker?.bypassSameModelSkip).toBe(true);

      const architect = cfg.roles.architect;
      expect(architect).toBeDefined();
      expect(architect?.readOnly).toBe(true);
      expect(architect?.neverDowngrade).toBe(true);
      expect(architect?.bypassSameModelSkip).toBe(true);
      expect(architect?.maxConcurrency).toBe(1);
      expect(architect?.systemPreamble?.trim().length).toBeGreaterThan(20);
      expect(architect?.chain.some((t) => t.model?.includes("free"))).toBe(false);

      const security = cfg.roles.security;
      expect(security).toBeDefined();
      expect(security?.readOnly).toBe(true);
      expect(security?.neverDowngrade).toBe(true);
      expect(security?.bypassSameModelSkip).toBe(true);
      expect(security?.fallbackOnRefusal).toBe(true);
      expect(security?.maxConcurrency).toBe(1);
      expect(security?.systemPreamble?.trim().length).toBeGreaterThan(20);
      expect(security?.chain.some((t) => t.model?.includes("free"))).toBe(false);

      const router = resolveRouterConfig(cfg);
      expect(router.judgeFallback).toBeDefined();
      expect(router.judgeFallback!.length).toBeGreaterThanOrEqual(1);
      expect(router.judgeFallback!.some((t) => t.model?.includes("free"))).toBe(false);
      expect(
        (router.judgeFallback ?? []).some((t) => t.runner === "codex" || t.model?.startsWith("openai/")),
      ).toBe(false);

      const summary = summaryById.get(id);
      expect(summary).toBeDefined();
      expect(summary?.judgeFallbackModels).toBeDefined();
      expect(summary?.judgeFallbackModels!.length).toBeGreaterThanOrEqual(1);
      expect(summary?.roleHeads.manual_tester).toBeDefined();
      expect(summary?.roleHeads.architect).toBeDefined();
      expect(summary?.roleHeads.security).toBeDefined();
    }
  });

  it("switches presets while preserving custom inheritance and worktree settings", () => {
    const profilesFile = join(tempDir, "profiles.json");
    const userDir = join(tempDir, "presets");

    // Seed custom inheritance + worktree settings
    const seeded = applyPreset("antigravity-20", { profilesPath: profilesFile, userDir });
    expect(seeded.preset.id).toBe("antigravity-20");
    expect(seeded.preset.active).toBe(true);

    saveProfiles(
      {
        ...seeded.config,
        inheritance: {
          ...seeded.config.inheritance!,
          extraSkillDirs: ["/tmp/my-custom-skills"],
        },
        worktree: {
          ...seeded.config.worktree!,
          autoPruneStaleHours: 48,
        },
        quotaPolicy: {
          pollIntervalMs: 30_000,
          pools: {
            codex: { reserveFloorPct: 20, maxConcurrency: 2 },
          },
        },
      },
      profilesFile,
    );

    const switched = applyPreset("antigravity-100", { profilesPath: profilesFile, userDir });
    expect(switched.preset.id).toBe("antigravity-100");
    expect(switched.config.activePreset).toBe("antigravity-100");
    expect(switched.config.inheritance?.extraSkillDirs).toEqual(["/tmp/my-custom-skills"]);
    expect(switched.config.worktree?.autoPruneStaleHours).toBe(48);
    expect(switched.config.quotaPolicy?.pollIntervalMs).toBe(30_000);
    expect(switched.config.quotaPolicy?.pools?.codex?.reserveFloorPct).toBe(20);

    const reloaded = loadProfiles(profilesFile).config;
    expect(reloaded.activePreset).toBe("antigravity-100");
    expect(resolveRouterConfig(reloaded).scoreMap["2"].target.model).toBe(
      "gemini-helium-high",
    );
  });

  it("saves custom user presets from draft config, deletes them, and rejects unsafe preset ids", () => {
    const profilesFile = join(tempDir, "profiles.json");
    const userDir = join(tempDir, "presets");

    const base = applyPreset("antigravity-20", { profilesPath: profilesFile, userDir });
    const draft = {
      ...base.config,
      defaultTimeoutMs: 222_000,
      quotaPolicy: {
        pollIntervalMs: 25_000,
      },
    };
    const saved = saveUserPreset(
      "my-team",
      { name: "My Team Preset", description: "Custom snapshot", config: draft },
      { profilesPath: profilesFile, userDir },
    );
    expect(saved.preset.id).toBe("my-team");
    expect(saved.preset.source).toBe("user");
    expect(saved.preset.active).toBe(true);
    expect(saved.config.defaultTimeoutMs).toBe(222_000);
    expect(saved.config.quotaPolicy?.pollIntervalMs).toBe(25_000);

    const del = deleteUserPreset("my-team", { profilesPath: profilesFile, userDir });
    expect(del.deleted).toBe("my-team");
    expect(del.resetToBuiltin).toBe(false);
    expect(del.presets.some((p) => p.id === "my-team")).toBe(false);
    expect(loadProfiles(profilesFile).config.activePreset).toBeUndefined();

    expect(() => deleteUserPreset("antigravity-20", { profilesPath: profilesFile, userDir })).toThrow(
      /not found/,
    );
    expect(() => applyPreset("../escape", { profilesPath: profilesFile, userDir })).toThrow(
      /Invalid preset id/,
    );
    expect(() => applyPreset("does-not-exist", { profilesPath: profilesFile, userDir })).toThrow(
      /not found/,
    );
  });

  it("preserves name and description when updating an active built-in preset and reflects edited reasoning", () => {
    const profilesFile = join(tempDir, "profiles.json");
    const userDir = join(tempDir, "presets");

    const applied = applyPreset("antigravity-20", { profilesPath: profilesFile, userDir });
    const edited = structuredClone(applied.config);
    edited.roles.checker!.chain[0]!.variant = "medium";

    const updated = saveUserPreset(
      "antigravity-20",
      { config: edited },
      { profilesPath: profilesFile, userDir },
    );

    expect(updated.preset.name).toBe(applied.preset.name);
    expect(updated.preset.description).toBe(applied.preset.description);
    expect(updated.preset.source).toBe("user");
    expect(updated.preset.roleHeads.checker).toBe("codex:gpt-6.2-sol#medium");

    // Switching away and back preserves the updated reasoning setting
    applyPreset("antigravity-100", { profilesPath: profilesFile, userDir });
    const reapplied = applyPreset("antigravity-20", { profilesPath: profilesFile, userDir });
    expect(reapplied.config.roles.checker?.chain[0]?.variant).toBe("medium");
  });
});
