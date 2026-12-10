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
});
