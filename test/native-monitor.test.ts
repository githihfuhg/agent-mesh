import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localNativeRuns } from "../src/native-monitor.ts";
import { createAgentMeshServer } from "../src/mcp/server.ts";
import { createLiveRun, listLiveRuns } from "../src/runs.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "mesh-native-"));
  const dir = join(home, ".codex");
  mkdirSync(dir);
  const db = new Database(join(dir, "state_5.sqlite"));
  db.exec(`
    CREATE TABLE threads(id TEXT, agent_role TEXT, agent_nickname TEXT, agent_path TEXT,
      title TEXT, model TEXT, tokens_used INTEGER, created_at INTEGER, updated_at INTEGER, archived INTEGER);
    CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT);
    INSERT INTO thread_spawn_edges VALUES ('root','a'), ('a','b'), ('other','c');
    INSERT INTO threads SELECT child_thread_id, 'explorer', 'agent', '/task', '', 'model', 125,
      100, 103, 0 FROM thread_spawn_edges;`);
  db.close();
  const history = new Database(join(dir, "thread_history_1.sqlite"));
  history.exec(`
    CREATE TABLE thread_turns(thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER,
      status TEXT, completed_at INTEGER, final_agent_item_id TEXT, first_user_item_id TEXT);
    CREATE TABLE thread_items(thread_id TEXT, turn_id TEXT, item_id TEXT, item_json TEXT,
      item_type TEXT, rollout_ordinal INTEGER);
    INSERT INTO thread_turns VALUES ('a','1',1,'inProgress',NULL,NULL,NULL),
      ('a','2',2,'completed',103,'final','first'), ('b','1',1,'inProgress',NULL,NULL,NULL);
    INSERT INTO thread_items VALUES ('a','2','final','{"text":"done"}','agentMessage',3),
      ('a','2','first','{"content":[{"text":"check"}]}','userMessage',1),
      ('a','2','progress','{"phase":"commentary","text":"working"}','agentMessage',2);`);
  history.close();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("resolves OpenCode v2 ancestry without legacy tables", () => {
  const dir = join(home, ".local/share/opencode");
  mkdirSync(dir, {recursive:true});
  const db = new Database(join(dir, "opencode.db"));
  db.exec(`
    CREATE TABLE session_v2(id TEXT, parent_id TEXT, title TEXT, agent TEXT, model TEXT,
      tokens_input INTEGER, tokens_output INTEGER, time_created INTEGER, time_updated INTEGER);
    INSERT INTO session_v2 VALUES ('oc','root','Inspect','explorer',NULL,0,0,1,2),
      ('nested','oc','Review','reviewer',NULL,0,0,2,3);
    CREATE TABLE session_message(session_id TEXT, type TEXT, data TEXT, seq INTEGER);`);
  db.close();
  expect(localNativeRuns(undefined, home).find(r=>r.id==="native:opencode:nested"))
    .toMatchObject({chatId:"root",nativeDepth:2});
});

it("reads latest Codex turns and keeps descendants in their own chat", () => {
  expect(localNativeRuns("", home)).toEqual([]);
  const rows = localNativeRuns("root", home);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ op:"native", status:"ok", resultPreview:"done", usage:{totalTokens:125} });
  expect(rows[0]).toMatchObject({ task:"check", logTail:"working" });
  expect(rows[1]).toMatchObject({ nativeDepth:2, status:"running", chatId:"root" });
  expect(localNativeRuns(undefined, home).find(r=>r.id.endsWith(":b"))?.chatId).toBe("root");
  expect(localNativeRuns("other", home)[0]?.status).toBe("unknown");
  writeFileSync(join(home, ".codex/state_5.sqlite"), "broken");
  expect(localNativeRuns("root", home)).toEqual([]);
});

it("combines Mesh and native rows only for the bound chat without persisting native rows", async () => {
  const store = { chatsDir:join(home,"chats"), runsPath:join(home,"runs.json"), logsDir:home };
  createLiveRun({ id:"mesh", chatId:"root", task:"check", runner:"codex", role:"checker",
    cwd:home, op:"delegate" }, store);
  const server = createAgentMeshServer({ runsStore:store, chatTitlesSync:{
    homeDir:home, env:{ ANTIGRAVITY_LS_ADDRESS:"localhost", ANTIGRAVITY_CSRF_TOKEN:"test" },
    fetchFn:async () => Response.json({conversations:[
      {id:"ag", parentConversationId:"root", createTime:"2026-01-01T00:00:00Z", status:"running"},
      {id:"ignore", parentConversationId:"other", createTime:"2026-01-01T00:00:00Z"},
    ]}),
  }}) as any;
  const snapshot = async (args:object) =>
    (await server._registeredTools.mesh_app_snapshot.handler(args, {})).structuredContent;
  expect((await snapshot({})).runs).toEqual([]);
  const data = await snapshot({chatId:"root"});
  expect(data.runs.map((r:any)=>r.id).sort()).toEqual(["mesh","native:antigravity:ag","native:codex:a","native:codex:b"]);
  const global = await snapshot({scope:"global",chatId:"root"});
  expect(global.runs).toHaveLength(4);
  expect(global.chats.find((c:any)=>c.chatId==="root").runningCount).toBe(3);
  const picker = await server._registeredTools.mesh_app_list_chats.handler({}, {});
  expect(picker.structuredContent.chats.find((c:any)=>c.chatId==="other").meshCount).toBe(0);
  expect(listLiveRuns({...store,scope:"global"})).toHaveLength(1);
});
