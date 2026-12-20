import { describe, expect, it } from "bun:test";
import {
  createSubagentsView,
  type LiveRunRecord,
  type SubagentsViewState,
} from "../src/mcp/app/subagents-view.ts";

class FakeClassList {
  private set = new Set<string>();

  constructor(private readonly el: FakeElement) {}

  syncFromString(value: string) {
    this.set = new Set(value.split(/\s+/).filter(Boolean));
  }

  toString(): string {
    return Array.from(this.set).join(" ");
  }

  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t);
    this.el._className = this.toString();
  }

  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
    this.el._className = this.toString();
  }

  toggle(token: string, force?: boolean): boolean {
    const shouldAdd = force === undefined ? !this.set.has(token) : Boolean(force);
    if (shouldAdd) this.set.add(token);
    else this.set.delete(token);
    this.el._className = this.toString();
    return shouldAdd;
  }

  contains(token: string): boolean {
    return this.set.has(token);
  }
}

class FakeElement {
  readonly tagName: string;
  id = "";
  type = "";
  disabled = false;
  hidden = false;
  value = "";
  title = "";
  placeholder = "";
  maxLength = 0;
  selected = false;
  _className = "";
  readonly classList: FakeClassList;
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  readonly children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  scrollTop = 0;
  scrollLeft = 0;
  clientHeight = 200;
  private _textContent = "";
  private _scrollHeightOverride: number | null = null;
  textContentWrites = 0;
  innerHTMLWrites = 0;
  readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
    this.classList = new FakeClassList(this);
  }

  get className(): string {
    return this._className;
  }

  focus() {}
  select() {}

  set className(val: string) {
    this._className = val;
    this.classList.syncFromString(val);
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join("");
  }

  set textContent(val: string) {
    this.textContentWrites += 1;
    this._textContent = val;
    if (this.children.length > 0) {
      for (const c of this.children) c.parentNode = null;
      this.children.length = 0;
    }
  }

  get innerHTML(): string {
    return this.textContent;
  }

  set innerHTML(val: string) {
    this.innerHTMLWrites += 1;
    // Mirror browser behavior: replacing innerHTML destroys children & resets scroll.
    for (const c of this.children) c.parentNode = null;
    this.children.length = 0;
    this._textContent = val;
    this.scrollTop = 0;
    this.scrollLeft = 0;
  }

  get scrollHeight(): number {
    if (this._scrollHeightOverride !== null) return this._scrollHeightOverride;
    const lines = Math.max(1, this._textContent.split("\n").length);
    return Math.max(this.clientHeight, lines * 20);
  }

  set scrollHeight(val: number) {
    this._scrollHeightOverride = val;
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get childElementCount(): number {
    return this.children.length;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "id") this.id = value;
    if (name === "class") this.className = value;
    if (name.startsWith("data-")) {
      const camel = name
        .slice(5)
        .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      this.dataset[camel] = value;
    }
  }

  getAttribute(name: string): string | null {
    if (name === "id") return this.id || null;
    if (name === "class") return this._className || null;
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement {
    if (child === ref) return child;
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!ref) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(ref);
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove() {
    this.parentNode?.removeChild(this);
  }

  replaceChildren(...nodes: FakeElement[]) {
    for (const c of this.children) c.parentNode = null;
    this.children.length = 0;
    for (const n of nodes) this.appendChild(n);
  }

  addEventListener(type: string, fn: (ev: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatchClick() {
    const event = { target: this, currentTarget: this };
    let node: FakeElement | null = this;
    while (node) {
      for (const fn of node.listeners.get("click") ?? []) {
        fn({ ...event, currentTarget: node });
      }
      node = node.parentNode;
    }
  }

  matches(selector: string): boolean {
    if (selector.startsWith(".")) {
      const classes = selector.slice(1).split(".").filter(Boolean);
      return classes.every((c) => this.classList.contains(c));
    }
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    const attrMatch = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(selector);
    if (attrMatch) {
      const val = this.getAttribute(attrMatch[1]!);
      if (attrMatch[2] !== undefined) return val === attrMatch[2];
      return val !== null;
    }
    return this.tagName === selector.toUpperCase();
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

function createFakeDoc() {
  const root = new FakeElement("div");
  root.id = "root";
  const doc = {
    createElement: (tag: string) => new FakeElement(tag),
  };
  return {
    root: root as unknown as HTMLElement,
    rawRoot: root,
    doc: doc as unknown as Document,
  };
}

function makeRun(overrides: Partial<LiveRunRecord> & { id: string }): LiveRunRecord {
  return {
    status: "ok",
    op: "research",
    role: "research",
    runner: "opencode",
    model: "deepseek-v4.1-flash",
    variant: "high",
    task: `Task for ${overrides.id}`,
    cwd: "/tmp/repo",
    startedAt: "2026-12-10T22:00:00.000Z",
    updatedAt: "2026-12-10T22:01:00.000Z",
    durationMs: 12_000,
    attempt: 1,
    fallbackUsed: false,
    logTail: Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n"),
    resultPreview: Array.from({ length: 40 }, (_, i) => `result ${i + 1}`).join("\n"),
    ...overrides,
  };
}

function makeState(overrides: Partial<SubagentsViewState> = {}): SubagentsViewState {
  return {
    runs: [
      makeRun({
        id: "run_active",
        status: "running",
        role: "checker",
        model: "gpt-6.2-sol",
        variant: "max",
        startedAt: "2026-12-10T22:20:00.000Z",
        durationMs: undefined,
        resultPreview: undefined,
        logTail: Array.from({ length: 30 }, (_, i) => `active log ${i + 1}`).join("\n"),
      }),
      makeRun({ id: "run_done_1", role: "checker" }),
      makeRun({ id: "run_done_2", role: "research" }),
    ],
    activePreset: "antigravity-20",
    presets: [
      { id: "antigravity-20", name: "Antigravity 20", active: true },
      { id: "antigravity-100", name: "Antigravity 100", active: false },
    ],
    selectedRunId: "run_done_2",
    filter: "all",
    detailTab: "result",
    fullLogs: {},
    loadingLog: false,
    switchingPreset: false,
    pendingToolInput: null,
    canUpdateContext: true,
    statusMessage: null,
    detailOpen: true,
    ...overrides,
  };
}

describe("Agent Mesh MCP App incremental DOM view", () => {
  it("shows native children inline without Mesh-only controls", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(root, {
      onSelectRun() {}, onSelectFilter() {}, onSelectTab() {}, onLoadFullLog() {},
      onAttachRun() {}, onCloseDetail() {}, onOpenFile() {}, onRefresh() {}, onSwitchPreset() {},
    }, doc);
    const child = makeRun({ id: "native:codex:a", op: "native", nativeDepth: 2,
      status: "unknown", role: "worker", resultPreview: "Result", logTail: "" });
    view.sync(makeState({ runs: [child], selectedRunId: child.id, detailTab: "log" }));
    const list = rawRoot.querySelector(".run-list")!;
    expect(list.textContent).toContain("Native");
    expect(list.textContent).toContain("↳ worker");
    expect(list.textContent).toContain("Unknown");
    expect(rawRoot.querySelector(".output-pre")!.textContent).toBe("Result");
    expect(rawRoot.querySelector('[data-tab="log"]')!.hidden).toBe(true);
    expect(rawRoot.querySelector('[data-attach-run="native:codex:a"]')).toBeNull();
  });

  it("preserves collapsed quota state across polls and hides empty sections", () => {
    const panel = quotaPanel(createFakeDoc().doc);
    const row = { name: "Codex", period: "7d", pct: 92, value: "92%", status: "Limited", detail: "", tone: "limited" };
    panel.update([row]);
    expect(panel.root.hidden).toBe(false);
    panel.root.open = false;
    panel.update([{ ...row, pct: 91, value: "91%" }]);
    expect(panel.root.open).toBe(false);
    panel.update([]);
    expect(panel.root.hidden).toBe(true);
  });

  it("preserves run-list, detail output, and preset select DOM nodes and scroll positions across live snapshot polls", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );

    const state = makeState();
    view.sync(state, Date.parse("2026-12-10T22:21:00.000Z"));

    const runList = rawRoot.querySelector(".run-list")!;
    const outputPre = rawRoot.querySelector(".output-pre")!;
    const presetSelect = rawRoot.querySelector("#preset-select")!;
    const activeRow = rawRoot.querySelector('[data-run-id="run_active"]')!;
    const activeSpinner = activeRow.querySelector(".spinner-sm")!;
    const doneRow = rawRoot.querySelector('[data-run-id="run_done_2"]')!;

    // User scrolls both the run list and the result pane.
    runList.scrollTop = 240;
    outputPre.scrollTop = 310;
    const writesBefore = outputPre.textContentWrites;

    // Simulate a live snapshot poll where the running agent emits new log output.
    const nextState = makeState({
      runs: [
        {
          ...state.runs[0]!,
          updatedAt: "2026-12-10T22:21:01.200Z",
          logTail: `${state.runs[0]!.logTail}\nactive log 31`,
        },
        state.runs[1]!,
        state.runs[2]!,
      ],
    });
    view.sync(nextState, Date.parse("2026-12-10T22:21:01.200Z"));

    expect(rawRoot.querySelector(".run-list")).toBe(runList);
    expect(rawRoot.querySelector(".output-pre")).toBe(outputPre);
    expect(rawRoot.querySelector("#preset-select")).toBe(presetSelect);
    expect(rawRoot.querySelector('[data-run-id="run_active"]')).toBe(activeRow);
    expect(activeRow.querySelector(".spinner-sm")).toBe(activeSpinner);
    expect(rawRoot.querySelector('[data-run-id="run_done_2"]')).toBe(doneRow);

    expect(runList.scrollTop).toBe(240);
    expect(outputPre.scrollTop).toBe(310);
    expect(outputPre.textContentWrites).toBe(writesBefore);
    expect(rawRoot.innerHTMLWrites).toBe(0);
  });

  it("updates only elapsed time text on 1-second ticks without resetting scroll or recreating nodes", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );

    const state = makeState({ selectedRunId: "run_active", detailTab: "log" });
    view.sync(state, Date.parse("2026-12-10T22:21:05.000Z"));

    const runList = rawRoot.querySelector(".run-list")!;
    const outputPre = rawRoot.querySelector(".output-pre")!;
    const activeRow = rawRoot.querySelector('[data-run-id="run_active"]')!;
    runList.scrollTop = 180;
    outputPre.scrollTop = 120;
    const outputWritesBefore = outputPre.textContentWrites;

    view.updateElapsed(state.runs, Date.parse("2026-12-10T22:21:06.000Z"));

    expect(rawRoot.querySelector(".run-list")).toBe(runList);
    expect(rawRoot.querySelector(".output-pre")).toBe(outputPre);
    expect(runList.scrollTop).toBe(180);
    expect(outputPre.scrollTop).toBe(120);
    expect(outputPre.textContentWrites).toBe(outputWritesBefore);
    expect(activeRow.querySelector(".mono-meta")?.textContent).toBe("1m 6s");
    expect(rawRoot.querySelector(".detail-elapsed")?.textContent).toBe("1m 6s");
  });

  it("keeps live log scroll position when user scrolled up, and auto-follows only when pinned near bottom", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );

    const state = makeState({ selectedRunId: "run_active", detailTab: "log" });
    view.sync(state, Date.parse("2026-12-10T22:21:00.000Z"));

    const outputPre = rawRoot.querySelector(".output-pre")!;
    outputPre.clientHeight = 200;

    // Case 1: User scrolled up away from bottom (scrollHeight = 30 * 20 = 600, max scrollTop = 400).
    outputPre.scrollTop = 100;
    const state2 = makeState({
      selectedRunId: "run_active",
      detailTab: "log",
      runs: [
        { ...state.runs[0]!, logTail: `${state.runs[0]!.logTail}\nnew line A\nnew line B` },
        state.runs[1]!,
        state.runs[2]!,
      ],
    });
    view.sync(state2, Date.parse("2026-12-10T22:21:02.000Z"));
    expect(outputPre.scrollTop).toBe(100);
    expect(outputPre.textContent).toContain("new line B");

    // Case 2: User scrolls down near the bottom -> auto-follow new log chunks.
    outputPre.scrollTop = outputPre.scrollHeight - outputPre.clientHeight - 8;
    const state3 = makeState({
      selectedRunId: "run_active",
      detailTab: "log",
      runs: [
        { ...state2.runs[0]!, logTail: `${state2.runs[0]!.logTail}\nnew line C\nnew line D` },
        state.runs[1]!,
        state.runs[2]!,
      ],
    });
    view.sync(state3, Date.parse("2026-12-10T22:21:03.000Z"));
    expect(outputPre.scrollTop).toBe(outputPre.scrollHeight);
  });

  it("reuses existing run row elements in-place when a new run is prepended", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );

    const state = makeState();
    view.sync(state, Date.parse("2026-12-10T22:21:00.000Z"));
    const existingActiveRow = rawRoot.querySelector('[data-run-id="run_active"]')!;
    const existingDoneRow = rawRoot.querySelector('[data-run-id="run_done_2"]')!;
    const runList = rawRoot.querySelector(".run-list")!;
    runList.scrollTop = 150;

    const newRun = makeRun({ id: "run_newest", status: "running", role: "coder_routine" });
    view.sync(
      makeState({
        runs: [newRun, ...state.runs],
      }),
      Date.parse("2026-12-10T22:21:05.000Z"),
    );

    const rows = runList.querySelectorAll(".run-row");
    expect(rows.map((r) => r.dataset.runId)).toEqual([
      "run_newest",
      "run_active",
      "run_done_1",
      "run_done_2",
    ]);
    expect(rows[1]).toBe(existingActiveRow);
    expect(rows[3]).toBe(existingDoneRow);
  });

  it("hides the detail pane cleanly when detailOpen is false and invokes onCloseDetail on hide button click", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    let closedCount = 0;
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {
          closedCount += 1;
        },
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );

    const state = makeState({ detailOpen: true });
    view.sync(state, Date.parse("2026-12-10T22:21:00.000Z"));

    const workspace = rawRoot.querySelector(".workspace")!;
    const detailPane = rawRoot.querySelector(".detail-pane")!;
    const closeBtn = rawRoot.querySelector("[data-close-detail]")!;

    expect(detailPane.hidden).toBe(false);
    expect(workspace.classList.contains("detail-hidden")).toBe(false);

    closeBtn.dispatchClick();
    expect(closedCount).toBe(1);

    // Sync with detailOpen: false -> detail pane hidden, workspace enters detail-hidden mode, no selected highlight.
    view.sync(makeState({ detailOpen: false }), Date.parse("2026-12-10T22:21:01.000Z"));
    expect(detailPane.hidden).toBe(true);
    expect(workspace.classList.contains("detail-hidden")).toBe(true);
    expect(rawRoot.querySelector(".run-row.selected")).toBeNull();

    // Re-opening restores detail pane without recreating DOM.
    view.sync(makeState({ detailOpen: true }), Date.parse("2026-12-10T22:21:02.000Z"));
    expect(rawRoot.querySelector(".detail-pane")).toBe(detailPane);
    expect(detailPane.hidden).toBe(false);
    expect(workspace.classList.contains("detail-hidden")).toBe(false);
  });

  it("renders global chat filter preserving DOM element, chat badges, loading state, and hides Attach to chat in global scope", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    let selectedChatFilters: string[] = [];
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectChatFilter: (val) => {
          selectedChatFilters.push(val);
        },
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );

    const chats = [
      {
        chatId: "chat-a",
        label: "repo-a · chat-a",
        runningCount: 1,
        totalCount: 2,
        lastActivityAt: "2026-12-10T22:20:00.000Z",
      },
      {
        chatId: null,
        label: "Unassigned / CLI",
        runningCount: 0,
        totalCount: 1,
        lastActivityAt: "2026-12-10T22:10:00.000Z",
      },
    ];

    const state = makeState({
      scope: "global",
      chats,
      selectedChatFilter: null,
      canUpdateContext: true,
      runs: [
        makeRun({
          id: "run_a",
          status: "ok",
          chatId: "chat-a",
        }),
        makeRun({
          id: "run_unassigned",
          status: "running",
          chatId: undefined,
          startedAt: "2026-12-10T22:20:00.000Z",
        }),
      ],
      selectedRunId: "run_a",
    });

    view.sync(state, Date.parse("2026-12-10T22:21:00.000Z"));

    const chatFilter = rawRoot.querySelector("#chat-filter")!;
    expect(chatFilter.hidden).toBe(false);
    expect(chatFilter.classList.contains("chat-select")).toBe(true);
    expect(chatFilter.children.map((o) => o.value)).toEqual(["", "chat-a", "__unassigned__"]);
    expect(chatFilter.children[0]!.textContent).toBe("All chats (3)");

    // Chat badges visible on run rows when selectedChatFilter === null
    const rowA = rawRoot.querySelector('[data-run-id="run_a"]')!;
    const badgeA = rowA.querySelector(".chat-badge")!;
    expect(badgeA.hidden).toBe(false);
    expect(badgeA.textContent).toBe("repo-a · chat-a");

    // data-elapsed-start set on running run
    const rowRunning = rawRoot.querySelector('[data-run-id="run_unassigned"]')!;
    expect(rowRunning.querySelector(".mono-meta")?.getAttribute("data-elapsed-start")).toBe(
      "2026-12-10T22:20:00.000Z",
    );

    // Attach to chat hidden in global scope even when canUpdateContext is true
    const detailActions = rawRoot.querySelector(".detail-actions")!;
    const attachBtn = detailActions
      .querySelectorAll(".btn")
      .find((b) => b.textContent === "Attach to chat")!;
    expect(attachBtn.hidden).toBe(true);

    // Trigger change listener on chat filter
    chatFilter.value = "chat-a";
    for (const fn of chatFilter.listeners.get("change") ?? []) fn({});
    expect(selectedChatFilters).toEqual(["chat-a"]);

    // Subsequent sync preserves #chat-filter element and shows loading state when loadingFilter is true
    view.sync(
      makeState({
        scope: "global",
        chats,
        selectedChatFilter: "chat-a",
        loadingFilter: true,
        runs: [],
      }),
      Date.parse("2026-12-10T22:21:01.000Z"),
    );
    expect(rawRoot.querySelector("#chat-filter")).toBe(chatFilter);
    expect(rawRoot.querySelector(".count-pill")?.textContent).toBe("Loading…");
    expect(rawRoot.querySelector(".run-list")?.textContent).toContain("Loading runs…");
  });

  it("shows unbound chat card with Bind to this chat button and disables Refresh when chat scope is unbound", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    let bindCalls = 0;
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onBindChat: () => {
          bindCalls += 1;
        },
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );

    view.sync(
      makeState({
        scope: "chat",
        chatId: null,
        needsChatId: true,
        canSendMessage: true,
        bindingChat: false,
        runs: [],
      }),
    );

    const unboundCard = rawRoot.querySelector(".unbound-card")!;
    const bindBtn = rawRoot.querySelector("#bind-chat-btn")!;
    const refreshBtn = rawRoot.querySelector("#refresh-btn")!;
    const workspace = rawRoot.querySelector(".workspace")!;

    expect(unboundCard.hidden).toBe(false);
    expect(unboundCard.textContent).toContain("This side pane isn't bound to the current chat yet.");
    expect(bindBtn.textContent).toBe("Bind to this chat");
    expect(bindBtn.disabled).toBe(false);
    expect(refreshBtn.disabled).toBe(true);
    expect(workspace.hidden).toBe(true);
    expect(rawRoot.querySelector(".count-pill")?.textContent).toBe("Unbound");

    bindBtn.dispatchClick();
    expect(bindCalls).toBe(1);

    // Binding to a chat restores workspace and enables Refresh
    view.sync(
      makeState({
        scope: "chat",
        chatId: "chat-a",
        needsChatId: false,
        canSendMessage: true,
      }),
    );
    expect(unboundCard.hidden).toBe(true);
    expect(workspace.hidden).toBe(false);
    expect(refreshBtn.disabled).toBe(false);
  });

  it("shows inline chat rename controls only for a concrete selected chat in global scope", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const renames: Array<{ chatId: string; title: string }> = [];
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectChatFilter: () => {},
        onRenameChat: (chatId, title) => {
          renames.push({ chatId, title });
        },
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );

    const chats = [
      {
        chatId: "chat-a",
        label: "Auth refactor · agent-mesh",
        title: "Auth refactor",
        titleSource: "host" as const,
        cwd: "/workspace/agent-mesh",
        runningCount: 0,
        totalCount: 2,
        lastActivityAt: "2026-12-10T22:21:00.000Z",
      },
    ];

    // Hidden when "All chats" is selected
    view.sync(makeState({ scope: "global", chats, selectedChatFilter: null }));
    const renameBtn = rawRoot.querySelector("#rename-chat-btn")!;
    const renameInline = rawRoot.querySelector(".chat-rename-inline")!;
    const renameInput = rawRoot.querySelector("#rename-chat-input")!;
    expect(renameBtn.hidden).toBe(true);
    expect(renameInline.hidden).toBe(true);

    // Shown when concrete chat is selected
    view.sync(makeState({ scope: "global", chats, selectedChatFilter: "chat-a" }));
    expect(renameBtn.hidden).toBe(false);
    expect(renameInline.hidden).toBe(true);

    // Click Rename -> opens inline input pre-filled with current title
    renameBtn.dispatchClick();
    expect(renameBtn.hidden).toBe(true);
    expect(renameInline.hidden).toBe(false);
    expect(renameInput.value).toBe("Auth refactor");

    // Edit title and press Enter -> invokes onRenameChat and closes editor
    renameInput.value = "My Auth Chat";
    for (const fn of renameInput.listeners.get("keydown") ?? []) {
      fn({ key: "Enter", preventDefault: () => {} });
    }
    expect(renames).toEqual([{ chatId: "chat-a", title: "My Auth Chat" }]);
    expect(renameInline.hidden).toBe(true);
    expect(renameBtn.hidden).toBe(false);
  });

  it("renders manual chat picker in unbound card when active chats exist and calls onBindSpecificChat", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const picked: string[] = [];
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onBindSpecificChat: (chatId) => {
          picked.push(chatId);
        },
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );

    const picker = rawRoot.querySelector(".unbound-picker")!;
    const select = rawRoot.querySelector("#unbound-chat-select")!;

    // Hidden when no bindable chats are known
    view.sync(makeState({ scope: "chat", chatId: null, needsChatId: true, chats: [] }));
    expect(picker.hidden).toBe(true);

    // Shown when bindable chats exist (excluding unassigned null chatId)
    view.sync(
      makeState({
        scope: "chat",
        chatId: null,
        needsChatId: true,
        canSendMessage: true,
        chats: [
          {
            chatId: "chat-rust",
            label: "Rust Backend Migration · vpn_gateway",
            runningCount: 2,
            totalCount: 3,
            lastActivityAt: "2026-12-11T18:27:00.000Z",
          },
          {
            chatId: null,
            label: "Unassigned / CLI",
            runningCount: 0,
            totalCount: 1,
            lastActivityAt: "2026-12-11T18:20:00.000Z",
          },
        ],
      }),
    );
    expect(picker.hidden).toBe(false);
    expect(select.children).toHaveLength(2);
    expect(select.children[1]?.value).toBe("chat-rust");
    expect(select.children[1]?.textContent).toContain("2 running");

    select.value = "chat-rust";
    for (const fn of select.listeners.get("change") ?? []) {
      fn({});
    }
    expect(picked).toEqual(["chat-rust"]);
    expect(select.value).toBe("");
  });

  it("shows generation output speed and model/end-to-end tooltip on completed run cards and detail header", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );
    const run = makeRun({
      id: "run_speed_done",
      status: "ok",
      durationMs: 65_000,
      usage: { inputTokens: 100, outputTokens: 1200, generationMs: 14_800 },
    });
    view.sync(
      makeState({ runs: [run], selectedRunId: run.id }),
      Date.parse("2026-12-10T22:21:00.000Z"),
    );

    const rowSpeed = rawRoot.querySelector('[data-run-id="run_speed_done"]')!.querySelector(".run-speed")!;
    expect(rowSpeed.hidden).toBe(false);
    expect(rowSpeed.textContent).toBe("81 tok/s");
    expect(rowSpeed.title).toBe(
      "Model speed: 81 tok/s (1,200 out tok / 14.8s gen)\nEnd-to-end: 18 tok/s (1m 5s total)",
    );

    const detailSpeed = rawRoot.querySelector(".detail-speed")!;
    expect(detailSpeed.hidden).toBe(false);
    expect(detailSpeed.textContent).toBe("81 tok/s");
    expect(detailSpeed.title).toBe(rowSpeed.title);
  });

  it("shows live generation speed while running when step usage includes generationMs", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );
    const run = makeRun({
      id: "run_speed_live",
      status: "running",
      startedAt: "2026-12-10T22:20:00.000Z",
      durationMs: 20_000,
      usage: { outputTokens: 840, generationMs: 10_000 },
    });
    view.sync(
      makeState({ runs: [run], selectedRunId: run.id }),
      Date.parse("2026-12-10T22:21:00.000Z"),
    );

    const rowSpeed = rawRoot.querySelector('[data-run-id="run_speed_live"]')!.querySelector(".run-speed")!;
    expect(rowSpeed.hidden).toBe(false);
    expect(rowSpeed.textContent).toBe("84 tok/s");
    expect(rowSpeed.title).toBe("Model speed: 84 tok/s (840 out tok / 10.0s gen)");

    const detailSpeed = rawRoot.querySelector(".detail-speed")!;
    expect(detailSpeed.hidden).toBe(false);
    expect(detailSpeed.textContent).toBe("84 tok/s");
    expect(detailSpeed.title).toBe(rowSpeed.title);
  });

  it("uses normalized inclusive output tokens for legacy OpenCode run speed", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );
    const run = makeRun({
      id: "run_legacy_opencode",
      status: "ok",
      runner: "opencode",
      durationMs: 100_000,
      usage: {
        inputTokens: 13_804,
        outputTokens: 4381,
        reasoningTokens: 1815,
        totalTokens: 20_000,
      },
    });
    view.sync(
      makeState({ runs: [run], selectedRunId: run.id }),
      Date.parse("2026-12-10T22:21:00.000Z"),
    );

    const rowSpeed = rawRoot
      .querySelector('[data-run-id="run_legacy_opencode"]')!
      .querySelector(".run-speed")!;
    expect(rowSpeed.hidden).toBe(false);
    expect(rowSpeed.textContent).toBe("62 tok/s");
    expect(rowSpeed.title).toContain("6,196 out tok");
    expect(rowSpeed.title).not.toContain("4,381 out tok");

    const detailSpeed = rawRoot.querySelector(".detail-speed")!;
    expect(detailSpeed.hidden).toBe(false);
    expect(detailSpeed.textContent).toBe("62 tok/s");
    expect(detailSpeed.title).toBe(rowSpeed.title);
  });

  it("hides speed on a running run without generationMs instead of using elapsed wall time", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );
    const run = makeRun({
      id: "run_speed_running_wall",
      status: "running",
      startedAt: "2026-12-10T22:20:00.000Z",
      durationMs: 5_000,
      usage: { outputTokens: 500 },
    });
    view.sync(
      makeState({ runs: [run], selectedRunId: run.id }),
      Date.parse("2026-12-10T22:21:00.000Z"),
    );

    const rowSpeed = rawRoot.querySelector('[data-run-id="run_speed_running_wall"]')!.querySelector(".run-speed")!;
    expect(rowSpeed.hidden).toBe(true);
    expect(rowSpeed.textContent).toBe("");

    const detailSpeed = rawRoot.querySelector(".detail-speed")!;
    expect(detailSpeed.hidden).toBe(true);
    expect(detailSpeed.textContent).toBe("");
  });

  it("falls back to wall-clock duration for completed runs without generationMs", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );
    const run = makeRun({
      id: "run_speed_wall",
      status: "ok",
      durationMs: 10_000,
      usage: { outputTokens: 250 },
    });
    view.sync(
      makeState({ runs: [run], selectedRunId: run.id }),
      Date.parse("2026-12-10T22:21:00.000Z"),
    );

    const rowSpeed = rawRoot.querySelector('[data-run-id="run_speed_wall"]')!.querySelector(".run-speed")!;
    expect(rowSpeed.hidden).toBe(false);
    expect(rowSpeed.textContent).toBe("25 tok/s");
    expect(rowSpeed.title).toBe("Avg speed: 25 tok/s (250 out tok / 10.0s wall)");

    const detailSpeed = rawRoot.querySelector(".detail-speed")!;
    expect(detailSpeed.hidden).toBe(false);
    expect(detailSpeed.textContent).toBe("25 tok/s");
    expect(detailSpeed.title).toBe(rowSpeed.title);
  });

  it("hides speed for zero output tokens or missing usage", () => {
    const { root, rawRoot, doc } = createFakeDoc();
    const view = createSubagentsView(
      root,
      {
        onSelectRun: () => {},
        onSelectFilter: () => {},
        onSelectTab: () => {},
        onLoadFullLog: () => {},
        onAttachRun: () => {},
        onCloseDetail: () => {},
        onOpenFile: () => {},
        onRefresh: () => {},
        onSwitchPreset: () => {},
      },
      doc,
    );
    const zeroOutput = makeRun({
      id: "run_speed_zero",
      status: "ok",
      durationMs: 5_000,
      usage: { outputTokens: 0, generationMs: 4_000 },
    });
    const noUsage = makeRun({
      id: "run_speed_none",
      status: "ok",
      durationMs: 5_000,
      usage: undefined,
    });
    view.sync(
      makeState({ runs: [zeroOutput, noUsage], selectedRunId: zeroOutput.id }),
      Date.parse("2026-12-10T22:21:00.000Z"),
    );

    expect(
      rawRoot.querySelector('[data-run-id="run_speed_zero"]')!.querySelector(".run-speed")!.hidden,
    ).toBe(true);
    expect(
      rawRoot.querySelector('[data-run-id="run_speed_none"]')!.querySelector(".run-speed")!.hidden,
    ).toBe(true);
    expect(rawRoot.querySelector(".detail-speed")!.hidden).toBe(true);

    view.sync(
      makeState({ runs: [zeroOutput, noUsage], selectedRunId: noUsage.id }),
      Date.parse("2026-12-10T22:21:01.000Z"),
    );
    expect(rawRoot.querySelector(".detail-speed")!.hidden).toBe(true);
    expect(rawRoot.querySelector(".detail-speed")!.textContent).toBe("");
  });
});
import { quotaPanel } from "../src/mcp/app/quota-panel.ts";
