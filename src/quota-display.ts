import type { PoolBudgetView } from "./mcp/app/state.ts";

const names: Record<string, string> = {
  "opencode:go": "OpenCode Go",
  "opencode:zen": "OpenCode Zen",
  "antigravity:gemini": "AG Gemini",
  "antigravity:third-party": "AG Third-party",
  codex: "Codex", claude: "Claude", ollama: "Ollama",
};

export function quotaRows(pools: PoolBudgetView[], now = Date.now()) {
  return pools.flatMap(p => {
    const pct = Number.isFinite(p.remainingPct) ? p.remainingPct : null;
    const cooldown = p.state === "cooldown" && (p.cooldownUntil ?? 0) > now;
    if (p.state === "auth_error" || (pct === null && !cooldown && !p.activeSlots)) return [];

    const period = { "5h": "5h", weekly: "7d", monthly: "30d", custom: "", none: "" }[p.window];
    const status = cooldown ? Math.ceil((p.cooldownUntil! - now) / 60000) + "m pause"
      : p.state === "exhausted" ? "Paused"
      : p.state === "throttled" ? "Limited"
      : p.activeSlots ? p.activeSlots + " active" : "";
    const value = pct === null ? "—" : (pct > 0 && pct < 0.1 ? "<0.1" : Number(pct.toFixed(1))) + "%";
    const detail = [
      p.poolId, p.reason, p.activeSlots + "/" + p.allowedConcurrency + " slots in use",
      p.burnRatePctPerHour != null && p.burnRatePctPerHour + "%/h",
    ].filter(Boolean).join("\n");
    return [{
      name: names[p.poolId] ?? p.poolId, period, pct, value, status, detail,
      tone: cooldown || p.state === "exhausted" || pct === 0 ? "low"
        : p.state === "throttled" ? "limited" : "normal",
    }];
  });
}

export type QuotaRow = ReturnType<typeof quotaRows>[number];
