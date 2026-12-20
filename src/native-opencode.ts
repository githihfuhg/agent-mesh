import type { NativeChild } from "./native-monitor.ts";

type Database = import("bun:sqlite").Database;

const RECENT_LIMIT = 100;
const TASK_LIMIT = 500;
const OUTPUT_LIMIT = 3500;
const ERROR_LIMIT = 1000;

type SessionRow = {
  id: string;
  parent_id: string;
  title: string | null;
  agent: string | null;
  model: string | null;
  tokens_input: number | null;
  tokens_output: number | null;
  time_created: number;
  time_updated: number;
};

type Assistant = {
  kind: "assistant";
  order: number;
  data: any;
  finish?: string;
  completed: boolean;
  text: string;
  runningTool: boolean;
};

type Idle = { kind: "idle"; order: number; outcome?: string; data: any };
type User = { kind: "user"; order: number; text: string };
type Event = Assistant | Idle | User;
type Messages = { assistant?: Assistant; idle?: Idle; user?: User };

function tableExists(db: Database, name: string): boolean {
  return db.query("select 1 from sqlite_master where type='table' and name=?").get(name) != null;
}

function marks(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

function txt(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parse(raw: unknown): any {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function clip(s: string, limit: number): string {
  return s.length > limit ? s.slice(-limit) : s;
}

function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n");
}

function partsText(parts: any[]): string {
  return parts
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function errorText(error: unknown): string | undefined {
  if (!error) return undefined;
  if (typeof error === "string") return error.trim() || undefined;
  if (typeof error !== "object") return undefined;
  const e = error as any;
  return (
    txt(e.message).trim() ||
    txt(e.data?.message).trim() ||
    txt(e.name).trim() ||
    txt(e.type).trim() ||
    undefined
  );
}

function modelName(raw: unknown): string | undefined {
  const value = parse(raw);
  if (typeof value === "string") return value.trim() || undefined;
  if (!value || typeof value !== "object") return undefined;
  const id = txt(value.id).trim();
  const provider = txt(value.providerID).trim();
  if (id && provider) return `${provider}/${id}`;
  return id || provider || undefined;
}

function messageModel(data: any): unknown {
  if (!data) return undefined;
  if (data.model) return data.model;
  if (data.modelID) return { id: data.modelID, providerID: data.providerID };
  return undefined;
}

function latestEvent(messages: Messages): Event | undefined {
  let latest: Event | undefined;
  for (const event of [messages.user, messages.assistant, messages.idle]) {
    if (event && (!latest || event.order > latest.order)) latest = event;
  }
  return latest;
}

function assistantStatus(assistant: Assistant): NativeChild["status"] {
  if (assistant.data?.error) return "failed";
  if (assistant.runningTool) return "running";
  switch (assistant.finish) {
    case "stop":
      return "ok";
    case "tool-calls":
      return "running";
    case "error":
      return "failed";
    case "unknown":
      return "unknown";
    default:
      return assistant.completed ? "unknown" : "running";
  }
}

function idleStatus(idle: Idle): NativeChild["status"] {
  switch (idle.outcome) {
    case "succeeded":
      return "ok";
    case "failed":
      return "failed";
    default:
      return "unknown";
  }
}

function statusOf(messages: Messages): NativeChild["status"] {
  const latest = latestEvent(messages);
  if (!latest) return "unknown";
  if (latest.kind === "user") return "running";
  if (latest.kind === "idle") return idleStatus(latest);
  return assistantStatus(latest);
}

function assistantV2(order: number, data: any): Assistant {
  const content = Array.isArray(data.content) ? data.content : [];
  return {
    kind: "assistant",
    order,
    data,
    finish: txt(data.finish) || undefined,
    completed: data?.time?.completed != null,
    text: contentText(content),
    runningTool: content.some(
      (part: any) => part?.type === "tool" && part?.state?.status === "running",
    ),
  };
}

function assistantV1(order: number, data: any, parts: any[]): Assistant {
  const step = [...parts].reverse().find((part) => part?.type === "step-finish");
  return {
    kind: "assistant",
    order,
    data,
    finish: txt(data.finish) || txt(step?.reason) || undefined,
    completed: data?.time?.completed != null || step != null,
    text: partsText(parts),
    runningTool: parts.some(
      (part) => part?.type === "tool" && part?.state?.status === "running",
    ),
  };
}

function loadSessions(
  db: Database,
  table: "session_v2" | "session",
  parent: string | undefined,
): SessionRow[] {
  const filter = parent === undefined ? "parent_id is not null" : "parent_id = ?";
  const limit = parent === undefined ? ` limit ${RECENT_LIMIT}` : "";
  return db
    .query(
      `select id, parent_id, title, agent, model, tokens_input, tokens_output,
              time_created, time_updated
       from ${table}
       where ${filter}
       order by time_updated desc${limit}`,
    )
    .all(...(parent === undefined ? [] : [parent])) as SessionRow[];
}

function messagesV2(db: Database, ids: string[]): Map<string, Messages> {
  const result = new Map<string, Messages>();
  const rows = db
    .query(
      `select session_id, type, data, seq from (
         select session_id, type, data, seq,
                row_number() over (partition by session_id, type order by seq desc) rn
         from session_message
         where session_id in (${marks(ids.length)})
       ) where rn = 1`,
    )
    .all(...ids) as { session_id: string; type: string; data: string; seq: number }[];

  for (const row of rows) {
    const data = parse(row.data);
    if (!data) continue;
    const entry = result.get(row.session_id) ?? {};
    if (row.type === "assistant") {
      entry.assistant = assistantV2(row.seq, data);
    } else if (row.type === "idle") {
      entry.idle = {
        kind: "idle",
        order: row.seq,
        outcome: txt(data.outcome) || undefined,
        data,
      };
    } else if (row.type === "user") {
      entry.user = {
        kind: "user",
        order: row.seq,
        text: txt(data.text) || contentText(data.content),
      };
    }
    result.set(row.session_id, entry);
  }
  return result;
}

function messagesV1(db: Database, ids: string[]): Map<string, Messages> {
  const result = new Map<string, Messages>();
  if (!tableExists(db, "message")) return result;
  const rows = db
    .query(
      `select session_id, role, message_id, data, ts from (
         select session_id, id message_id, data, time_created ts,
                json_extract(data, '$.role') role,
                row_number() over (
                  partition by session_id, json_extract(data, '$.role')
                  order by time_created desc, rowid desc
                ) rn
         from message
         where session_id in (${marks(ids.length)})
       ) where rn = 1`,
    )
    .all(...ids) as {
    session_id: string;
    role: string;
    message_id: string;
    data: string;
    ts: number;
  }[];

  const messages: { session_id: string; role: string; message_id: string; data: any; order: number }[] = [];
  for (const row of rows) {
    if (row.role !== "assistant" && row.role !== "user") continue;
    const data = parse(row.data);
    if (data) messages.push({ ...row, data, order: row.ts });
  }

  const partMap = new Map<string, any[]>();
  if (messages.length && tableExists(db, "part")) {
    const messageIds = messages.map((message) => message.message_id);
    const parts = db
      .query(
        `select message_id, data from part
         where message_id in (${marks(messageIds.length)})
         order by time_created asc, rowid asc`,
      )
      .all(...messageIds) as { message_id: string; data: string }[];
    for (const part of parts) {
      const data = parse(part.data);
      if (!data) continue;
      const list = partMap.get(part.message_id) ?? [];
      list.push(data);
      partMap.set(part.message_id, list);
    }
  }

  for (const message of messages) {
    const entry = result.get(message.session_id) ?? {};
    const parts = partMap.get(message.message_id) ?? [];
    if (message.role === "assistant") {
      entry.assistant = assistantV1(message.order, message.data, parts);
    } else {
      entry.user = { kind: "user", order: message.order, text: partsText(parts) };
    }
    result.set(message.session_id, entry);
  }
  return result;
}

function toChild(session: SessionRow, messages: Messages): NativeChild {
  const latest = latestEvent(messages);
  const status = statusOf(messages);
  const output = messages.assistant && messages.assistant.order > (messages.user?.order ?? -1)
    ? clip(messages.assistant.text.trim(), OUTPUT_LIMIT) : "";
  const failure =
    latest?.kind === "assistant" || latest?.kind === "idle" ? latest.data?.error : undefined;
  const error =
    status === "failed"
      ? clip(
          errorText(failure) ?? errorText(messages.assistant?.data?.error) ?? "",
          ERROR_LIMIT,
        )
      : "";

  const child: NativeChild = {
    id: session.id,
    parent: session.parent_id,
    role:
      txt(session.agent).trim() ||
      txt(messages.assistant?.data?.agent).trim() ||
      "unknown",
    task: clip(
      txt(session.title).trim() || messages.user?.text.trim() || "",
      TASK_LIMIT,
    ),
    started: num(session.time_created),
    updated: num(session.time_updated),
    status,
  };

  const model = modelName(session.model) ?? modelName(messageModel(messages.assistant?.data));
  if (model) child.model = model;
  const tokens = num(session.tokens_input) + num(session.tokens_output);
  if (tokens > 0) child.tokens = tokens;
  if (output) child.output = output;
  if (error) child.error = error;
  return child;
}

/**
 * Read native OpenCode subagent sessions without mutating the host database.
 * With a parent id, returns only that session's direct children. Without one,
 * returns the most recently updated child sessions across all parents (max 100).
 */
export function openCodeSessionTable(db: Database) {
  return tableExists(db, "session_v2") && tableExists(db, "session_message") ? "session_v2" : "session";
}

export function openCodeChildren(
  db: import("bun:sqlite").Database,
  parent: string | undefined,
): NativeChild[] {
  const v2 = openCodeSessionTable(db) === "session_v2";
  if (!v2 && !tableExists(db, "session")) return [];

  const sessions = loadSessions(db, v2 ? "session_v2" : "session", parent);
  if (!sessions.length) return [];

  const ids = sessions.map((session) => session.id);
  const messages = v2 ? messagesV2(db, ids) : messagesV1(db, ids);
  return sessions.map((session) => toChild(session, messages.get(session.id) ?? {}));
}
