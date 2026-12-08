import { accessSync, constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { authFixCommandFor, isAuthError, loadQuotaState } from "./quota.ts";
import { parseAgyModelsOutput } from "./runners/antigravity.ts";
import { runSubprocess } from "./runners/shared.ts";
import type { ProviderStatus, QuotaEntry, RunnerKind } from "./types.ts";

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveBinary(name: string, homeDir: string = homedir()): string | null {
  const fromPath = Bun.which(name);
  if (fromPath && isExecutable(fromPath)) return fromPath;

  const staticCandidates = [
    join("/opt/homebrew/bin", name),
    join("/usr/local/bin", name),
    join(homeDir, ".local", "bin", name),
    join(homeDir, ".bun", "bin", name),
    join(homeDir, ".antigravity", "bin", name),
  ];

  for (const candidate of staticCandidates) {
    if (existsSync(candidate) && isExecutable(candidate)) {
      return candidate;
    }
  }

  const nvmDir = join(homeDir, ".nvm", "versions", "node");
  if (existsSync(nvmDir)) {
    try {
      const versions = readdirSync(nvmDir).sort().reverse();
      for (const ver of versions) {
        const candidate = join(nvmDir, ver, "bin", name);
        if (existsSync(candidate) && isExecutable(candidate)) {
          return candidate;
        }
      }
    } catch {
      // Ignore unreadable nvm dir.
    }
  }

  return null;
}

export function parseCodexModelsCache(rawJson: unknown): string[] {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) return [];
  const modelsField = (rawJson as Record<string, unknown>).models;
  if (!Array.isArray(modelsField)) return [];

  const slugs: string[] = [];
  for (const item of modelsField) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.visibility === "hide") continue;
    const slug =
      typeof rec.slug === "string"
        ? rec.slug
        : typeof rec.id === "string"
          ? rec.id
          : typeof rec.name === "string"
            ? rec.name
            : "";
    if (slug && !slugs.includes(slug)) {
      slugs.push(slug);
    }
  }
  return slugs;
}

const DEFAULT_CODEX_MODELS = ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol", "gpt-5.4"];
const DEFAULT_AGY_TIER_ALIASES = ["pro", "flash", "flash_lite"];
const DEFAULT_CLAUDE_MODELS = [
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
];

function recordedAuthErrorFor(
  runner: RunnerKind,
  quotaState: Record<string, QuotaEntry>,
): QuotaEntry | undefined {
  if (runner === "opencode") {
    return Object.values(quotaState).find(
      (entry) => entry.authError && entry.key.startsWith("opencode-provider:"),
    );
  }
  const direct = quotaState[`provider:${runner}`];
  return direct?.authError ? direct : undefined;
}

async function probeOpenCode(
  homeDir: string,
  quotaState: Record<string, QuotaEntry>,
  timeoutMs: number,
): Promise<ProviderStatus> {
  const binary = resolveBinary("opencode", homeDir);
  if (!binary) {
    return {
      runner: "opencode",
      installed: false,
      authenticated: false,
      authStatus: "not_installed",
      authDetail: "opencode binary not found in PATH",
      models: [],
    };
  }

  const res = await runSubprocess([binary, "models"], { cwd: homeDir, timeoutMs });
  if (res.exitCode !== 0) {
    const errText = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
    return {
      runner: "opencode",
      installed: true,
      binaryPath: binary,
      authenticated: false,
      authStatus: "auth_error",
      authDetail: errText,
      fixCommand: authFixCommandFor("opencode"),
      models: [],
    };
  }

  const models = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[a-z0-9._-]+\/[a-z0-9._:/-]+$/i.test(line));

  const subAuthErr = recordedAuthErrorFor("opencode", quotaState);
  if (subAuthErr) {
    return {
      runner: "opencode",
      installed: true,
      binaryPath: binary,
      authenticated: false,
      authStatus: "auth_error",
      authDetail: `${subAuthErr.key}: ${subAuthErr.lastError ?? "Authentication error"}`,
      fixCommand: subAuthErr.authFixCommand ?? authFixCommandFor("opencode"),
      models,
    };
  }

  return {
    runner: "opencode",
    installed: true,
    binaryPath: binary,
    authenticated: models.length > 0,
    authStatus: models.length > 0 ? "ok" : "unknown",
    authDetail:
      models.length > 0
        ? `Ready (${models.length} models configured)`
        : "Installed, no models returned by `opencode models`",
    models,
  };
}

async function probeCodex(
  homeDir: string,
  quotaState: Record<string, QuotaEntry>,
  timeoutMs: number,
): Promise<ProviderStatus> {
  const binary = resolveBinary("codex", homeDir);
  if (!binary) {
    return {
      runner: "codex",
      installed: false,
      authenticated: false,
      authStatus: "not_installed",
      authDetail: "codex binary not found in PATH",
      models: [],
    };
  }

  let models = [...DEFAULT_CODEX_MODELS];
  const cachePath = join(homeDir, ".codex", "models_cache.json");
  if (existsSync(cachePath)) {
    try {
      const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as unknown;
      const fromCache = parseCodexModelsCache(parsed);
      if (fromCache.length > 0) models = fromCache;
    } catch {
      // Keep default list.
    }
  }

  const recorded = recordedAuthErrorFor("codex", quotaState);
  if (recorded) {
    return {
      runner: "codex",
      installed: true,
      binaryPath: binary,
      authenticated: false,
      authStatus: "auth_error",
      authDetail: recorded.lastError ?? "Authentication error recorded",
      fixCommand: recorded.authFixCommand ?? authFixCommandFor("codex"),
      models,
    };
  }

  const statusRes = await runSubprocess([binary, "login", "status"], {
    cwd: homeDir,
    timeoutMs: Math.min(timeoutMs, 5000),
  });
  const combined = `${statusRes.stdout}\n${statusRes.stderr}`.trim();
  const loggedIn = statusRes.exitCode === 0 && /logged in/i.test(combined);

  return {
    runner: "codex",
    installed: true,
    binaryPath: binary,
    authenticated: loggedIn,
    authStatus: loggedIn ? "ok" : "auth_error",
    authDetail: combined || (loggedIn ? "Logged in" : "Not logged in"),
    ...(loggedIn ? {} : { fixCommand: authFixCommandFor("codex") }),
    models,
  };
}

async function probeAntigravity(
  homeDir: string,
  quotaState: Record<string, QuotaEntry>,
  timeoutMs: number,
): Promise<ProviderStatus> {
  const binary = resolveBinary("agy", homeDir);
  if (!binary) {
    return {
      runner: "antigravity",
      installed: false,
      authenticated: false,
      authStatus: "not_installed",
      authDetail: "agy CLI not found in PATH (desktop app does not expose headless runner)",
      fixCommand: "brew install --cask antigravity-cli",
      models: [],
    };
  }

  const recorded = recordedAuthErrorFor("antigravity", quotaState);
  if (recorded) {
    return {
      runner: "antigravity",
      installed: true,
      binaryPath: binary,
      authenticated: false,
      authStatus: "auth_error",
      authDetail: recorded.lastError ?? "Authentication error recorded",
      fixCommand: recorded.authFixCommand ?? authFixCommandFor("antigravity"),
      models: [...DEFAULT_AGY_TIER_ALIASES],
    };
  }

  const res = await runSubprocess([binary, "models"], {
    cwd: homeDir,
    timeoutMs: Math.min(timeoutMs, 8000),
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();

  if (res.exitCode !== 0 && (isAuthError(combined) || /sign in|log ?in|oauth/i.test(combined))) {
    return {
      runner: "antigravity",
      installed: true,
      binaryPath: binary,
      authenticated: false,
      authStatus: "auth_error",
      authDetail: combined || "Authentication required",
      fixCommand: authFixCommandFor("antigravity"),
      models: [...DEFAULT_AGY_TIER_ALIASES],
    };
  }

  const parsed = res.exitCode === 0 ? parseAgyModelsOutput(res.stdout) : [];
  const models = [...parsed];
  for (const alias of DEFAULT_AGY_TIER_ALIASES) {
    if (!models.includes(alias)) models.push(alias);
  }

  return {
    runner: "antigravity",
    installed: true,
    binaryPath: binary,
    authenticated: res.exitCode === 0,
    authStatus: res.exitCode === 0 ? "ok" : "unknown",
    authDetail:
      res.exitCode === 0
        ? `Ready (${models.length} models/aliases)`
        : combined || `agy models exited with ${res.exitCode}`,
    models,
  };
}

async function probeClaude(
  homeDir: string,
  quotaState: Record<string, QuotaEntry>,
  timeoutMs: number,
): Promise<ProviderStatus> {
  const binary = resolveBinary("claude", homeDir);
  const models = new Set<string>(DEFAULT_CLAUDE_MODELS);
  const settingsPath = join(homeDir, ".claude", "settings.json");
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
      const modelSettings = parsed.modelSettings;
      if (modelSettings && typeof modelSettings === "object" && !Array.isArray(modelSettings)) {
        for (const key of Object.keys(modelSettings)) {
          models.add(key);
        }
      }
    } catch {
      // Ignore invalid settings.
    }
  }

  if (!binary) {
    return {
      runner: "claude",
      installed: false,
      authenticated: false,
      authStatus: "not_installed",
      authDetail: "claude CLI not found in PATH",
      models: [],
    };
  }

  const recorded = recordedAuthErrorFor("claude", quotaState);
  if (recorded) {
    return {
      runner: "claude",
      installed: true,
      binaryPath: binary,
      authenticated: false,
      authStatus: "auth_error",
      authDetail: recorded.lastError ?? "Authentication error recorded",
      fixCommand: recorded.authFixCommand ?? authFixCommandFor("claude"),
      models: [...models],
    };
  }

  const res = await runSubprocess([binary, "auth", "status"], {
    cwd: homeDir,
    timeoutMs: Math.min(timeoutMs, 4000),
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const ok = res.exitCode === 0 && !/not logged|login required|unauthorized/i.test(combined);

  return {
    runner: "claude",
    installed: true,
    binaryPath: binary,
    authenticated: ok,
    authStatus: ok ? "ok" : "auth_error",
    authDetail: combined || (ok ? "Authenticated" : "Authentication required"),
    ...(ok ? {} : { fixCommand: authFixCommandFor("claude") }),
    models: [...models],
  };
}

async function probeOllama(
  homeDir: string,
  quotaState: Record<string, QuotaEntry>,
): Promise<ProviderStatus> {
  const binary = resolveBinary("ollama", homeDir);
  const recorded = recordedAuthErrorFor("ollama", quotaState);

  try {
    const resp = await fetch("http://127.0.0.1:11434/api/tags", {
      signal: AbortSignal.timeout(1500),
    });
    if (!resp.ok) {
      return {
        runner: "ollama",
        installed: Boolean(binary),
        ...(binary ? { binaryPath: binary } : {}),
        authenticated: false,
        authStatus: binary ? "unknown" : "not_installed",
        authDetail: `Ollama API responded with HTTP ${resp.status}`,
        fixCommand: authFixCommandFor("ollama"),
        models: [],
      };
    }

    const data = (await resp.json()) as { models?: Array<{ name?: string }> };
    const models = (data.models ?? [])
      .map((m) => m.name)
      .filter((name): name is string => typeof name === "string" && name.length > 0);

    return {
      runner: "ollama",
      installed: true,
      ...(binary ? { binaryPath: binary } : {}),
      authenticated: !recorded,
      authStatus: recorded ? "auth_error" : "ok",
      authDetail: recorded
        ? recorded.lastError ?? "Error"
        : `Running on 127.0.0.1:11434 (${models.length} local model(s))`,
      models,
    };
  } catch {
    if (!binary) {
      return {
        runner: "ollama",
        installed: false,
        authenticated: false,
        authStatus: "not_installed",
        authDetail: "ollama not installed and daemon not reachable on 127.0.0.1:11434",
        models: [],
      };
    }
    return {
      runner: "ollama",
      installed: true,
      binaryPath: binary,
      authenticated: false,
      authStatus: "unknown",
      authDetail: "ollama installed, daemon not running on 127.0.0.1:11434",
      fixCommand: authFixCommandFor("ollama"),
      models: [],
    };
  }
}

export async function discoverProviders(opts?: {
  homeDir?: string;
  quotaPath?: string;
  timeoutMs?: number;
}): Promise<ProviderStatus[]> {
  const homeDir = opts?.homeDir ?? homedir();
  const timeoutMs = opts?.timeoutMs ?? 12_000;
  const quotaState = loadQuotaState(opts?.quotaPath);

  return Promise.all([
    probeOpenCode(homeDir, quotaState, timeoutMs),
    probeCodex(homeDir, quotaState, timeoutMs),
    probeAntigravity(homeDir, quotaState, timeoutMs),
    probeClaude(homeDir, quotaState, timeoutMs),
    probeOllama(homeDir, quotaState),
  ]);
}
