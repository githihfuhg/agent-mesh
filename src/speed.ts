import type { RunUsage } from "./types.ts";

export interface OutputSpeed {
  tokensPerSec: number;
  outputTokens: number;
  basisMs: number;
  source: "generation" | "wall";
}

export function computeOutputSpeed(
  usage?: Pick<RunUsage, "outputTokens" | "generationMs">,
  durationMs?: number,
): OutputSpeed | undefined {
  const outputTokens = usage?.outputTokens;
  if (typeof outputTokens !== "number" || !Number.isFinite(outputTokens) || outputTokens <= 0) {
    return undefined;
  }

  let basisMs: number;
  let source: "generation" | "wall";
  if (
    typeof usage?.generationMs === "number" &&
    Number.isFinite(usage.generationMs) &&
    usage.generationMs > 0
  ) {
    basisMs = usage.generationMs;
    source = "generation";
  } else if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs > 0) {
    basisMs = durationMs;
    source = "wall";
  } else {
    return undefined;
  }

  const tokensPerSec = outputTokens / (basisMs / 1000);
  if (!Number.isFinite(tokensPerSec) || tokensPerSec <= 0) {
    return undefined;
  }

  return {
    tokensPerSec,
    outputTokens,
    basisMs,
    source,
  };
}

export function roundOutputSpeed(tokensPerSec: number): number | undefined {
  if (typeof tokensPerSec !== "number" || !Number.isFinite(tokensPerSec) || tokensPerSec <= 0) {
    return undefined;
  }
  const scaled = tokensPerSec * 10;
  if (!Number.isFinite(scaled) || scaled <= 0) return undefined;
  const rounded = Math.round(scaled) / 10;
  return Number.isFinite(rounded) && rounded > 0 ? rounded : undefined;
}

export function formatOutputSpeed(speed?: OutputSpeed | number): string {
  const val = typeof speed === "number" ? speed : speed?.tokensPerSec;
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
    return "";
  }
  if (val < 10) {
    return `${val.toFixed(1)} tok/s`;
  }
  return `${Math.round(val)} tok/s`;
}

function formatDurationForTooltip(ms: number): string {
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(1)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  if (remSec === 60) {
    return `${mins + 1}m 0s`;
  }
  return `${mins}m ${remSec}s`;
}

export function formatOutputSpeedTooltip(
  usage?: Pick<RunUsage, "outputTokens" | "generationMs">,
  durationMs?: number,
): string {
  const speed = computeOutputSpeed(usage, durationMs);
  if (!speed) return "";

  const formattedSpeed = formatOutputSpeed(speed);
  if (!formattedSpeed) return "";
  const formattedTokens = speed.outputTokens.toLocaleString("en-US");

  if (speed.source === "generation") {
    const genDur = formatDurationForTooltip(speed.basisMs);
    let tooltip = `Model speed: ${formattedSpeed} (${formattedTokens} out tok / ${genDur} gen)`;
    if (
      typeof durationMs === "number" &&
      Number.isFinite(durationMs) &&
      durationMs > speed.basisMs * 1.05
    ) {
      const endToEndSpeed = formatOutputSpeed(speed.outputTokens / (durationMs / 1000));
      if (endToEndSpeed) {
        const wallDur = formatDurationForTooltip(durationMs);
        tooltip += `\nEnd-to-end: ${endToEndSpeed} (${wallDur} total)`;
      }
    }
    return tooltip;
  }

  const wallDur = formatDurationForTooltip(speed.basisMs);
  return `Avg speed: ${formattedSpeed} (${formattedTokens} out tok / ${wallDur} wall)`;
}

export function modelStatsKey(runner: string, model?: string, variant?: string): string {
  const normalizedModel = model && model.trim() ? model.trim() : "default";
  const normalizedVariant = variant && variant.trim() ? `#${variant.trim()}` : "";
  return `${runner}:${normalizedModel}${normalizedVariant}`;
}
