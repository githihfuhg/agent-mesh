import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { openCodeChildren, openCodeSessionTable } from "./native-opencode.ts";
import type { LiveRunRecord } from "./types.ts";

export interface NativeChild {
  id: string;
  parent: string;
  role: string;
  model?: string;
  task: string;
  started: number;
  updated: number;
  status: "running" | "ok" | "failed" | "unknown";
  tokens?: number;
  output?: string;
  log?: string;
  error?: string;
}

// Desktop can host plugins in Node, while MCP and the TUI use Bun.
function read<T>(path: string, fn: (db: Database) => T): T | undefined {
  try {
    if (!existsSync(path)) return;
    let db: Database;
    if (typeof Bun !== "undefined") {
      db = new (require("bun:sqlite").Database)(path, { readonly: true });
    } else {
      const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
      const node = new sqlite.DatabaseSync(path, { readOnly: true });
      db = Object.assign(node, { query: node.prepare.bind(node) }) as unknown as Database;
    }
    try { return fn(db); } finally { db.close(); }
  } catch {
    // A missing, locked or incompatible host database must not break Mesh.
    return;
  }
}

function codexChildren(db: Database, dir: string, parent?: string): NativeChild[] {
  const edges = db.query(`SELECT t.id, e.parent_thread_id parent,
    coalesce(nullif(t.agent_role,''), t.agent_nickname, 'agent') role,
    coalesce(nullif(t.agent_path,''), t.title) task, t.model, t.tokens_used tokens,
    t.created_at*1000 started, t.updated_at*1000 updated, 'unknown' status
    FROM thread_spawn_edges e JOIN threads t ON t.id=e.child_thread_id
    WHERE t.archived=0 AND t.agent_nickname IS NOT NULL
    ${parent ? "AND e.parent_thread_id=?" : ""}
    ORDER BY t.updated_at DESC LIMIT 100`).all(...(parent ? [parent] : [])) as NativeChild[];
  if (!edges.length) return edges;
  // An open spawn edge can outlive a completed turn.
  read(join(dir, "thread_history_1.sqlite"), history => {
    const latest = history.query(`SELECT status, completed_at,
      (SELECT substr(json_extract(item_json,'$.content[0].text'),1,500) FROM thread_items
        WHERE thread_id=t.thread_id AND turn_id=t.turn_id AND item_id=t.first_user_item_id) task,
      (SELECT substr(json_extract(item_json,'$.text'),1,3500) FROM thread_items
        WHERE thread_id=t.thread_id AND turn_id=t.turn_id AND item_type='agentMessage'
          AND json_extract(item_json,'$.phase')='commentary' ORDER BY rollout_ordinal DESC LIMIT 1) log,
      (SELECT substr(json_extract(item_json,'$.text'),1,3500) FROM thread_items
        WHERE thread_id=t.thread_id AND turn_id=t.turn_id AND item_id=t.final_agent_item_id) output
      FROM thread_turns t WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1`);
    for (const child of edges) {
      const row = latest.get(child.id) as {
        status: string; completed_at: number | null; output: string | null;
        task: string | null; log: string | null;
      } | null;
      if (!row) continue;
      if (row.status === "completed") child.status = "ok";
      if (row.status === "interrupted" || row.status === "failed") {
        child.status = "failed";
        child.error = row.status;
      }
      if (row.status === "inProgress") child.status = "running";
      if (row.completed_at) child.updated = row.completed_at * 1000;
      if (row.task) child.task = row.task;
      if (row.log) child.log = row.log;
      if (row.output) child.output = row.output;
    }
  });
  return edges;
}

export function nativeRows(host: "opencode" | "codex" | "antigravity", children: NativeChild[], scope?: string,
  parents = new Map(children.map(c => [c.id, c.parent]))): LiveRunRecord[] {
  const rows: LiveRunRecord[] = [];
  for (const child of children) {
    let chatId = child.parent;
    let depth = 1;
    while (chatId !== scope && parents.has(chatId) && depth <= 32) {
      chatId = parents.get(chatId)!;
      depth++;
    }
    if (!chatId || depth > 32 || (scope !== undefined && chatId !== scope)) continue;
    const finished = child.status === "ok" || child.status === "failed";
    rows.push({
      id: "native:" + host + ":" + child.id, chatId, op: "native", nativeDepth: depth,
      runner: host, role: child.role, model: child.model || undefined, status: child.status,
      task: child.task.slice(0, 500), cwd: "", attempt: 1, fallbackUsed: false,
      startedAt: new Date(child.started).toISOString(), updatedAt: new Date(child.updated).toISOString(),
      ...(finished ? {finishedAt: new Date(child.updated).toISOString(),
        durationMs: Math.max(0, child.updated - child.started)} : {}),
      usage: child.tokens == null ? undefined : { totalTokens: child.tokens },
      logTail: child.log ?? "", resultPreview: child.output, error: child.error,
    });
  }
  return rows;
}

export function localNativeRuns(scope?: string, home = homedir()): LiveRunRecord[] {
  if (scope !== undefined && !scope.trim()) return [];
  const dir = (home === homedir() && process.env.CODEX_HOME) || join(home, ".codex");
  const data = (home === homedir() && process.env.XDG_DATA_HOME) || join(home, ".local/share");
  function collect(host: "opencode" | "codex", path: string) {
    return read(path, db => {
      const load = (id?: string) => host === "codex" ? codexChildren(db, dir, id) : openCodeChildren(db, id);
      const children = load(scope);
      if (!children.length) return [];
      if (scope) {
        const seen = new Set([scope]);
        for (const child of children) {
          if (seen.has(child.id) || children.length >= 100) continue;
          seen.add(child.id);
          children.push(...load(child.id).slice(0, 100 - children.length));
        }
        return nativeRows(host, children, scope);
      }
      const sql = host === "codex"
        ? "SELECT child_thread_id id,parent_thread_id parent FROM thread_spawn_edges"
        : `SELECT id,parent_id parent FROM ${openCodeSessionTable(db)} WHERE parent_id IS NOT NULL`;
      const parents = new Map((db.query(sql).all() as {id:string,parent:string}[]).map(r => [r.id,r.parent]));
      return nativeRows(host, children, undefined, parents);
    }) ?? [];
  }
  return [
    ...collect("codex", join(dir, "state_5.sqlite")),
    ...collect("opencode", join(data, "opencode/opencode.db")),
  ];
}

export function mergeMonitorRows(...groups: LiveRunRecord[][]): LiveRunRecord[] {
  return groups.flat().sort((a,b) => b.startedAt.localeCompare(a.startedAt));
}
