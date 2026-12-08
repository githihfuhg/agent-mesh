import { Box, Text, useInput } from "ink";
import { useMemo, useState } from "react";
import { isCoolingDown } from "../quota.ts";
import type { QuotaEntry } from "../types.ts";

interface QuotaTabProps {
  active: boolean;
  quotaState: Record<string, QuotaEntry>;
  quotaFile: string;
  nowMs: number;
  onClearOne: (key: string) => void;
  onClearAll: () => void;
}

export function QuotaTab({
  active,
  quotaState,
  quotaFile,
  nowMs,
  onClearOne,
  onClearAll,
}: QuotaTabProps) {
  const entries = useMemo(() => {
    return Object.values(quotaState).sort((a, b) => {
      const aCooling = isCoolingDown(a, nowMs) ? 1 : 0;
      const bCooling = isCoolingDown(b, nowMs) ? 1 : 0;
      if (aCooling !== bCooling) return bCooling - aCooling;
      return b.cooldownUntil - a.cooldownUntil || a.key.localeCompare(b.key);
    });
  }, [quotaState, nowMs]);

  const [selectedIndex, setSelectedIndex] = useState(0);
  const clampedIndex = Math.min(selectedIndex, Math.max(0, entries.length - 1));

  useInput(
    (input, key) => {
      if (key.upArrow || input === "k") {
        setSelectedIndex((i) => Math.max(0, i - 1));
        return;
      }
      if (key.downArrow || input === "j") {
        setSelectedIndex((i) => Math.min(Math.max(0, entries.length - 1), i + 1));
        return;
      }
      if (input === "r") {
        const entry = entries[clampedIndex];
        if (entry) onClearOne(entry.key);
        return;
      }
      if (input === "R") {
        onClearAll();
      }
    },
    { isActive: active },
  );

  const activeCooldownCount = entries.filter((e) => isCoolingDown(e, nowMs)).length;

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text bold color="cyan">
          Quota & Cooldowns ({activeCooldownCount} active / {entries.length} tracked)
        </Text>
        <Text dimColor>{quotaFile}</Text>
      </Box>
      <Text> </Text>

      {entries.length === 0 ? (
        <Text color="green">No rate-limit or cooldown entries recorded yet. All targets healthy.</Text>
      ) : (
        entries.map((entry, idx) => {
          const isSel = idx === clampedIndex;
          const cooling = isCoolingDown(entry, nowMs);
          const mins = cooling
            ? Math.max(1, Math.ceil((entry.cooldownUntil - nowMs) / 60_000))
            : 0;
          const errPreview = entry.lastError
            ? entry.lastError.replace(/\s+/g, " ").slice(0, 60)
            : "";
          return (
            <Box key={entry.key} flexDirection="row" gap={1}>
              <Text color={isSel ? "cyan" : undefined} bold={isSel}>
                {isSel ? ">" : " "} {entry.key}
              </Text>
              <Text color={cooling ? "yellow" : "green"}>
                {cooling ? `COOLING ~${mins}m` : "READY"}
              </Text>
              <Text dimColor>failures={entry.failures}</Text>
              {errPreview ? <Text dimColor>· {errPreview}</Text> : null}
            </Box>
          );
        })
      )}
    </Box>
  );
}
