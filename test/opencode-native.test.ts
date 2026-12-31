import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHookAdviceFromVerdict, evaluateHookPayloadAsync } from "../src/hooks.ts";
import { installAdapters } from "../src/installer.ts";
import { syncOpenCodeNativeSetup } from "../src/opencode-sync.ts";
import { applyPreset, getPreset } from "../src/presets.ts";
import { detectOpenCodeGoogleUltra, resolveOpenCodeGoogleModel } from "../src/providers.ts";

describe("OpenCode native subagents, Google AI Ultra, and Desktop support", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-oc-native-"));
  });

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("ships valid opencode-ultra preset with Google AI Ultra Gemini, 0 free models, and Codex strictly read-only", () => {
    const preset = getPreset("opencode-ultra");
    expect(preset).not.toBeNull();
    const cfg = preset!.config;

    // Collect every target across roles and router
    const allTargets = [
      ...Object.values(cfg.roles).flatMap((r) => r.chain),
      cfg.router!.judge,
      ...Object.values(cfg.router!.scoreMap).flatMap((s) => [s.target, ...(s.fallback ?? [])]),
      cfg.router!.uiRoute!.target,
      ...(cfg.router!.uiRoute!.fallback ?? []),
    ];

    for (const t of allTargets) {
      expect(t.model ?? "").not.toMatch(/-free\b/i);
      expect(t.model ?? "").not.toMatch(/opencode-go\/(?:step-5|glm-5\.3|kimi-k3\.1-pro)\b/i);
    }

    // No OpenAI/Codex in any non-read-only coding role or score tier
    const codexAllowedReadOnlyRoles = new Set(["checker", "architect", "security"]);
    for (const [roleName, role] of Object.entries(cfg.roles)) {
      if (codexAllowedReadOnlyRoles.has(roleName)) {
        expect(role.readOnly).toBe(true);
        continue;
      }
      for (const t of role.chain) {
        expect(t.runner).not.toBe("codex");
      }
    }
    for (const tier of Object.values(cfg.router!.scoreMap)) {
      for (const t of [tier.target, ...(tier.fallback ?? [])]) {
        expect(t.runner).not.toBe("codex");
      }
    }

    // Primary models use OpenCode Google AI Ultra Gemini + OpenCode Go DeepSeek Flash
    expect(cfg.roles.research!.chain[0]!.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(cfg.router!.scoreMap["2"].target.model).toBe("google/gemini-helium");
    expect(cfg.router!.scoreMap["3"].target.model).toBe("google/gemini-4-neon");
    expect(cfg.router!.scoreMap["4"].target.model).toBe("google/gemini-4-neon");
    expect(cfg.router!.uiRoute!.target.model).toBe("google/gemini-4-neon");
    expect(cfg.roles.checker!.chain[0]!.runner).toBe("opencode");
    expect(cfg.roles.checker!.chain[1]!.runner).toBe("codex");
  });

  it("detects Google AI Ultra version/connection and resolves dynamic provider prefixes", () => {
    const oldCli = detectOpenCodeGoogleUltra(["opencode-go/deepseek-v4.1-flash"], "opencode 2.4.6");
    expect(oldCli.connected).toBe(false);
    expect(oldCli.meetsMinVersion).toBe(false);
    expect(oldCli.note).toContain("2.5.1");

    const disconnected = detectOpenCodeGoogleUltra(
      ["opencode-go/deepseek-v4.1-flash"],
      "opencode 2.5.2",
    );
    expect(disconnected.connected).toBe(false);
    expect(disconnected.meetsMinVersion).toBe(true);
    expect(disconnected.note).toContain("/connect");

    const connectedGoogle = detectOpenCodeGoogleUltra(
      ["opencode-go/deepseek-v4.1-flash", "google/gemini-4-neon", "google/gemini-helium"],
      "opencode 2.5.1",
    );
    expect(connectedGoogle.connected).toBe(true);
    expect(connectedGoogle.providerPrefix).toBe("google");

    const connectedAltPrefix = detectOpenCodeGoogleUltra(
      ["opencode-go/deepseek-v4.1-flash", "google-ultra/gemini-4-neon", "google-ultra/gemini-helium"],
      "opencode 2.5.3",
    );
    expect(connectedAltPrefix.connected).toBe(true);
    expect(connectedAltPrefix.providerPrefix).toBe("google-ultra");
    expect(resolveOpenCodeGoogleModel("google/gemini-helium", ["google-ultra/gemini-helium"]))
      .toBe("google-ultra/gemini-helium");

    expect(
      resolveOpenCodeGoogleModel("google/gemini-4-neon", [
        "opencode-go/deepseek-v4.1-flash",
        "google-ultra/gemini-4-neon",
      ]),
    ).toBe("google-ultra/gemini-4-neon");
  });

  it("syncs native @mesh-* subagents with pinned models and merges opencode.jsonc safely for CLI + Desktop", () => {
    const fakeHome = join(tempDir, "home");
    const ocDir = join(fakeHome, ".config", "opencode");
    mkdirSync(join(ocDir, "agents"), { recursive: true });

    // Pre-existing user config with comments & other MCP servers (must be preserved!)
    writeFileSync(
      join(ocDir, "opencode.jsonc"),
      `{
        // existing user config
        "$schema": "https://opencode.ai/config.json",
        "mcp": {
          "jetbrains": { "type": "remote", "url": "http://127.0.0.1:64342/stream", "enabled": true }
        },
        "plugin": ["superpowers@git+https://github.com/obra/superpowers.git"],
        "shell": "zsh"
      }\n`,
      "utf8",
    );

    // Pre-existing custom user agent (must NOT be overwritten!)
    const customAgentPath = join(ocDir, "agents", "my-custom.md");
    writeFileSync(customAgentPath, "---\ndescription: Custom\nmode: subagent\n---\nKeep me.\n", "utf8");

    const preset = getPreset("opencode-ultra")!;
    const synced = syncOpenCodeNativeSetup(
      { ...preset.config, activePreset: "opencode-ultra" },
      {
        homeDir: fakeHome,
        discoveredModels: [
          "opencode-go/deepseek-v4.1-flash",
          "google-ultra/gemini-4-neon",
          "google-ultra/gemini-4-carbon",
          "google-ultra/gemini-helium",
        ],
        mergeConfig: true,
      },
    );

    expect(synced.agents.map((a) => a.name)).toEqual([
      "mesh-research",
      "mesh-coder",
      "mesh-ui",
      "mesh-checker",
      "mesh-architect",
      "mesh-security",
      "mesh-tester",
      "mesh-coder-s2",
      "mesh-coder-s3",
      "mesh-coder-s4",
      "mesh-coder-s5",
    ]);

    // Prefix auto-resolved from google/* -> google-ultra/*
    const s2Md = readFileSync(join(ocDir, "agents", "mesh-coder-s2.md"), "utf8");
    expect(s2Md).toContain("model: google-ultra/gemini-helium#high");
    const s4Md = readFileSync(join(ocDir, "agents", "mesh-coder-s4.md"), "utf8");
    expect(s4Md).toContain("mode: subagent");
    expect(s4Md).toContain("model: google-ultra/gemini-4-neon#high");
    expect(s4Md).toContain("<!-- managed-by: agent-mesh -->");

    const expectedReadOnlyPermissions = [
      "permissions:",
      "  - action: edit",
      '    resource: "*"',
      "    effect: deny",
      "  - action: write",
      '    resource: "*"',
      "    effect: deny",
      "  - action: shell",
      '    resource: "*"',
      "    effect: deny",
    ].join("\n");

    const researchMd = readFileSync(join(ocDir, "agents", "mesh-research.md"), "utf8");
    expect(researchMd).toContain("model: opencode-go/deepseek-v4.1-flash#high");
    expect(researchMd).toContain(expectedReadOnlyPermissions);
    expect(researchMd).not.toContain("action: bash");

    const checkerMd = readFileSync(join(ocDir, "agents", "mesh-checker.md"), "utf8");
    expect(checkerMd).toContain(expectedReadOnlyPermissions);
    expect(checkerMd).not.toContain("action: bash");

    const architectMd = readFileSync(join(ocDir, "agents", "mesh-architect.md"), "utf8");
    expect(architectMd).toContain("model: google-ultra/gemini-4-neon#max");
    expect(architectMd).toContain(expectedReadOnlyPermissions);
    expect(architectMd).not.toContain("action: bash");
    expect(architectMd).toContain("APPROVE or REVISE");

    const securityMd = readFileSync(join(ocDir, "agents", "mesh-security.md"), "utf8");
    expect(securityMd).toContain("model: google-ultra/gemini-4-carbon#high");
    expect(securityMd).toContain(expectedReadOnlyPermissions);
    expect(securityMd).not.toContain("action: bash");
    expect(securityMd).toContain("OWASP ASVS");

    // Read-write agents (mesh-tester, mesh-coder, mesh-coder-s4) must not deny edit/write/shell.
    const testerMd = readFileSync(join(ocDir, "agents", "mesh-tester.md"), "utf8");
    expect(testerMd).toContain("mode: subagent");
    expect(testerMd).toContain("model: opencode-go/deepseek-v4.1-flash#high");
    expect(testerMd).toContain("Playwright");
    expect(testerMd).toContain("Chrome DevTools");

    const coderMd = readFileSync(join(ocDir, "agents", "mesh-coder.md"), "utf8");
    for (const rwMd of [testerMd, coderMd, s4Md]) {
      expect(rwMd).not.toContain("action: edit");
      expect(rwMd).not.toContain("action: write");
      expect(rwMd).not.toContain("action: shell");
    }

    const instructions = readFileSync(synced.instructionsPath, "utf8");
    expect(instructions).toContain("@mesh-tester");
    expect(instructions).toContain("@mesh-architect");
    expect(instructions).toContain("@mesh-security");
    expect(instructions).toContain("Manual QA & Test Environments");

    // User's custom agent untouched
    expect(readFileSync(customAgentPath, "utf8")).toContain("Keep me.");

    // opencode.jsonc preserved jetbrains + superpowers and added Desktop-safe PATH + instructions
    const mergedCfg = JSON.parse(readFileSync(join(ocDir, "opencode.jsonc"), "utf8")) as {
      mcp: Record<string, { command?: string[]; environment?: { PATH?: string }; url?: string }>;
      plugin: string[];
      instructions: string[];
      shell: string;
    };
    expect(mergedCfg.mcp.jetbrains?.url).toBe("http://127.0.0.1:64342/stream");
    expect(mergedCfg.mcp["agent-mesh"]?.environment?.PATH).toContain("/opt/homebrew/bin");
    expect(mergedCfg.plugin).toContain("superpowers@git+https://github.com/obra/superpowers.git");
    expect(mergedCfg.instructions).toContain(synced.instructionsPath);
    expect(mergedCfg.shell).toBe("zsh");
    expect(existsSync(synced.instructionsPath)).toBe(true);
  });

  it("skips mesh-tester, mesh-architect, and mesh-security sync and removes stale managed files for legacy profiles", () => {
    const fakeHome = join(tempDir, "legacy-home");
    const agentsDir = join(fakeHome, ".config", "opencode", "agents");
    mkdirSync(agentsDir, { recursive: true });
    for (const staleName of ["mesh-tester.md", "mesh-architect.md", "mesh-security.md"]) {
      writeFileSync(
        join(agentsDir, staleName),
        "---\ndescription: stale\nmode: subagent\n---\n<!-- managed-by: agent-mesh -->\nstale\n",
        "utf8",
      );
    }

    const preset = getPreset("opencode-ultra")!;
    const {
      manual_tester: _omitTester,
      architect: _omitArchitect,
      security: _omitSecurity,
      ...legacyRoles
    } = preset.config.roles;
    const synced = syncOpenCodeNativeSetup(
      { ...preset.config, roles: legacyRoles, activePreset: "legacy" },
      {
        homeDir: fakeHome,
        discoveredModels: ["opencode-go/deepseek-v4.1-flash"],
      },
    );

    const names = synced.agents.map((a) => a.name);
    expect(names).not.toContain("mesh-tester");
    expect(names).not.toContain("mesh-architect");
    expect(names).not.toContain("mesh-security");
    expect(existsSync(join(agentsDir, "mesh-tester.md"))).toBe(false);
    expect(existsSync(join(agentsDir, "mesh-architect.md"))).toBe(false);
    expect(existsSync(join(agentsDir, "mesh-security.md"))).toBe(false);
    const instructions = readFileSync(synced.instructionsPath, "utf8");
    expect(instructions).not.toContain("mesh-tester");
    expect(instructions).not.toContain("mesh-architect");
    expect(instructions).not.toContain("mesh-security");
  });

  it("routes OpenCode hooks natively to OpenCode task subagents on opencode-ultra and to MCP only for external harnesses", async () => {
    const profilesFile = join(tempDir, "profiles.json");
    const quotaFile = join(tempDir, "quota.json");
    const cacheFile = join(tempDir, "cache.json");

    const applied = applyPreset("opencode-ultra", {
      profilesPath: profilesFile,
      userDir: join(tempDir, "presets"),
    });

    // Coding score 4 in OpenCode -> native `task` subagent `mesh-coder-s4` (NOT mesh_delegate!)
    const codingAdvice = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "coding",
        score: 4,
        category: "general",
        confidence: 0.9,
        risky: 0.2,
        reason: "Multi-file backend refactor",
        source: "judge",
      },
      applied.config,
      {},
      Date.now(),
      "opencode",
    );
    expect(codingAdvice.recommendedRole).toBe("mesh-coder-s4");
    expect(codingAdvice.directive).toContain('subagent_type: "mesh-coder-s4"');
    expect(codingAdvice.directive).toContain("google/gemini-4-neon#high");
    expect(codingAdvice.directive).not.toContain("mesh_delegate");

    // UI task in OpenCode -> native `mesh-ui`
    const uiAdvice = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "ui",
        score: 3,
        category: "ui",
        confidence: 0.92,
        risky: 0.1,
        reason: "Redesign settings layout",
        source: "judge",
      },
      applied.config,
      {},
      Date.now(),
      "opencode",
    );
    expect(uiAdvice.recommendedRole).toBe("mesh-ui");
    expect(uiAdvice.directive).toContain('subagent_type: "mesh-ui"');

    // Switch to antigravity-20 where checker primary is external Codex CLI -> OpenCode routes checker to MCP mesh_delegate
    const agyApplied = applyPreset("antigravity-20", {
      profilesPath: profilesFile,
      userDir: join(tempDir, "presets"),
    });
    const externalReview = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "review",
        score: 4,
        category: "general",
        confidence: 0.9,
        risky: 0.3,
        reason: "Independent Codex security audit",
        source: "judge",
      },
      agyApplied.config,
      {},
      Date.now(),
      "opencode",
    );
    expect(externalReview.recommendedTool).toBe("mesh_delegate");
    expect(externalReview.directive).toContain('role: "checker"');

    // End-to-end hook plugin install includes Desktop-safe PATH + ctx.directory
    const fakeHome = join(tempDir, "install-home");
    installAdapters({ opencode: true, homeDir: fakeHome, force: true });
    const pluginSrc = readFileSync(
      join(fakeHome, ".config", "opencode", "plugins", "agent-mesh-hook.js"),
      "utf8",
    );
    expect(pluginSrc).toContain("DESKTOP_SAFE_PATH");
    expect(pluginSrc).toContain("/opt/homebrew/bin");
    expect(pluginSrc).toContain("ctx.directory");

    // Also verify evaluateHookPayloadAsync works with opencode-ultra
    applyPreset("opencode-ultra", {
      profilesPath: profilesFile,
      userDir: join(tempDir, "presets"),
    });
    const out = await evaluateHookPayloadAsync(
      "opencode",
      { prompt: "Найди где настраиваются права доступа и собери краткий отчёт" },
      {
        env: { AGENT_MESH_SUBAGENT: undefined },
        profilesPath: profilesFile,
        quotaPath: quotaFile,
        cachePath: cacheFile,
        runJudgeFn: async () => ({
          ok: true,
          runner: "opencode",
          output: JSON.stringify({
            delegate: true,
            intent: "research",
            score: 2,
            category: "general",
            confidence: 0.95,
            risky: 0.05,
            reason: "Locate permissions logic",
          }),
          durationMs: 20,
          exitCode: 0,
          rateLimited: false,
          errorKind: "none",
        }),
      },
    );
    expect(out.intent).toBe("research");
    expect(out.systemPrompt).toContain('subagent_type: "mesh-research"');
  });

  it('routes OpenCode "qa" intents to the native mesh-tester subagent', () => {
    const profilesFile = join(tempDir, "profiles.json");
    const applied = applyPreset("opencode-ultra", {
      profilesPath: profilesFile,
      userDir: join(tempDir, "presets"),
    });

    const qaAdvice = buildHookAdviceFromVerdict(
      {
        delegate: true,
        intent: "qa",
        score: 3,
        category: "general",
        confidence: 0.9,
        risky: 0.2,
        reason: "Playwright verification of the login flow",
        source: "judge",
      },
      applied.config,
      {},
      Date.now(),
      "opencode",
    );

    expect(qaAdvice.recommendedRole).toBe("mesh-tester");
    expect(qaAdvice.preferNativeSubagent).toBe(true);
    expect(qaAdvice.directive).toContain('subagent_type: "mesh-tester"');
    expect(qaAdvice.directive).toContain("deepseek-v4.1-flash");
  });
});
