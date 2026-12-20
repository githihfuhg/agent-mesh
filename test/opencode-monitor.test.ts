import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { buildMonitor } from "../scripts/opencode-monitor.ts";
import { chatRunsFilePath, createLiveRun, updateLiveRun } from "../src/runs.ts";
import { monitorSnapshot } from "../src/opencode-monitor.ts";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "mesh-panel-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("isolates sessions and normalizes stale runs without writing to the store", () => {
  const store = { chatsDir: join(home, "chats"), runsPath: join(home, "runs.json"), logsDir: home };
  for (const chatId of ["a", "b"]) {
    createLiveRun({ id: chatId, chatId, task: chatId, runner: "opencode", role: "coder", op: "delegate", cwd: home }, store);
  }
  expect(monitorSnapshot("", false, store).rows).toEqual([]);
  expect(monitorSnapshot("a", false, store).rows.map(r => r.task)).toEqual(["a"]);
  expect(monitorSnapshot("", true, store).rows.map(r => r.session).sort()).toEqual(["a", "b"]);
  const file = chatRunsFilePath("b", store.chatsDir);
  const old = JSON.parse(readFileSync(file, "utf8"));
  old[0].updatedAt = "2020-01-01T00:00:00Z";
  writeFileSync(file, JSON.stringify(old));
  expect(monitorSnapshot("b", false, store).rows[0]?.status).toBe("failed");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(old);
});

it("shows output tok/s in row labels only when output tokens and timing are available", () => {
  const store = { chatsDir: join(home, "chats"), runsPath: join(home, "runs.json"), logsDir: home };
  const gen = createLiveRun(
    { id: "gen", chatId: "speed", task: "gen", runner: "codex", model: "gpt-5", role: "coder", op: "delegate", cwd: home },
    store,
  );
  updateLiveRun(
    gen.id,
    {
      status: "ok",
      durationMs: 9000,
      usage: { outputTokens: 420, generationMs: 5000, totalTokens: 1420 },
    },
    store,
  );

  const wall = createLiveRun(
    { id: "wall", chatId: "speed", task: "wall", runner: "opencode", model: "model-a", role: "coder", op: "delegate", cwd: home },
    store,
  );
  updateLiveRun(
    wall.id,
    { status: "ok", durationMs: 2500, usage: { outputTokens: 125, totalTokens: 625 } },
    store,
  );

  const zeroOutput = createLiveRun(
    { id: "zero", chatId: "speed", task: "zero", runner: "opencode", role: "coder", op: "delegate", cwd: home },
    store,
  );
  updateLiveRun(
    zeroOutput.id,
    { status: "ok", durationMs: 5000, usage: { outputTokens: 0, totalTokens: 900 } },
    store,
  );

  const missingOutput = createLiveRun(
    { id: "missing", chatId: "speed", task: "missing", runner: "opencode", role: "coder", op: "delegate", cwd: home },
    store,
  );
  updateLiveRun(
    missingOutput.id,
    { status: "ok", durationMs: 5000, usage: { totalTokens: 900 } },
    store,
  );

  const rows = monitorSnapshot("speed", false, store).rows;
  const byId = new Map(rows.map((r) => [r.id, r]));

  expect(byId.get("gen")?.label).toContain("1420 tokens · 84 tok/s");
  expect(byId.get("wall")?.label).toContain("625 tokens · 50 tok/s");
  expect(byId.get("zero")?.label).toContain("900 tokens");
  expect(byId.get("zero")?.label).not.toContain("tok/s");
  expect(byId.get("missing")?.label).toContain("900 tokens");
  expect(byId.get("missing")?.label).not.toContain("tok/s");
});

it("does not show wall-clock speed on a running opencode monitor row without generationMs", () => {
  const store = { chatsDir: join(home, "chats"), runsPath: join(home, "runs.json"), logsDir: home };
  const running = createLiveRun(
    {
      id: "running",
      chatId: "speed-running",
      task: "running",
      runner: "opencode",
      model: "model-a",
      role: "coder",
      op: "delegate",
      cwd: home,
    },
    store,
  );
  updateLiveRun(
    running.id,
    { durationMs: 5000, usage: { outputTokens: 500, totalTokens: 900 } },
    store,
  );
  const completed = createLiveRun(
    {
      id: "completed",
      chatId: "speed-running",
      task: "completed",
      runner: "opencode",
      model: "model-a",
      role: "coder",
      op: "delegate",
      cwd: home,
    },
    store,
  );
  updateLiveRun(
    completed.id,
    {
      status: "ok",
      durationMs: 5000,
      usage: { outputTokens: 500, totalTokens: 900 },
    },
    store,
  );

  const rows = monitorSnapshot("speed-running", false, store).rows;
  const byId = new Map(rows.map((r) => [r.id, r]));
  expect(byId.get("running")?.label).toContain("900 tokens");
  expect(byId.get("running")?.label).not.toContain("tok/s");
  expect(byId.get("completed")?.label).toContain("100 tok/s");
});

it("builds both OpenCode parts and registers the Desktop panel and IPC contract", async () => {
  const out = join(home, "plugin");
  await buildMonitor(out);
  const pkg = JSON.parse(readFileSync(join(out, "package.json"), "utf8"));
  expect(readFileSync(join(out, pkg.exports["./tui"]), "utf8")).toContain("sidebar.content");
  const code = readFileSync(join(out, pkg.exports["./gui-experimental"]), "utf8");
  const mod = { exports: {} as any };
  const identity = { define: (x: unknown) => x };
  const host: Record<string, unknown> = {
    "@opencode/plugin/gui": { Plugin: identity, Ipc: identity, Panel: "panel" },
    effect: { Schema: { String: String } }, "solid-js": {},
  };
  const require = createRequire(import.meta.url);
  runInNewContext(code, {
    module: mod, process, require: (id: string) => host[id] ?? require(id),
  });
  const plugin = mod.exports.default;
  plugin.main({ provide(token: any, handlers: any) {
    expect(token.id).toBe(pkg.name + ".snapshot");
    expect(JSON.parse(handlers.session("")).rows).toEqual([]);
    expect(Object.keys(handlers).sort()).toEqual(Object.keys(token.methods).sort());
  } });
  plugin.setup({ add(type: string, panel: any) {
    expect(type).toBe("panel");
    expect(panel.region).toBe("side");
    expect(panel.list()[0]).toMatchObject({ title: "Agent Mesh", pinned: true });
  } });
  await buildMonitor(out);
  writeFileSync(join(out, "package.json"), "{}");
  await expect(buildMonitor(out)).rejects.toThrow("Unmanaged");
});
