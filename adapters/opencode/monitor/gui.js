import { Plugin, Ipc, Panel } from "@opencode/plugin/gui";
import { quotaPanel } from "../../../src/mcp/app/quota-panel.ts";
import { Schema } from "effect";
import { createEffect, onCleanup } from "solid-js";
import { monitorSnapshot, presetCommand } from "../../../src/opencode-monitor.ts";

const monitor = Ipc.define({
  id: "agent-mesh-monitor.snapshot",
  methods: {
    session: { input: Schema.String, output: Schema.String },
    all: { output: Schema.String },
    presets: { output: Schema.String },
    apply: { input: Schema.String, output: Schema.String },
  },
});

function element(tag, style = "") {
  const node = document.createElement(tag);
  node.style.cssText = style;
  return node;
}

function renderRows(list, rows) {
  const existing = new Map(Array.from(list.children, n => [n.dataset.id, n]));
  rows.forEach((row, i) => {
    let card = existing.get(row.id);
    existing.delete(row.id);
    if (!card) {
      card = element("details", "padding:10px 0;border-top:1px solid color-mix(in srgb,currentColor 16%,transparent)");
      card.dataset.id = row.id;
      const heading = element("summary", "cursor:pointer;list-style:inside");
      heading.append(element("strong"),
        element("span", "margin-left:7px;padding:1px 5px;border:1px solid currentColor;border-radius:4px;font-size:11px;opacity:.75"),
        element("div", "margin:3px 0;font-size:12px;opacity:.76"),
        element("div", "display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden"));
      card.append(heading,
        element("pre", "margin-top:8px;white-space:pre-wrap;font:12px/1.5 monospace"));
    }
    const [heading, badge, meta, task] = card.firstChild.children;
    badge.hidden = !row.native;
    badge.textContent = row.native ? "Native" : "";
    const [role, ...details] = row.label.split(" · ");
    heading.textContent = role + " · " + row.status;
    meta.textContent = (row.native ? details.slice(1) : details).join(" · ");
    task.textContent = row.task;
    task.title = [row.session, row.task].filter(Boolean).join("\n");
    if (card.lastChild.textContent !== row.output) card.lastChild.textContent = row.output;
    if (list.children[i] !== card) list.insertBefore(card, list.children[i] ?? null);
  });
  for (const card of existing.values()) card.remove();
}

function view(client, props) {
  const root = element("section", "padding:14px;height:100%;overflow:auto;overflow-wrap:anywhere;font:13px/1.5 system-ui");
  const control = "cursor:pointer;padding:5px 9px;border-radius:7px;background:color-mix(in srgb,currentColor 8%,transparent);font-size:12px";
  const toggle = element("button", control + ";float:right");
  const title = element("strong");
  const summary = element("div", "font-size:12px;opacity:.75;margin:3px 0 14px");
  const quotas = quotaPanel();
  const list = element("div");
  const controls = element("div", "display:flex;align-items:center;gap:8px;margin:14px 0");
  const select = element("select", control + ";flex:1;min-width:0;color:inherit;text-overflow:ellipsis");
  select.setAttribute("aria-label", "Global preset");
  const apply = element("button", control);
  apply.textContent = "Apply globally";
  apply.disabled = true;
  const message = element("div");
  const runs = element("div", "margin:14px 0 7px;font-size:12px;font-weight:600");
  controls.append(select, apply);
  root.append(toggle, title, summary, quotas.root, controls, message, runs, list);
  client.presets().then(raw => {
    for (const preset of JSON.parse(raw)) {
      const option = element("option");
      option.value = preset.id;
      option.textContent = preset.name;
      option.selected = preset.active;
      select.append(option);
    }
    apply.disabled = !select.value;
  }).catch(() => { message.textContent = "Presets unavailable"; });
  apply.onclick = async () => {
    apply.disabled = true;
    try {
      await client.apply(select.value);
      message.textContent = "Preset applied";
    } catch {
      message.textContent = "Could not apply preset";
    } finally {
      apply.disabled = false;
    }
  };
  createEffect(() => {
    const session = props.session.id;
    let global = false;
    let generation = 0;
    let timer;
    function reset() {
      generation++;
      clearTimeout(timer);
      title.textContent = global ? "All chats" : "This chat";
      toggle.textContent = global ? "This chat" : "All chats";
      summary.textContent = "Loading…";
      runs.textContent = "";
      list.replaceChildren();
      void refresh(generation);
    }
    async function refresh(version) {
      try {
        const data = JSON.parse(await (global ? client.all() : client.session(session)));
        if (version !== generation) return;
        summary.textContent = data.running + " running · " + data.preset;
        quotas.update(data.quota);
        runs.textContent = data.rows.length ? "Recent runs" : "No recent runs";
        renderRows(list, data.rows);
      } catch {
        if (version === generation) summary.textContent = "Monitor unavailable · retrying";
      } finally {
        if (version === generation) timer = setTimeout(() => refresh(version), 2000);
      }
    }
    toggle.onclick = () => { global = !global; reset(); };
    reset();
    onCleanup(() => { generation++; clearTimeout(timer); toggle.onclick = null; });
  });
  return root;
}

export default Plugin.define({
  main(ctx) {
    ctx.provide(monitor, {
      session: id => JSON.stringify(monitorSnapshot(id)),
      all: () => JSON.stringify(monitorSnapshot("", true)),
      presets: () => presetCommand(),
      apply: id => presetCommand(id),
    });
  },
  setup(ctx) {
    const tab = { id: "monitor", title: "Agent Mesh", pinned: true };
    ctx.add(Panel, {
      id: "monitor", region: "side", width: "narrow",
      list: () => [tab],
      render: props => view(ctx.main(monitor), props),
    });
  },
});
