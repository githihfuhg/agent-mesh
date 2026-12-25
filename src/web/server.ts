import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import {
  loadProfiles,
  resolveInheritanceConfig,
  resolveRouterConfig,
  resolveWorktreeConfig,
  saveProfiles,
} from "../config.ts";
import { captureContextSnapshot, syncSkillsAcrossClients } from "../context.ts";
import { readLedger, summarizeLedger } from "../ledger.ts";
import { syncOpenCodeNativeSetup } from "../opencode-sync.ts";
import { ledgerPath, profilesPath, quotaStatePath } from "../paths.ts";
import { applyPreset, deleteUserPreset, listPresets, saveUserPreset } from "../presets.ts";
import { discoverProviders } from "../providers.ts";
import { clearAllCooldowns, clearCooldown, loadQuotaState } from "../quota.ts";
import { readQuotaBudget, refreshQuotaBudget, startQuotaMonitorPoller } from "../quota-monitor.ts";
import { classifyTask } from "../router.ts";
import { defaultRunTarget, type RunTargetFn } from "../runners/index.ts";
import { listLiveRuns, readRunLog } from "../runs.ts";
import type { HarnessQuotaSnapshot, ProfilesConfig } from "../types.ts";
import { collectHarnessQuotas } from "../usage.ts";
import { listManagedWorktrees, pruneManagedWorktrees } from "../worktree.ts";

export interface WebUiServerOptions {
  port?: number;
  hostname?: string;
  openBrowser?: boolean;
  profilesPath?: string;
  quotaPath?: string;
  ledgerPath?: string;
  userPresetsDir?: string;
  homeDir?: string;
  codexLive?: boolean;
  runTargetFn?: RunTargetFn;
}

export interface WebUiServerHandle {
  server: ReturnType<typeof Bun.serve>;
  url: string;
  stop: () => void;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".map": "application/json; charset=utf-8",
};

function jsonResponse(data: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function serveStaticFile(distDir: string, pathname: string): Response {
  const indexHtmlPath = join(distDir, "index.html");
  if (!existsSync(indexHtmlPath)) {
    return new Response(
      "agent-mesh Web UI bundle not built yet. Run: cd web && ./node_modules/.bin/vite build",
      {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      },
    );
  }

  const trimmed = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = resolve(distDir, trimmed);

  if (candidate !== distDir && !candidate.startsWith(distDir + sep)) {
    return new Response("Forbidden", { status: 403 });
  }

  const targetFile =
    existsSync(candidate) && statSync(candidate).isFile() ? candidate : indexHtmlPath;
  const ext = extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
  const isImmutableAsset = targetFile.startsWith(join(distDir, "assets") + sep);

  return new Response(readFileSync(targetFile), {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": isImmutableAsset ? "public, max-age=31536000, immutable" : "no-cache",
    },
  });
}

export async function startWebUiServer(opts?: WebUiServerOptions): Promise<WebUiServerHandle> {
  const distDir = resolve(dirname(import.meta.path), "../../web/dist");

  const port = opts?.port ?? 4173;
  const hostname = opts?.hostname ?? "127.0.0.1";
  const customProfilesPath = opts?.profilesPath;
  const customQuotaPath = opts?.quotaPath ?? quotaStatePath();
  const liveProfile = !customProfilesPath && !opts?.quotaPath;
  const customLedgerPath = opts?.ledgerPath ?? ledgerPath();

  let usageCache: { at: number; harnesses: HarnessQuotaSnapshot[] } | null = null;
  let usageInFlight: Promise<HarnessQuotaSnapshot[]> | null = null;
  const USAGE_CACHE_TTL_MS = 60_000;

  async function getHarnessQuotas(forceRefresh: boolean): Promise<{
    harnesses: HarnessQuotaSnapshot[];
    cached: boolean;
  }> {
    const now = Date.now();
    if (!forceRefresh && usageCache && now - usageCache.at < USAGE_CACHE_TTL_MS) {
      return { harnesses: usageCache.harnesses, cached: true };
    }
    if (!usageInFlight) {
      usageInFlight = collectHarnessQuotas({
        ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
        ...(opts?.codexLive === false ? { codexLive: false } : {}),
      }).finally(() => {
        usageInFlight = null;
      });
    }
    const harnesses = await usageInFlight;
    usageCache = { at: Date.now(), harnesses };
    return { harnesses, cached: false };
  }

  const server = Bun.serve({
    hostname,
    port,
    idleTimeout: 60,
    async fetch(req) {
      const url = new URL(req.url);

      if (req.method === "GET" && url.pathname === "/api/state") {
        try {
          const { config, source } = loadProfiles(customProfilesPath);
          const inheritance = resolveInheritanceConfig(config);
          const worktreePolicy = resolveWorktreeConfig(config);
          const hydrated: ProfilesConfig = {
            ...config,
            router: resolveRouterConfig(config),
            inheritance,
            worktree: worktreePolicy,
          };
          const quotaState = loadQuotaState(customQuotaPath);
          const ledgerSummary = summarizeLedger(readLedger(customLedgerPath));
          const providers = await discoverProviders({
            ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
            quotaPath: customQuotaPath,
          });
          const context = captureContextSnapshot({
            cwd: process.cwd(),
            ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
            inheritance,
          });
          const worktrees = listManagedWorktrees();
          const presets = listPresets({
            profilesPath: customProfilesPath,
            userDir: opts?.userPresetsDir,
            activePreset: hydrated.activePreset,
          });

          return jsonResponse({
            profilesSource: source,
            userProfilesPath: customProfilesPath ?? profilesPath(),
            config: hydrated,
            presets,
            quotaState,
            ledgerSummary,
            providers,
            context,
            worktrees,
          });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            500,
          );
        }
      }

      if (req.method === "GET" && url.pathname === "/api/usage") {
        try {
          const refresh = url.searchParams.get("refresh") === "1";
          const { harnesses, cached } = await getHarnessQuotas(refresh);
          const quotaBudget = !cached
            ? await refreshQuotaBudget({ force: refresh, collectFn: async () => harnesses })
            : readQuotaBudget();
          return jsonResponse({ harnesses, cached, ...(quotaBudget ? { quotaBudget } : {}) });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            500,
          );
        }
      }

      if (req.method === "GET" && url.pathname === "/api/quota/budget") {
        try {
          const refresh = url.searchParams.get("refresh") === "1";
          const collectFn = () =>
            collectHarnessQuotas({
              ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
              ...(opts?.codexLive === false ? { codexLive: false } : {}),
            });
          const quotaBudget = refresh
            ? await refreshQuotaBudget({ force: true, collectFn })
            : (readQuotaBudget() ?? (await refreshQuotaBudget({ collectFn })));
          return jsonResponse({ quotaBudget });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            500,
          );
        }
      }

      if (req.method === "GET" && url.pathname === "/api/runs/live") {
        try {
          return jsonResponse({ runs: listLiveRuns() });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            500,
          );
        }
      }

      if (req.method === "GET" && url.pathname === "/api/runs/log") {
        const id = url.searchParams.get("id")?.trim();
        if (!id) return jsonResponse({ error: "Missing id query parameter" }, 400);
        const log = readRunLog(id);
        if (log === null) return jsonResponse({ error: "Run log not found" }, 404);
        return jsonResponse({ id, log });
      }

      if (req.method === "POST" && url.pathname === "/api/providers/rescan") {
        try {
          const providers = await discoverProviders({
            ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
            quotaPath: customQuotaPath,
          });
          return jsonResponse({ providers });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            500,
          );
        }
      }

      if (req.method === "POST" && url.pathname === "/api/presets/apply") {
        try {
          const body = (await req.json()) as { preset?: string };
          if (!body.preset?.trim()) {
            return jsonResponse({ error: "Missing preset id" }, 400);
          }
          const applied = applyPreset(body.preset.trim(), {
            profilesPath: customProfilesPath,
            userDir: opts?.userPresetsDir,
          });
          if (liveProfile) {
            void refreshQuotaBudget({ force: true, config: applied.config }).catch(() => {});
          }
          return jsonResponse({
            ok: true,
            activePreset: applied.preset.id,
            savedTo: applied.savedTo,
            preset: applied.preset,
            presets: applied.presets,
            config: applied.config,
          });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            400,
          );
        }
      }

      if (req.method === "POST" && url.pathname === "/api/presets/save") {
        try {
          const body = (await req.json()) as {
            id?: string;
            name?: string;
            description?: string;
            config?: ProfilesConfig;
          };
          if (!body.id?.trim()) {
            return jsonResponse({ error: "Missing preset id" }, 400);
          }
          const saved = saveUserPreset(
            body.id.trim(),
            { name: body.name, description: body.description, config: body.config },
            {
              profilesPath: customProfilesPath,
              userDir: opts?.userPresetsDir,
            },
          );
          if (liveProfile) {
            void refreshQuotaBudget({ force: true, config: saved.config }).catch(() => {});
          }
          return jsonResponse({
            ok: true,
            activePreset: saved.preset.id,
            savedTo: saved.savedTo,
            preset: saved.preset,
            presets: saved.presets,
            config: saved.config,
          });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            400,
          );
        }
      }

      if (req.method === "POST" && url.pathname === "/api/presets/delete") {
        try {
          const body = (await req.json()) as { id?: string };
          if (!body.id?.trim()) {
            return jsonResponse({ error: "Missing preset id" }, 400);
          }
          const deleted = deleteUserPreset(body.id.trim(), {
            profilesPath: customProfilesPath,
            userDir: opts?.userPresetsDir,
          });
          if (liveProfile) {
            void refreshQuotaBudget({ force: true, config: deleted.config }).catch(() => {});
          }
          return jsonResponse({
            ok: true,
            deleted: deleted.deleted,
            resetToBuiltin: deleted.resetToBuiltin,
            activePreset: deleted.config.activePreset ?? null,
            presets: deleted.presets,
            config: deleted.config,
          });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            400,
          );
        }
      }

      if (req.method === "PUT" && url.pathname === "/api/config") {
        try {
          const body = (await req.json()) as ProfilesConfig;
          const savedTo = saveProfiles(body, customProfilesPath);
          const { config } = loadProfiles(savedTo);
          if (!customProfilesPath && existsSync(join(opts?.homeDir ?? homedir(), ".config", "opencode"))) {
            try {
              syncOpenCodeNativeSetup(config, {
                homeDir: opts?.homeDir,
                mergeConfig: false,
              });
            } catch {
              // Non-fatal OpenCode native subagent sync error.
            }
          }
          if (liveProfile) {
            void refreshQuotaBudget({ force: true, config }).catch(() => {});
          }
          const presets = listPresets({
            profilesPath: savedTo,
            userDir: opts?.userPresetsDir,
            activePreset: config.activePreset,
          });
          return jsonResponse({
            ok: true,
            savedTo,
            presets,
            config: {
              ...config,
              router: resolveRouterConfig(config),
              inheritance: resolveInheritanceConfig(config),
              worktree: resolveWorktreeConfig(config),
            },
          });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            400,
          );
        }
      }

      if (req.method === "POST" && url.pathname === "/api/quota/clear") {
        try {
          const body = (await req.json().catch(() => ({}))) as { key?: string };
          if (body.key) {
            clearCooldown(body.key, customQuotaPath);
          } else {
            clearAllCooldowns(customQuotaPath);
          }
          if (liveProfile) {
            void refreshQuotaBudget({ force: true }).catch(() => {});
          }
          return jsonResponse({ ok: true, quotaState: loadQuotaState(customQuotaPath) });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            400,
          );
        }
      }

      if (req.method === "POST" && url.pathname === "/api/router/test") {
        try {
          const body = (await req.json()) as { task?: string; role?: string };
          if (!body.task?.trim()) {
            return jsonResponse({ error: "Missing task text" }, 400);
          }
          const { config } = loadProfiles(customProfilesPath);
          const routed = await classifyTask({
            task: body.task.trim(),
            role: body.role?.trim() || "coder_routine",
            cwd: process.cwd(),
            config: { ...config, router: resolveRouterConfig(config) },
            runTargetFn: opts?.runTargetFn ?? defaultRunTarget,
            quotaState: loadQuotaState(customQuotaPath),
            recordQuota: true,
            ...(customQuotaPath ? { quotaPath: customQuotaPath } : {}),
          });
          return jsonResponse({
            judge: routed.judge,
            selectedTarget: routed.chain[0] ?? null,
            chain: routed.chain,
          });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            500,
          );
        }
      }

      if (req.method === "POST" && url.pathname === "/api/context/sync") {
        try {
          const { config } = loadProfiles(customProfilesPath);
          const inheritance = resolveInheritanceConfig(config);
          const syncRes = syncSkillsAcrossClients({
            ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
            extraDirs: inheritance.extraSkillDirs,
          });
          const context = captureContextSnapshot({
            cwd: process.cwd(),
            ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
            inheritance,
          });
          return jsonResponse({ ok: true, ...syncRes, context });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            500,
          );
        }
      }

      if (req.method === "POST" && url.pathname === "/api/worktrees/clean") {
        try {
          const body = (await req.json().catch(() => ({}))) as {
            worktreePath?: string;
            deleteBranches?: boolean;
          };
          const result = await pruneManagedWorktrees({
            ...(body.worktreePath ? { targetPath: body.worktreePath } : {}),
            deleteBranches: Boolean(body.deleteBranches),
          });
          const worktrees = listManagedWorktrees();
          return jsonResponse({ ok: true, result, worktrees });
        } catch (error) {
          return jsonResponse(
            { error: error instanceof Error ? error.message : String(error) },
            500,
          );
        }
      }

      if (url.pathname.startsWith("/api/")) {
        return jsonResponse({ error: "Not found" }, 404);
      }

      if (req.method === "GET") {
        return serveStaticFile(distDir, url.pathname);
      }

      return jsonResponse({ error: "Not found" }, 404);
    },
  });

  const serverUrl = `http://${hostname}:${server.port}`;
  const poller = !opts?.profilesPath ? startQuotaMonitorPoller() : null;

  if (opts?.openBrowser !== false && process.platform === "darwin") {
    try {
      Bun.spawn(["open", serverUrl], { stdout: "ignore", stderr: "ignore" });
    } catch {
      // Best effort.
    }
  }

  return {
    server,
    url: serverUrl,
    stop: () => {
      poller?.stop();
      server.stop(true);
    },
  };
}
