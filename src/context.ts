import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type {
  ContextSnapshot,
  DiscoveredMcpServer,
  DiscoveredSkill,
  InheritanceConfig,
  ProjectRuleExcerpt,
  RedactedMcpServer,
  RunnerKind,
  SkillSource,
  TaskCategory,
} from "./types.ts";

const SOURCE_PRIORITY: Record<SkillSource, number> = {
  workspace: 7,
  agents: 6,
  antigravity: 5,
  codex: 4,
  claude: 3,
  opencode: 2,
  custom: 1,
};

const UI_SKILL_HINTS = [
  "unslop-ui",
  "better-ui",
  "better-typography",
  "improve-animations",
  "modern-web-guidance",
  "generative_ui",
];

const SYNCED_SKILLS_MARKER = ".agent-mesh-synced-skills.json";

function safeReadText(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function stripJsonComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    out += ch;
  }

  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseSkillFrontmatter(markdown: string, fallbackName: string): {
  name: string;
  description: string;
  body: string;
} {
  const match = markdown.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?([\s\S]*)$/);
  if (!match) {
    const firstPara =
      markdown
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#")) ?? "";
    return {
      name: fallbackName,
      description: firstPara.slice(0, 180),
      body: markdown.trim(),
    };
  }

  const frontmatter = match[1]!;
  const body = (match[2] ?? "").trim();
  let name = fallbackName;
  let description = "";

  const nameMatch = frontmatter.match(/^name:\s*["']?(.+?)["']?\s*$/m);
  if (nameMatch?.[1]) {
    name = nameMatch[1].trim();
  }
  const descMatch = frontmatter.match(/^description:\s*["']?(.+?)["']?\s*$/m);
  if (descMatch?.[1]) {
    description = descMatch[1].trim();
  }

  return { name, description, body: body || markdown.trim() };
}

function scanSkillsRoot(
  dir: string,
  source: SkillSource,
  into: Map<string, DiscoveredSkill>,
): void {
  if (!existsSync(dir)) return;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const skillDir = join(dir, entry);
    const skillMd = join(skillDir, "SKILL.md");
    if (!existsSync(skillMd)) continue;

    const raw = safeReadText(skillMd);
    if (!raw) continue;

    const parsed = parseSkillFrontmatter(raw, entry);
    const existing = into.get(parsed.name);
    if (!existing || SOURCE_PRIORITY[source] > SOURCE_PRIORITY[existing.source]) {
      into.set(parsed.name, {
        name: parsed.name,
        description: parsed.description,
        path: skillMd,
        source,
        content: raw.trim(),
      });
    }
  }
}

export function discoverSkills(opts?: {
  cwd?: string;
  homeDir?: string;
  extraDirs?: string[];
}): DiscoveredSkill[] {
  const home = opts?.homeDir ?? homedir();
  const cwd = opts?.cwd;
  const map = new Map<string, DiscoveredSkill>();

  if (cwd) {
    scanSkillsRoot(join(cwd, ".agents", "skills"), "workspace", map);
    scanSkillsRoot(join(cwd, ".claude", "skills"), "workspace", map);
    scanSkillsRoot(join(cwd, ".gemini", "skills"), "workspace", map);
  }

  scanSkillsRoot(join(home, ".agents", "skills"), "agents", map);

  const pluginsDir = join(home, ".gemini", "config", "plugins");
  if (existsSync(pluginsDir)) {
    try {
      for (const pluginName of readdirSync(pluginsDir)) {
        scanSkillsRoot(join(pluginsDir, pluginName, "skills"), "antigravity", map);
      }
    } catch {
      // Ignore unreadable plugin dir.
    }
  }

  scanSkillsRoot(join(home, ".codex", "skills"), "codex", map);
  scanSkillsRoot(join(home, ".claude", "skills"), "claude", map);
  scanSkillsRoot(join(home, ".config", "opencode", "skills"), "opencode", map);

  for (const customDir of opts?.extraDirs ?? []) {
    if (customDir.trim()) {
      scanSkillsRoot(resolve(customDir.trim()), "custom", map);
    }
  }

  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function discoverProjectRules(cwd: string): ProjectRuleExcerpt[] {
  const candidates: Array<{ file: string; label: string }> = [
    { file: join(cwd, "AGENTS.md"), label: "AGENTS.md" },
    { file: join(cwd, "CLAUDE.md"), label: "CLAUDE.md" },
    { file: join(cwd, ".gemini", "GEMINI.md"), label: ".gemini/GEMINI.md" },
    { file: join(cwd, ".cursorrules"), label: ".cursorrules" },
  ];

  const rules: ProjectRuleExcerpt[] = [];
  let budget = 3500;

  for (const candidate of candidates) {
    if (budget <= 0 || !existsSync(candidate.file)) continue;
    const raw = safeReadText(candidate.file)?.trim();
    if (!raw) continue;
    const limit = Math.min(1500, budget);
    const excerpt = raw.length > limit ? `${raw.slice(0, limit)}\n[truncated]` : raw;
    rules.push({
      path: candidate.file,
      label: candidate.label,
      excerpt,
    });
    budget -= excerpt.length;
  }

  return rules;
}

function hasHostOnlyPlaceholder(value: unknown): boolean {
  if (typeof value === "string") {
    return /\$\{(?:AGY|ANTIGRAVITY|IDE|KEYCHAIN)_/i.test(value);
  }
  if (Array.isArray(value)) {
    return value.some(hasHostOnlyPlaceholder);
  }
  if (value && typeof value === "object") {
    return Object.values(value).some(hasHostOnlyPlaceholder);
  }
  return false;
}

function toStringRecord(val: unknown): Record<string, string> | undefined {
  if (!val || typeof val !== "object" || Array.isArray(val)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(val)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeJsonMcpEntry(
  name: string,
  rawEntry: unknown,
  source: SkillSource,
  sourcePath: string,
  excludeSet: Set<string>,
): DiscoveredMcpServer | null {
  if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) return null;
  const rec = rawEntry as Record<string, unknown>;
  const excluded = excludeSet.has(name) || rec.enabled === false || rec.disabled === true;

  // OpenCode style { type: "local", command: ["cmd", ...args], environment: {...} }
  if (Array.isArray(rec.command) && rec.command.length > 0) {
    const parts = rec.command.filter((x): x is string => typeof x === "string");
    if (parts.length === 0) return null;
    const [cmd, ...args] = parts;
    const env = toStringRecord(rec.environment ?? rec.env);
    const hostOnly = hasHostOnlyPlaceholder({ cmd, args, env });
    return {
      name,
      source,
      sourcePath,
      transport: "stdio",
      portable: !hostOnly,
      excluded,
      command: cmd,
      args,
      ...(env ? { env } : {}),
      ...(hostOnly ? { note: "Contains host-only variable placeholders" } : {}),
    };
  }

  // Standard mcpServers style { command: "npx", args: [...], env: {...} }
  if (typeof rec.command === "string" && rec.command.trim()) {
    const args = Array.isArray(rec.args)
      ? rec.args.filter((x): x is string => typeof x === "string")
      : [];
    const env = toStringRecord(rec.env ?? rec.environment);
    const hostOnly = hasHostOnlyPlaceholder({ command: rec.command, args, env });
    return {
      name,
      source,
      sourcePath,
      transport: "stdio",
      portable: !hostOnly,
      excluded,
      command: rec.command.trim(),
      args,
      ...(env ? { env } : {}),
      ...(hostOnly ? { note: "Contains host-only variable placeholders" } : {}),
    };
  }

  // Remote MCP: { url / serverUrl, headers }
  const url =
    typeof rec.url === "string"
      ? rec.url.trim()
      : typeof rec.serverUrl === "string"
        ? rec.serverUrl.trim()
        : undefined;
  if (url) {
    const headers = toStringRecord(rec.headers);
    const hostOnly =
      hasHostOnlyPlaceholder({ url, headers }) ||
      Boolean(rec.oauth || rec.authProvider);
    return {
      name,
      source,
      sourcePath,
      transport: "remote",
      portable: !hostOnly,
      excluded,
      url,
      ...(headers ? { headers } : {}),
      ...(hostOnly ? { note: "Requires host IDE OAuth or token variables" } : {}),
    };
  }

  return {
    name,
    source,
    sourcePath,
    transport: "remote",
    portable: false,
    excluded,
    note: "Unsupported or incomplete MCP server configuration",
  };
}

function parseJsonMcpFile(
  filePath: string,
  source: SkillSource,
  excludeSet: Set<string>,
  into: Map<string, DiscoveredMcpServer>,
  isOpenCodeConfig: boolean = false,
): void {
  if (!existsSync(filePath)) return;
  const rawText = safeReadText(filePath);
  if (!rawText) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(rawText));
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

  const rec = parsed as Record<string, unknown>;
  const mapObj = isOpenCodeConfig
    ? rec.mcp
    : rec.mcpServers ?? rec.mcp;
  if (!mapObj || typeof mapObj !== "object" || Array.isArray(mapObj)) return;

  for (const [name, entry] of Object.entries(mapObj as Record<string, unknown>)) {
    const normalized = normalizeJsonMcpEntry(name, entry, source, filePath, excludeSet);
    if (!normalized) continue;
    const existing = into.get(name);
    if (!existing || SOURCE_PRIORITY[source] > SOURCE_PRIORITY[existing.source]) {
      into.set(name, normalized);
    }
  }
}

function parseTomlValue(raw: string): unknown {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
    for (const part of inner.split(",")) {
      const cleaned = part.trim().replace(/^["']|["']$/g, "");
      if (cleaned) items.push(cleaned);
    }
    return items;
  }
  return trimmed;
}

function parseCodexTomlMcp(
  filePath: string,
  excludeSet: Set<string>,
  into: Map<string, DiscoveredMcpServer>,
): void {
  if (!existsSync(filePath)) return;
  const raw = safeReadText(filePath);
  if (!raw) return;

  const servers = new Map<string, Record<string, unknown>>();
  let currentServer: string | null = null;
  let currentSubtable: "env" | "headers" | null = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;

    const section = line.match(/^\[([^\]]+)\]$/);
    if (section?.[1]) {
      const secName = section[1].trim();
      const envMatch = secName.match(/^mcp_servers\.([^.]+)\.(env|http_headers|headers)$/);
      const srvMatch = secName.match(/^mcp_servers\.([^.]+)$/);
      if (envMatch?.[1]) {
        currentServer = envMatch[1].replace(/^["']|["']$/g, "");
        currentSubtable = envMatch[2] === "env" ? "env" : "headers";
        if (!servers.has(currentServer)) servers.set(currentServer, {});
      } else if (srvMatch?.[1]) {
        currentServer = srvMatch[1].replace(/^["']|["']$/g, "");
        currentSubtable = null;
        if (!servers.has(currentServer)) servers.set(currentServer, {});
      } else {
        currentServer = null;
        currentSubtable = null;
      }
      continue;
    }

    if (!currentServer) continue;
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
    if (!kv?.[1] || kv[2] === undefined) continue;

    const entry = servers.get(currentServer)!;
    const val = parseTomlValue(kv[2]);
    if (currentSubtable) {
      const sub = (entry[currentSubtable] as Record<string, unknown> | undefined) ?? {};
      sub[kv[1]] = val;
      entry[currentSubtable] = sub;
    } else {
      entry[kv[1]] = val;
    }
  }

  for (const [name, entry] of servers.entries()) {
    const normalized = normalizeJsonMcpEntry(name, entry, "codex", filePath, excludeSet);
    if (!normalized) continue;
    const existing = into.get(name);
    if (!existing || SOURCE_PRIORITY.codex > SOURCE_PRIORITY[existing.source]) {
      into.set(name, normalized);
    }
  }
}

export function discoverMcpServers(opts?: {
  cwd?: string;
  homeDir?: string;
  exclude?: string[];
}): DiscoveredMcpServer[] {
  const home = opts?.homeDir ?? homedir();
  const excludeSet = new Set(["agent-mesh", ...(opts?.exclude ?? [])]);
  const map = new Map<string, DiscoveredMcpServer>();

  if (opts?.cwd) {
    parseJsonMcpFile(join(opts.cwd, ".mcp.json"), "workspace", excludeSet, map);
  }

  parseJsonMcpFile(join(home, ".gemini", "config", "mcp_config.json"), "antigravity", excludeSet, map);

  const pluginsDir = join(home, ".gemini", "config", "plugins");
  if (existsSync(pluginsDir)) {
    try {
      for (const pluginName of readdirSync(pluginsDir)) {
        parseJsonMcpFile(
          join(pluginsDir, pluginName, "mcp_config.json"),
          "antigravity",
          excludeSet,
          map,
        );
      }
    } catch {
      // Ignore unreadable plugin dir.
    }
  }

  parseCodexTomlMcp(join(home, ".codex", "config.toml"), excludeSet, map);
  parseJsonMcpFile(join(home, ".claude.json"), "claude", excludeSet, map);
  parseJsonMcpFile(
    join(home, ".config", "opencode", "opencode.jsonc"),
    "opencode",
    excludeSet,
    map,
    true,
  );

  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function redactMcpServer(server: DiscoveredMcpServer): RedactedMcpServer {
  const endpointLabel =
    server.transport === "stdio"
      ? [server.command, ...(server.args ?? [])].filter(Boolean).join(" ")
      : server.url ?? "";

  return {
    name: server.name,
    source: server.source,
    sourcePath: server.sourcePath,
    transport: server.transport,
    portable: server.portable,
    excluded: server.excluded,
    hasEnv: Boolean(server.env && Object.keys(server.env).length > 0),
    hasHeaders: Boolean(server.headers && Object.keys(server.headers).length > 0),
    endpointLabel,
    ...(server.note ? { note: server.note } : {}),
  };
}

export function captureContextSnapshot(opts?: {
  cwd?: string;
  homeDir?: string;
  inheritance?: InheritanceConfig;
}): ContextSnapshot {
  const skills = discoverSkills({
    cwd: opts?.cwd,
    homeDir: opts?.homeDir,
    extraDirs: opts?.inheritance?.extraSkillDirs,
  });
  const mcpServers = discoverMcpServers({
    cwd: opts?.cwd,
    homeDir: opts?.homeDir,
    exclude: opts?.inheritance?.excludeMcpServers,
  }).map(redactMcpServer);
  const projectRules = opts?.cwd ? discoverProjectRules(opts.cwd) : [];
  return { skills, mcpServers, projectRules };
}

export function buildInheritedContext(opts: {
  prompt: string;
  cwd: string;
  runner: RunnerKind;
  category?: TaskCategory;
  requestedSkills?: string[];
  inheritance: InheritanceConfig;
  homeDir?: string;
  role?: string;
  rolePreamble?: string;
}): {
  augmentedPrompt: string;
  portableMcp: DiscoveredMcpServer[];
  inlinedSkills: string[];
} {
  const promptWithRole = applyRolePreamble(
    opts.prompt,
    opts.role ?? "default",
    opts.rolePreamble,
  );
  if (!opts.inheritance.enabled) {
    return { augmentedPrompt: promptWithRole, portableMcp: [], inlinedSkills: [] };
  }

  const skills = discoverSkills({
    cwd: opts.cwd,
    homeDir: opts.homeDir,
    extraDirs: opts.inheritance.extraSkillDirs,
  });
  const mcpServers = discoverMcpServers({
    cwd: opts.cwd,
    homeDir: opts.homeDir,
    exclude: opts.inheritance.excludeMcpServers,
  });
  const rules = opts.inheritance.includeProjectRules ? discoverProjectRules(opts.cwd) : [];

  const skillByName = new Map(skills.map((s) => [s.name.toLowerCase(), s]));
  const toInline: DiscoveredSkill[] = [];
  const inlinedNames = new Set<string>();

  for (const requested of opts.requestedSkills ?? []) {
    const found = skillByName.get(requested.trim().toLowerCase());
    if (found && !inlinedNames.has(found.name) && toInline.length < 3) {
      toInline.push(found);
      inlinedNames.add(found.name);
    }
  }

  if (opts.inheritance.inlineMatchedSkills && opts.category === "ui") {
    for (const uiSkillName of UI_SKILL_HINTS) {
      const found = skillByName.get(uiSkillName.toLowerCase());
      if (found && !inlinedNames.has(found.name) && toInline.length < 3) {
        toInline.push(found);
        inlinedNames.add(found.name);
      }
    }
  }

  const portableMcp = opts.inheritance.bridgeMcpToRunners
    ? mcpServers.filter((s) => s.portable && !s.excluded)
    : [];

  const sections: string[] = [];

  if (rules.length > 0) {
    sections.push(
      "Project instruction files detected:\n" +
        rules.map((r) => `--- ${r.label} (${r.path}) ---\n${r.excerpt}`).join("\n\n"),
    );
  }

  if (toInline.length > 0) {
    sections.push(
      "Active inherited skills (follow these instructions carefully):\n" +
        toInline
          .map((skill) => {
            const raw = skill.content ?? "";
            const clipped = raw.length > 6000 ? `${raw.slice(0, 6000)}\n[truncated]` : raw;
            return `<skill name="${skill.name}" source="${skill.source}">\n${clipped}\n</skill>`;
          })
          .join("\n\n"),
    );
  }

  if (opts.inheritance.includeSkillsIndex) {
    const remaining = skills.filter((s) => !inlinedNames.has(s.name)).slice(0, 25);
    if (remaining.length > 0) {
      sections.push(
        "Other available host skills (read SKILL.md on demand if directly relevant):\n" +
          remaining
            .map((s) => `- ${s.name} [${s.source}]: ${s.description || "skill"} (${s.path})`)
            .join("\n"),
      );
    }
  }

  const nonExcludedMcp = mcpServers.filter((s) => !s.excluded);
  if (nonExcludedMcp.length > 0) {
    const lines = nonExcludedMcp.map((s) => {
      if (!s.portable) {
        return `- ${s.name}: NOT bridged (${s.note ?? "host-only"})`;
      }
      if (!opts.inheritance.bridgeMcpToRunners && s.source !== opts.runner) {
        return `- ${s.name}: available in ${s.source} only (MCP bridging disabled)`;
      }
      return `- ${s.name}: available (${s.transport}, from ${s.source})`;
    });
    sections.push("Host MCP server availability:\n" + lines.join("\n"));
  }

  if (sections.length === 0) {
    return {
      augmentedPrompt: promptWithRole,
      portableMcp,
      inlinedSkills: Array.from(inlinedNames),
    };
  }

  const contextBlock = `<inherited_host_context>\n${sections.join("\n\n")}\n</inherited_host_context>`;
  const augmentedPrompt = promptWithRole ? `${contextBlock}\n\n${promptWithRole}` : contextBlock;
  return {
    augmentedPrompt,
    portableMcp,
    inlinedSkills: Array.from(inlinedNames),
  };
}

export function applyRolePreamble(prompt: string, role: string, preamble?: string): string {
  const trimmedPreamble = preamble?.trim();
  if (!trimmedPreamble) return prompt;

  const safeRole = role.trim().replace(/"/g, "") || "default";
  const expectedBlock = `<role_instructions role="${safeRole}">\n${trimmedPreamble}\n</role_instructions>`;

  if (prompt.trimStart().startsWith(expectedBlock)) {
    return prompt;
  }

  return prompt ? `${expectedBlock}\n\n${prompt}` : expectedBlock;
}

function readSyncedMarker(targetDir: string): Set<string> {
  const markerPath = join(targetDir, SYNCED_SKILLS_MARKER);
  const raw = safeReadText(markerPath);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw) as { managed?: unknown };
    if (Array.isArray(parsed.managed)) {
      return new Set(parsed.managed.filter((x): x is string => typeof x === "string"));
    }
  } catch {
    // Ignore corrupt marker.
  }
  return new Set();
}

function writeSyncedMarker(targetDir: string, names: Set<string>): void {
  const markerPath = join(targetDir, SYNCED_SKILLS_MARKER);
  writeFileSync(
    markerPath,
    `${JSON.stringify({ managedBy: "agent-mesh", managed: Array.from(names).sort() }, null, 2)}\n`,
    "utf8",
  );
}

export function syncSkillsAcrossClients(opts?: {
  homeDir?: string;
  extraDirs?: string[];
}): {
  synced: Array<{ skill: string; target: string; action: "created" | "updated" }>;
  skipped: string[];
} {
  const home = opts?.homeDir ?? homedir();
  const canonical = new Map<string, DiscoveredSkill>();

  scanSkillsRoot(join(home, ".agents", "skills"), "agents", canonical);
  const pluginsDir = join(home, ".gemini", "config", "plugins");
  if (existsSync(pluginsDir)) {
    try {
      for (const pluginName of readdirSync(pluginsDir)) {
        if (pluginName === "agent-mesh") continue;
        scanSkillsRoot(join(pluginsDir, pluginName, "skills"), "antigravity", canonical);
      }
    } catch {
      // Ignore.
    }
  }
  for (const dir of opts?.extraDirs ?? []) {
    if (dir.trim()) scanSkillsRoot(resolve(dir.trim()), "custom", canonical);
  }
  scanSkillsRoot(join(home, ".codex", "skills"), "codex", canonical);

  const targets: Array<{ label: SkillSource; dir: string }> = [
    { label: "opencode", dir: join(home, ".config", "opencode", "skills") },
    { label: "codex", dir: join(home, ".codex", "skills") },
  ];

  const synced: Array<{ skill: string; target: string; action: "created" | "updated" }> = [];
  const skipped: string[] = [];

  for (const target of targets) {
    mkdirSync(target.dir, { recursive: true });
    const managed = readSyncedMarker(target.dir);

    for (const skill of canonical.values()) {
      const skillDir = resolve(skill.path, "..");
      const dst = join(target.dir, basename(skillDir));
      if (resolve(dst) === resolve(skillDir)) continue;

      let stat: ReturnType<typeof lstatSync> | null = null;
      try {
        stat = lstatSync(dst);
      } catch {
        stat = null;
      }

      if (stat) {
        if (stat.isSymbolicLink()) {
          const existingTarget = resolve(target.dir, readlinkSync(dst));
          if (existingTarget === resolve(skillDir)) {
            managed.add(basename(dst));
            continue;
          }
          if (!managed.has(basename(dst))) {
            skipped.push(`${target.label}/${basename(dst)} (unmanaged symlink)`);
            continue;
          }
          rmSync(dst, { recursive: true, force: true });
          symlinkSync(skillDir, dst, "dir");
          managed.add(basename(dst));
          synced.push({ skill: skill.name, target: dst, action: "updated" });
        } else {
          skipped.push(`${target.label}/${basename(dst)} (existing local directory)`);
        }
        continue;
      }

      symlinkSync(skillDir, dst, "dir");
      managed.add(basename(dst));
      synced.push({ skill: skill.name, target: dst, action: "created" });
    }

    writeSyncedMarker(target.dir, managed);
  }

  return { synced, skipped };
}
