import { Box, Text, useInput } from "ink";
import { useEffect, useMemo, useState } from "react";
import { isCoolingDown, targetKey } from "../quota.ts";
import type { ProfilesConfig, QuotaEntry, VariantLevel } from "../types.ts";
import {
  addTargetToRole,
  canRemoveTarget,
  cycleTargetVariant,
  filterModels,
  moveChainItem,
  removeTargetFromRole,
  toggleRoleFlag,
} from "./state.ts";

interface RolesTabProps {
  active: boolean;
  config: ProfilesConfig;
  quotaState: Record<string, QuotaEntry>;
  nowMs: number;
  availableModels: string[];
  modelsLoading: boolean;
  modelsError?: string;
  onUpdateConfig: (next: ProfilesConfig, toast: string) => void;
  onNotify: (toast: string) => void;
  onPickerOpenChange: (open: boolean) => void;
}

const PICKER_WINDOW = 12;

export function RolesTab({
  active,
  config,
  quotaState,
  nowMs,
  availableModels,
  modelsLoading,
  modelsError,
  onUpdateConfig,
  onNotify,
  onPickerOpenChange,
}: RolesTabProps) {
  const roleNames = useMemo(() => Object.keys(config.roles), [config.roles]);
  const [roleIndex, setRoleIndex] = useState(0);
  const [chainIndex, setChainIndex] = useState(0);
  const [focusPane, setFocusPane] = useState<"roles" | "chain">("chain");

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState("");
  const [pickerIndex, setPickerIndex] = useState(0);

  const clampedRoleIndex = Math.min(roleIndex, Math.max(0, roleNames.length - 1));
  const selectedRoleName = roleNames[clampedRoleIndex] ?? "";
  const selectedRole = selectedRoleName ? config.roles[selectedRoleName] : undefined;
  const chain = selectedRole?.chain ?? [];
  const clampedChainIndex = Math.min(chainIndex, Math.max(0, chain.length - 1));

  const filteredModels = useMemo(
    () => filterModels(availableModels, pickerQuery),
    [availableModels, pickerQuery],
  );
  const clampedPickerIndex = Math.min(pickerIndex, Math.max(0, filteredModels.length - 1));

  useEffect(() => {
    setChainIndex(0);
  }, [selectedRoleName]);

  const closePicker = () => {
    setPickerOpen(false);
    setPickerQuery("");
    setPickerIndex(0);
    onPickerOpenChange(false);
  };

  useInput(
    (input, key) => {
      if (pickerOpen) {
        if (key.escape) {
          closePicker();
          return;
        }
        if (key.upArrow) {
          setPickerIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (key.downArrow) {
          setPickerIndex((i) => Math.min(Math.max(0, filteredModels.length - 1), i + 1));
          return;
        }
        if (key.return) {
          const pickedModel = filteredModels[clampedPickerIndex];
          if (pickedModel && selectedRoleName && selectedRole) {
            const defaultVariant: VariantLevel =
              selectedRoleName === "architect" || selectedRoleName === "security"
                ? "max"
                : selectedRole.neverDowngrade
                  ? "high"
                  : selectedRoleName === "research"
                    ? "low"
                    : "medium";
            const next = addTargetToRole(config, selectedRoleName, {
              runner: "opencode",
              model: pickedModel,
              variant: defaultVariant,
            });
            const nextChainLen = next.roles[selectedRoleName]?.chain.length ?? chain.length;
            if (nextChainLen === chain.length) {
              onNotify(`Already in ${selectedRoleName}: ${pickedModel}`);
            } else {
              onUpdateConfig(next, `Added ${pickedModel} to ${selectedRoleName}`);
              setChainIndex(nextChainLen - 1);
            }
          }
          closePicker();
          return;
        }
        if (key.backspace || key.delete) {
          setPickerQuery((q) => q.slice(0, -1));
          setPickerIndex(0);
          return;
        }
        if (!key.ctrl && !key.meta && input && input.length > 0) {
          setPickerQuery((q) => q + input);
          setPickerIndex(0);
        }
        return;
      }

      if (key.leftArrow || input === "h") {
        setFocusPane("roles");
        return;
      }
      if (key.rightArrow || input === "l") {
        setFocusPane("chain");
        return;
      }

      if (key.upArrow || input === "k") {
        if (focusPane === "roles") {
          setRoleIndex((i) => Math.max(0, i - 1));
        } else {
          setChainIndex((i) => Math.max(0, i - 1));
        }
        return;
      }

      if (key.downArrow || input === "j") {
        if (focusPane === "roles") {
          setRoleIndex((i) => Math.min(Math.max(0, roleNames.length - 1), i + 1));
        } else {
          setChainIndex((i) => Math.min(Math.max(0, chain.length - 1), i + 1));
        }
        return;
      }

      if (!selectedRoleName || !selectedRole) return;

      if (input === "[" || input === "u") {
        if (clampedChainIndex > 0) {
          const next = moveChainItem(config, selectedRoleName, clampedChainIndex, -1);
          setChainIndex(clampedChainIndex - 1);
          onUpdateConfig(next, `Moved target up in ${selectedRoleName}`);
        }
        return;
      }

      if (input === "]" || input === "d") {
        if (clampedChainIndex < chain.length - 1) {
          const next = moveChainItem(config, selectedRoleName, clampedChainIndex, 1);
          setChainIndex(clampedChainIndex + 1);
          onUpdateConfig(next, `Moved target down in ${selectedRoleName}`);
        }
        return;
      }

      if (input === "v") {
        const next = cycleTargetVariant(config, selectedRoleName, clampedChainIndex);
        const updatedVariant = next.roles[selectedRoleName]?.chain[clampedChainIndex]?.variant;
        onUpdateConfig(
          next,
          `Variant -> ${updatedVariant ?? "none"} (${selectedRoleName}#${clampedChainIndex + 1})`,
        );
        return;
      }

      if (input === "a") {
        setPickerOpen(true);
        setPickerQuery("");
        setPickerIndex(0);
        onPickerOpenChange(true);
        return;
      }

      if (input === "x") {
        if (!canRemoveTarget(config, selectedRoleName)) {
          onNotify("Cannot remove the last target in a role chain");
          return;
        }
        const removed = chain[clampedChainIndex];
        const next = removeTargetFromRole(config, selectedRoleName, clampedChainIndex);
        setChainIndex((i) => Math.max(0, Math.min(i, (next.roles[selectedRoleName]?.chain.length ?? 1) - 1)));
        onUpdateConfig(
          next,
          `Removed ${removed?.model ?? removed?.runner ?? "target"} from ${selectedRoleName}`,
        );
        return;
      }

      if (input === "o") {
        const next = toggleRoleFlag(config, selectedRoleName, "readOnly");
        const flagVal = Boolean(next.roles[selectedRoleName]?.readOnly);
        onUpdateConfig(next, `${selectedRoleName}: readOnly=${flagVal}`);
        return;
      }

      if (input === "n") {
        const next = toggleRoleFlag(config, selectedRoleName, "neverDowngrade");
        const flagVal = Boolean(next.roles[selectedRoleName]?.neverDowngrade);
        onUpdateConfig(next, `${selectedRoleName}: neverDowngrade=${flagVal}`);
        return;
      }

      if (input === "b") {
        const next = toggleRoleFlag(config, selectedRoleName, "bypassSameModelSkip");
        const flagVal = Boolean(next.roles[selectedRoleName]?.bypassSameModelSkip);
        onUpdateConfig(next, `${selectedRoleName}: bypassSameModelSkip=${flagVal}`);
        return;
      }

      if (input === "f") {
        const next = toggleRoleFlag(config, selectedRoleName, "fallbackOnRefusal");
        const flagVal = Boolean(next.roles[selectedRoleName]?.fallbackOnRefusal);
        onUpdateConfig(next, `${selectedRoleName}: fallbackOnRefusal=${flagVal}`);
      }
    },
    { isActive: active },
  );

  const windowStart = Math.max(
    0,
    Math.min(
      clampedPickerIndex - Math.floor(PICKER_WINDOW / 2),
      Math.max(0, filteredModels.length - PICKER_WINDOW),
    ),
  );
  const visibleModels = filteredModels.slice(windowStart, windowStart + PICKER_WINDOW);

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="row" gap={1}>
        <Box
          flexDirection="column"
          width={32}
          flexShrink={0}
          borderStyle="round"
          borderColor={focusPane === "roles" && !pickerOpen ? "cyan" : "gray"}
          paddingX={1}
        >
          <Text bold color={focusPane === "roles" ? "cyan" : "white"}>
            Roles ({roleNames.length})
          </Text>
          {roleNames.map((name, idx) => {
            const role = config.roles[name]!;
            const isSel = idx === clampedRoleIndex;
            const badges = [
              role.readOnly ? "RO" : null,
              role.neverDowngrade ? "LOCK" : null,
              role.bypassSameModelSkip ? "NOSKIP" : null,
              role.fallbackOnRefusal ? "REFUSAL" : null,
              role.systemPreamble ? "PREAMBLE" : null,
            ]
              .filter(Boolean)
              .join(",");
            return (
              <Text key={name} color={isSel ? "cyan" : undefined} bold={isSel} wrap="truncate-end">
                {isSel ? ">" : " "} {name} ({role.chain.length})
                {badges ? ` [${badges}]` : ""}
              </Text>
            );
          })}
        </Box>

        <Box
          flexDirection="column"
          flexGrow={1}
          borderStyle="round"
          borderColor={focusPane === "chain" && !pickerOpen ? "cyan" : "gray"}
          paddingX={1}
        >
          {selectedRole ? (
            <>
              <Box flexDirection="row" justifyContent="space-between" gap={1}>
                <Text bold color="cyan">
                  {selectedRoleName}
                </Text>
                <Text dimColor wrap="truncate-end">
                  readOnly={String(Boolean(selectedRole.readOnly))} · lock=
                  {String(Boolean(selectedRole.neverDowngrade))} · noSkip=
                  {String(Boolean(selectedRole.bypassSameModelSkip))} · refusal=
                  {String(Boolean(selectedRole.fallbackOnRefusal))}
                  {selectedRole.systemPreamble ? " · [PREAMBLE]" : ""}
                </Text>
              </Box>
              <Text dimColor>{selectedRole.description}</Text>
              <Text> </Text>
              {chain.map((target, idx) => {
                const isSel = idx === clampedChainIndex;
                const entry = quotaState[targetKey(target)];
                const cooling = isCoolingDown(entry, nowMs) && entry;
                const mins = cooling
                  ? Math.max(1, Math.ceil((cooling.cooldownUntil - nowMs) / 60_000))
                  : 0;
                return (
                  <Box
                    key={`${target.runner}-${target.model ?? "default"}-${idx}`}
                    flexDirection="row"
                    justifyContent="space-between"
                    gap={1}
                  >
                    <Text color={isSel ? "cyan" : undefined} bold={isSel} wrap="truncate-end">
                      {isSel ? ">" : " "} #{idx + 1} {target.runner}:
                      {target.model ?? "default"}
                      {target.variant ? `#${target.variant}` : ""}
                      {target.agent ? ` (${target.agent})` : ""}
                    </Text>
                    <Box flexShrink={0}>
                      <Text color={cooling ? "yellow" : "green"}>
                        {cooling ? `[cooldown ~${mins}m]` : "[ready]"}
                      </Text>
                    </Box>
                  </Box>
                );
              })}
            </>
          ) : (
            <Text dimColor>No roles configured.</Text>
          )}
        </Box>
      </Box>

      {pickerOpen ? (
        <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
          <Box flexDirection="row" justifyContent="space-between">
            <Text bold color="yellow">
              Add OpenCode model to {selectedRoleName}
            </Text>
            <Text dimColor>Enter add · Esc cancel</Text>
          </Box>
          <Text>
            Filter: <Text color="cyan">{pickerQuery || "(type to filter...)"}</Text>{" "}
            <Text dimColor>({filteredModels.length} matches)</Text>
          </Text>
          {modelsLoading ? (
            <Text dimColor>Loading models from `opencode models`...</Text>
          ) : modelsError ? (
            <Text color="red">Failed to list OpenCode models: {modelsError}</Text>
          ) : visibleModels.length === 0 ? (
            <Text dimColor>No models match "{pickerQuery}".</Text>
          ) : (
            visibleModels.map((model, i) => {
              const absIdx = windowStart + i;
              const isSel = absIdx === clampedPickerIndex;
              return (
                <Text key={model} color={isSel ? "yellow" : undefined} bold={isSel}>
                  {isSel ? ">" : " "} {model}
                </Text>
              );
            })
          )}
        </Box>
      ) : (
        <Text dimColor>
          Role flags: o readOnly · n lock · b noSkip · f refusal
        </Text>
      )}
    </Box>
  );
}
