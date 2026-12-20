import { localNativeRuns, mergeMonitorRows } from "./native-monitor.ts";
import { quotaRows } from "./quota-display.ts";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { profilesPath, quotaBudgetPath } from "./paths.ts";
import { listLiveRuns, type LiveRunsStoreOptions } from "./runs.ts";
import { computeOutputSpeed, formatOutputSpeed } from "./speed.ts";
import type { PoolBudget } from "./types.ts";

// Bound at build time so Desktop does not depend on the user's shell PATH.
declare const MESH_BUN: string;
declare const MESH_CLI: string;

export function presetCommand(id?: string): Promise<string> {
  const args = id === undefined ? ["list", "--json"] : ["use", id];
  if (id !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) {
    return Promise.reject(new Error("Invalid preset id"));
  }
  return new Promise((resolve, reject) => {
    execFile(MESH_BUN, [MESH_CLI, "presets", ...args], { timeout: 15000 }, (error, stdout) => {
      if (error) reject(new Error("Agent Mesh preset command failed"));
      else resolve(stdout.trim());
    });
  });
}

function readJson(path: string) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

// Never promote an unbound session to a global query.
export function monitorSnapshot(session: string, global = false, store?: LiveRunsStoreOptions) {
  const mesh = listLiveRuns({
    ...store, chatId: session, scope: global ? "global" : "chat", readOnly: true,
  });
  const runs = store ? mesh : mergeMonitorRows(mesh, localNativeRuns(global ? undefined : session));
  const running = runs.filter(r => r.status === "running");
  const recent = runs.filter(r => r.status !== "running").slice(0, global ? 12 : 100);
  const preset = readJson(profilesPath())?.activePreset ?? "custom";
  const pools: PoolBudget[] = Object.values(readJson(quotaBudgetPath())?.pools ?? {});
  return {
    preset,
    running: running.length,
    quota: quotaRows(pools),
    rows: [...running, ...recent].map(r => {
      const speed = computeOutputSpeed(
        r.usage,
        r.status === "running" ? undefined : r.durationMs,
      );
      return {
        id: r.id,
        native: r.op === "native",
        session: global ? r.chatId ?? "Unassigned" : undefined,
        status: r.status,
        label: ["↳ ".repeat(Math.max(0, (r.nativeDepth ?? 1) - 1)) + r.role,
          r.op === "native" ? "Native" : "", r.model || r.runner,
          r.usage?.totalTokens != null ? r.usage.totalTokens + " tokens" : "",
          speed ? formatOutputSpeed(speed) : ""]
          .filter(Boolean).join(" · "),
        task: r.task.slice(0, 240),
        output: (r.error || r.resultPreview || r.logTail || "").slice(-3500),
      };
    }),
  };
}
