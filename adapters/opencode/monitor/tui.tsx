import { Plugin } from "@opencode/plugin/tui";
import { createSignal, createMemo, onCleanup, For, Show } from "solid-js";
import { monitorSnapshot, presetCommand } from "./opencode-monitor.js";

function Monitor(props) {
  const [tick, setTick] = createSignal(0);
  const timer = setInterval(() => setTick(n => n + 1), 2000);
  onCleanup(() => clearInterval(timer));
  const data = createMemo(() => {
    tick();
    return monitorSnapshot(props.session, props.global);
  });
  return (
    <box flexDirection="column">
      <text><b>Agent Mesh · {props.global ? "All chats" : "This chat"}</b></text>
      <text>{data().running} running · {data().preset}</text>
      <Show when={props.full && data().quota.length}>
        <box flexDirection="column" marginTop={1}>
          <text><b>Quota remaining</b></text>
          <For each={data().quota}>{row =>
            <text>{row.name.padEnd(15)} {row.period.padEnd(3)} {row.value.padStart(6)}  {row.status}</text>
          }</For>
        </box>
      </Show>
      <For each={data().rows.slice(0, props.full ? undefined : 3)} fallback={<text>No recent runs</text>}>
        {row => <box flexDirection="column" marginTop={1}>
          <text><b>{row.status} · {row.label}</b></text>
          <Show when={props.full}>
            <text>{[row.session, row.task, row.output].filter(Boolean).join("\n")}</text>
          </Show>
        </box>}
      </For>
      <Show when={!props.full}><text>/mesh · /mesh-all</text></Show>
    </box>
  );
}

export default Plugin.define({
  id: "agent-mesh-monitor",
  setup(ctx) {
    ctx.ui.slot({
      append: "sidebar.content",
      render: input => <Monitor session={input.sessionID} />,
    });
    ctx.ui.slot({
      append: "session.panel",
      render: panel => (
        <Show when={panel.name === "mesh.chat" || panel.name === "mesh.all"}>
          <scrollbox flexGrow={1}>
            <Monitor session={panel.sessionID} full global={panel.name === "mesh.all"} />
          </scrollbox>
        </Show>
      ),
    });
    ctx.ui.slot({
      append: "app",
      render: () => {
        ctx.keymap.layer(() => ({
          mode: "global",
          commands: [{
            id: "mesh.preset",
            title: "Agent Mesh: change global preset",
            slash: { name: "mesh-preset" },
            async run() {
              try {
                const presets = JSON.parse(await presetCommand());
                const id = await ctx.ui.dialog.select({
                  title: "Apply Agent Mesh preset globally",
                  options: presets.map(p => ({ title: p.name, value: p.id })),
                  current: presets.find(p => p.active)?.id,
                });
                if (id) await presetCommand(id);
              } catch {
                ctx.ui.toast.show({ message: "Preset command failed", variant: "error" });
              }
            },
          }, ...["chat", "all"].map(scope => ({
            id: "mesh." + scope,
            title: scope === "chat" ? "Agent Mesh: this chat" : "Agent Mesh: all chats",
            slash: { name: scope === "chat" ? "mesh" : "mesh-all" },
            run: () => { ctx.ui.panel.open("mesh." + scope); },
          }))],
        }));
        return null;
      },
    });
  },
});
