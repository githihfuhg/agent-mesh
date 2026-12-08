import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfiles } from "../src/config.ts";
import { recordAuthError } from "../src/quota.ts";
import { startWebUiServer, type WebUiServerHandle } from "../src/web/server.ts";

describe("web UI server", () => {
  let tempDir = "";
  let handle: WebUiServerHandle | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "agent-mesh-web-"));
  });

  afterEach(() => {
    if (handle) {
      handle.stop();
      handle = null;
    }
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("serves HTML, state API, config persistence, quota clear, and router tester", async () => {
    const profilesFile = join(tempDir, "profiles.json");
    const quotaFile = join(tempDir, "quota.json");
    const ledgerFile = join(tempDir, "ledger.jsonl");

    recordAuthError({ runner: "codex", model: "gpt-6.1-sol" }, "Not logged in", quotaFile);

    handle = await startWebUiServer({
      port: 0,
      openBrowser: false,
      profilesPath: profilesFile,
      quotaPath: quotaFile,
      ledgerPath: ledgerFile,
      homeDir: tempDir,
      runTargetFn: async (req) => ({
        ok: true,
        runner: req.target.runner,
        model: req.target.model,
        output: '{"score": 3, "confidence": 0.9, "risky": 0.1, "reason": "standard feature"}',
        durationMs: 20,
        exitCode: 0,
        rateLimited: false,
        errorKind: "none",
      }),
    });

    const htmlRes = await fetch(`${handle.url}/`);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("<title>agent-mesh</title>");
    expect(html).toContain('<div id="root"></div>');

    const assetMatch = html.match(/\/assets\/[^"']+\.js/);
    expect(assetMatch).toBeTruthy();
    if (assetMatch) {
      const assetRes = await fetch(`${handle.url}${assetMatch[0]}`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toContain("javascript");
    }

    const unknownApiRes = await fetch(`${handle.url}/api/does-not-exist`);
    expect(unknownApiRes.status).toBe(404);

    const stateRes = await fetch(`${handle.url}/api/state`);
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as {
      config: {
        router?: { enabled: boolean; uiRoute?: { enabled: boolean } };
        inheritance?: { enabled: boolean };
        worktree?: { alwaysCleanupDirectory: boolean };
      };
      providers: Array<{ runner: string }>;
      quotaState: Record<string, { authError?: boolean }>;
      context: { skills: unknown[]; mcpServers: unknown[] };
      worktrees: unknown[];
    };
    expect(stateJson.config.router?.enabled).toBe(true);
    expect(stateJson.config.router?.uiRoute?.enabled).toBe(true);
    expect(stateJson.config.inheritance?.enabled).toBe(true);
    expect(stateJson.config.worktree?.alwaysCleanupDirectory).toBe(true);
    expect(Array.isArray(stateJson.context.skills)).toBe(true);
    expect(Array.isArray(stateJson.worktrees)).toBe(true);
    expect(stateJson.providers.map((p) => p.runner)).toEqual([
      "opencode",
      "codex",
      "antigravity",
      "claude",
      "ollama",
    ]);
    expect(stateJson.quotaState["provider:codex"]?.authError).toBe(true);

    // Save updated config
    const { config } = loadProfiles();
    const updated = { ...config, defaultTimeoutMs: 195_000 };
    const putRes = await fetch(`${handle.url}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(updated),
    });
    expect(putRes.status).toBe(200);
    expect(JSON.parse(readFileSync(profilesFile, "utf8")).defaultTimeoutMs).toBe(195_000);

    // Clear quota/auth error
    const clearRes = await fetch(`${handle.url}/api/quota/clear`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "provider:codex" }),
    });
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as {
      quotaState: Record<string, { authError?: boolean }>;
    };
    expect(clearJson.quotaState["provider:codex"]?.authError).toBe(false);

    // Test router endpoint
    const routeRes = await fetch(`${handle.url}/api/router/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "Add pagination to GET /users", role: "coder_routine" }),
    });
    expect(routeRes.status).toBe(200);
    const routeJson = (await routeRes.json()) as {
      judge: { effectiveScore: number };
      selectedTarget: { runner: string };
    };
    expect(routeJson.judge.effectiveScore).toBe(3);
    expect(routeJson.selectedTarget.runner).toBe("opencode");

    // Sync context endpoint
    const syncRes = await fetch(`${handle.url}/api/context/sync`, { method: "POST" });
    expect(syncRes.status).toBe(200);
    const syncJson = (await syncRes.json()) as { ok: boolean; synced: unknown[] };
    expect(syncJson.ok).toBe(true);

    // Clean worktrees endpoint
    const cleanRes = await fetch(`${handle.url}/api/worktrees/clean`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(cleanRes.status).toBe(200);
    const cleanJson = (await cleanRes.json()) as { ok: boolean; worktrees: unknown[] };
    expect(cleanJson.ok).toBe(true);
  });
});
