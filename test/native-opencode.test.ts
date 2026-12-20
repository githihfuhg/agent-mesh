import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { openCodeChildren } from "../src/native-opencode.ts";

type SessionInput = {
  id: string;
  parent?: string;
  title?: string;
  agent?: string;
  model?: unknown;
  input?: number;
  output?: number;
  created?: number;
  updated?: number;
};

const sessions: Database[] = [];

function memoryDb(v2 = true): Database {
  const db = new Database(":memory:");
  sessions.push(db);
  const sessionColumns = `id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, agent TEXT,
    model TEXT, tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL`;
  if (v2) {
    db.run(`create table session_v2 (${sessionColumns})`);
    db.run(
      `create table session_message (session_id TEXT NOT NULL, type TEXT NOT NULL,
       seq INTEGER NOT NULL, data TEXT NOT NULL)`,
    );
  } else {
    db.run(`create table session (${sessionColumns})`);
    db.run(
      `create table message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
       data TEXT NOT NULL, time_created INTEGER NOT NULL)`,
    );
    db.run(
      `create table part (message_id TEXT NOT NULL, data TEXT NOT NULL,
       time_created INTEGER NOT NULL)`,
    );
  }
  return db;
}

function addSession(db: Database, session: SessionInput, v2 = true): void {
  db.query(
    `insert into ${v2 ? "session_v2" : "session"}
     (id, parent_id, title, agent, model, tokens_input, tokens_output,
      time_created, time_updated)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    session.id,
    session.parent ?? null,
    session.title ?? "",
    session.agent ?? null,
    session.model === undefined ? null : JSON.stringify(session.model),
    session.input ?? 0,
    session.output ?? 0,
    session.created ?? 0,
    session.updated ?? 0,
  );
}

function addMessage(db: Database, session: string, type: string, seq: number, data: unknown): void {
  db.query(
    `insert into session_message (session_id, type, seq, data) values (?, ?, ?, ?)`,
  ).run(session, type, seq, JSON.stringify(data));
}

function finish(
  db: Database,
  session: string,
  seq: number,
  options: {
    finish?: string;
    completed?: boolean;
    error?: unknown;
    text?: string;
    tool?: "running" | "completed";
  } = {},
): void {
  const content: unknown[] = [];
  if (options.text !== undefined) content.push({ type: "text", text: options.text });
  if (options.tool) {
    content.push({ type: "tool", state: { status: options.tool } });
  }
  addMessage(db, session, "assistant", seq, {
    finish: options.finish,
    error: options.error,
    time: options.completed ? { created: 1, completed: 2 } : { created: 1 },
    content,
  });
}

afterEach(() => {
  while (sessions.length) sessions.pop()!.close();
});

describe("openCodeChildren", () => {
  it("maps direct children from the v2 schema", () => {
    const db = memoryDb();
    addSession(db, { id: "root", title: "Root", created: 1, updated: 1 });
    addSession(db, {
      id: "a",
      parent: "root",
      title: "Inspect auth",
      agent: "explore",
      model: { id: "deepseek-v4.1-flash", providerID: "opencode-go", variant: "high" },
      input: 10,
      output: 20,
      created: 1000,
      updated: 2000,
    });
    addMessage(db, "a", "user", 1, { text: "do work" });
    finish(db, "a", 2, { finish: "stop", completed: true, text: "All good." });

    addSession(db, { id: "b", parent: "root", title: "", created: 3000, updated: 4000 });
    addMessage(db, "b", "user", 1, { text: "fallback task" });

    addSession(db, { id: "c", parent: "a", title: "Nested", created: 5000, updated: 5000 });
    addSession(db, { id: "d", parent: "other", title: "Other", created: 6000, updated: 6000 });

    const children = openCodeChildren(db, "root");
    expect(children.map((child) => child.id)).toEqual(["b", "a"]);
    expect(children[1]).toMatchObject({
      id: "a",
      parent: "root",
      role: "explore",
      model: "opencode-go/deepseek-v4.1-flash",
      task: "Inspect auth",
      started: 1000,
      updated: 2000,
      status: "ok",
      tokens: 30,
      output: "All good.",
    });
    expect(children[1]!.error).toBeUndefined();
    expect(children[0]).toMatchObject({
      role: "unknown",
      task: "fallback task",
      status: "running",
    });
    expect(openCodeChildren(db, "a").map((child) => child.id)).toEqual(["c"]);
    expect(openCodeChildren(db, "missing")).toEqual([]);
    const empty = new Database(":memory:");
    expect(openCodeChildren(empty, "root")).toEqual([]);
    empty.close();
  });

  it("uses the latest message or idle outcome for status", () => {
    const db = memoryDb();
    const add = (id: string) => addSession(db, { id, parent: "root", title: id });

    add("ok");
    finish(db, "ok", 1, { finish: "stop", completed: true });

    add("failed-error");
    finish(db, "failed-error", 1, {
      completed: true,
      error: { type: "provider.error", message: "usage limit" },
    });

    add("failed-idle");
    finish(db, "failed-idle", 1, { finish: "stop", completed: true });
    addMessage(db, "failed-idle", "idle", 2, { outcome: "failed", error: { message: "boom" } });

    add("ok-idle");
    finish(db, "ok-idle", 1, { finish: "tool-calls", completed: true });
    addMessage(db, "ok-idle", "idle", 2, { outcome: "succeeded" });

    add("running");
    finish(db, "running", 1, { finish: "stop", completed: true, text: "previous" });
    addMessage(db, "running", "user", 2, { text: "next turn" });

    add("running-tool");
    finish(db, "running-tool", 1, { finish: "tool-calls", tool: "running" });

    add("unknown");
    finish(db, "unknown", 1, { completed: true });

    const rows = new Map(openCodeChildren(db, "root").map((child) => [child.id, child]));
    expect(rows.get("ok")!.status).toBe("ok");
    expect(rows.get("failed-error")).toMatchObject({ status: "failed", error: "usage limit" });
    expect(rows.get("failed-idle")).toMatchObject({ status: "failed", error: "boom" });
    expect(rows.get("ok-idle")!.status).toBe("ok");
    expect(rows.get("running")!.status).toBe("running");
    expect(rows.get("running")!.output).toBeUndefined();
    expect(rows.get("running-tool")!.status).toBe("running");
    expect(rows.get("unknown")!.status).toBe("unknown");
  });

  it("returns at most 100 recent children globally", () => {
    const db = memoryDb();
    addSession(db, { id: "root", title: "Root", updated: 99_999 });
    for (let i = 0; i < 105; i += 1) {
      addSession(db, { id: `c${i}`, parent: "root", title: `Task ${i}`, updated: i });
    }

    const rows = openCodeChildren(db, undefined);
    expect(rows).toHaveLength(100);
    expect(rows[0]!.id).toBe("c104");
    expect(rows.every((row) => row.parent === "root")).toBe(true);
    expect(rows.some((row) => row.id === "root")).toBe(false);
  });

  it("bounds output and error text", () => {
    const db = memoryDb();
    addSession(db, { id: "out", parent: "root", title: "Output" });
    finish(db, "out", 1, {
      finish: "stop",
      completed: true,
      text: "x".repeat(5000) + "TAIL",
    });
    addSession(db, { id: "err", parent: "root", title: "Error" });
    finish(db, "err", 1, {
      completed: true,
      error: { message: "e".repeat(5000) + "ERR" },
    });

    const rows = new Map(openCodeChildren(db, "root").map((child) => [child.id, child]));
    expect(rows.get("out")!.output).toHaveLength(3500);
    expect(rows.get("out")!.output!.endsWith("TAIL")).toBe(true);
    expect(rows.get("err")!.error).toHaveLength(1000);
    expect(rows.get("err")!.error!.startsWith("e")).toBe(true);
  });

  it("falls back to legacy session, message, and part tables", () => {
    const db = memoryDb(false);
    addSession(db, { id: "root", title: "Root" }, false);
    addSession(db, { id: "a", parent: "root", title: "Legacy", agent: "explore" }, false);
    db.query(`insert into message (id, session_id, data, time_created) values (?, ?, ?, ?)`).run(
      "m1",
      "a",
      JSON.stringify({ role: "assistant", finish: "stop", time: { completed: 2 } }),
      2000,
    );
    db.query(`insert into part (message_id, data, time_created) values (?, ?, ?)`).run(
      "m1",
      JSON.stringify({ type: "text", text: "legacy done" }),
      2000,
    );

    expect(openCodeChildren(db, "root")).toEqual([
      {
        id: "a",
        parent: "root",
        role: "explore",
        task: "Legacy",
        started: 0,
        updated: 0,
        status: "ok",
        output: "legacy done",
      },
    ]);
  });
});
