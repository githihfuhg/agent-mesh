import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync } from "node:fs";

const root = resolve(import.meta.dir, "..");
const source = join(root, "adapters/opencode/monitor");
const name = "agent-mesh-monitor";
const define = {
  MESH_BUN: JSON.stringify(process.execPath),
  MESH_CLI: JSON.stringify(join(root, "src/cli.ts")),
};
const manifest = JSON.stringify({
  name, version: "0.1.0", type: "module",
  exports: { "./tui": "./tui.tsx", "./gui-experimental": "./gui-experimental.cjs" },
}, null, 2) + "\n";

export async function buildMonitor(out: string) {
  const pkg = join(out, "package.json");
  if (existsSync(out) && (!existsSync(pkg) || readFileSync(pkg, "utf8") !== manifest)) {
    throw new Error("Unmanaged plugin directory: " + out);
  }
  const builds = await Promise.all([
    Bun.build({
      entrypoints: [join(source, "gui.js")], target: "node", format: "cjs",
      external: ["@opencode/plugin/gui", "effect", "solid-js"], define,
    }),
    Bun.build({ entrypoints: [join(root, "src/opencode-monitor.ts")], target: "node", define }),
  ]);
  mkdirSync(out, { recursive: true });
  for (const [i, result] of builds.entries()) {
    if (!result.success) throw new AggregateError(result.logs);
    await Bun.write(join(out, i ? "opencode-monitor.js" : "gui-experimental.cjs"), result.outputs[0]!);
  }
  copyFileSync(join(source, "tui.tsx"), join(out, "tui.tsx"));
  writeFileSync(pkg, manifest);
  console.log("Agent Mesh monitor: " + out);
}

if (import.meta.main) {
  await buildMonitor(process.argv.includes("--install")
    ? join(homedir(), ".config/opencode/plugins", name)
    : join(root, "dist", name));
}
