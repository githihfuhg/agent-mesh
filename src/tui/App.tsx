import { Box, Text, useApp, useInput } from "ink";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { syncOpenCodeNativeSetup } from "../opencode-sync.ts";
import { refreshQuotaBudget } from "../quota-monitor.ts";
import { useEffect, useRef, useState } from "react";
import { loadProfiles, saveProfiles } from "../config.ts";
import { readLedger, summarizeLedger, type LedgerSummary } from "../ledger.ts";
import { ledgerPath, profilesPath, quotaStatePath } from "../paths.ts";
import { clearAllCooldowns, clearCooldown, loadQuotaState } from "../quota.ts";
import { listOpenCodeModels } from "../runners/opencode.ts";
import type { ProfilesConfig, QuotaEntry } from "../types.ts";
import { LedgerTab } from "./LedgerTab.tsx";
import { QuotaTab } from "./QuotaTab.tsx";
import { RolesTab } from "./RolesTab.tsx";

type TabId = "roles" | "quota" | "ledger";

const TABS: ReadonlyArray<{ id: TabId; label: string; key: string }> = [
  { id: "roles", label: "Roles & Models", key: "1" },
  { id: "quota", label: "Quota & Cooldowns", key: "2" },
  { id: "ledger", label: "Ledger & Stats", key: "3" },
];

export function App() {
  const { exit } = useApp();

  const [initialLoaded] = useState(() => loadProfiles());
  const [config, setConfig] = useState<ProfilesConfig>(initialLoaded.config);
  const [profilesSource, setProfilesSource] = useState<string>(initialLoaded.source);
  const [activeTab, setActiveTab] = useState<TabId>("roles");
  const [pickerOpen, setPickerOpen] = useState(false);

  const [quotaState, setQuotaState] = useState<Record<string, QuotaEntry>>(() => loadQuotaState());
  const [ledgerSummary, setLedgerSummary] = useState<LedgerSummary>(() =>
    summarizeLedger(readLedger()),
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState<string | undefined>();

  const [toast, setToast] = useState<string>("");
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToast("");
    }, 3000);
  };

  useEffect(() => {
    let cancelled = false;
    void listOpenCodeModels().then((res) => {
      if (cancelled) return;
      setModelsLoading(false);
      if (res.ok) {
        setAvailableModels(res.models);
        setModelsError(undefined);
      } else {
        setModelsError(res.error ?? "Failed to list OpenCode models");
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const interval = setInterval(() => {
      setNowMs(Date.now());
      setQuotaState(loadQuotaState());
      setLedgerSummary(summarizeLedger(readLedger()));
      if (!pickerOpen) {
        try {
          const fresh = loadProfiles();
          setConfig((prev) =>
            JSON.stringify(prev) === JSON.stringify(fresh.config) ? prev : fresh.config,
          );
          setProfilesSource(fresh.source);
        } catch {
          // Ignore transient partial writes while polling.
        }
      }
    }, 2500);
    return () => {
      clearInterval(interval);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [pickerOpen]);

  useInput((input, key) => {
    if (pickerOpen) return;

    if (input === "q") {
      exit();
      return;
    }
    if (input === "1") {
      setActiveTab("roles");
      return;
    }
    if (input === "2") {
      setActiveTab("quota");
      return;
    }
    if (input === "3") {
      setActiveTab("ledger");
      return;
    }
    if (key.tab) {
      setActiveTab((cur) => {
        const idx = TABS.findIndex((t) => t.id === cur);
        return TABS[(idx + 1) % TABS.length]!.id;
      });
    }
  });

  const handleUpdateConfig = (next: ProfilesConfig, message: string) => {
    try {
      const savedTo = saveProfiles(next);
      setConfig(next);
      setProfilesSource(savedTo);
      void refreshQuotaBudget({ force: true, config: next }).catch(() => {});
      if (existsSync(join(homedir(), ".config", "opencode"))) {
        try {
          syncOpenCodeNativeSetup(next, { mergeConfig: false });
        } catch {
          showToast("Profile saved, OpenCode sync failed");
          return;
        }
      }
      showToast(`Saved: ${message}`);
    } catch (error) {
      showToast(`Save error: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const handleClearOne = (key: string) => {
    const cleared = clearCooldown(key);
    setQuotaState(loadQuotaState());
    showToast(cleared ? `Cleared cooldown for ${key}` : `Entry not found: ${key}`);
  };

  const handleClearAll = () => {
    const count = clearAllCooldowns();
    setQuotaState(loadQuotaState());
    showToast(count > 0 ? `Cleared ${count} cooldown(s)` : "No active cooldowns to clear");
  };

  const isExampleSource = profilesSource !== profilesPath();

  const helpLine =
    activeTab === "roles"
      ? pickerOpen
        ? "Type filter · ↑/↓ select · Enter add · Esc cancel"
        : "←/→ pane · ↑/↓ select · [/] priority · v variant · a add model · x remove · o readOnly · n lock · 1-3 tabs · q quit"
      : activeTab === "quota"
        ? "↑/↓ select · r clear selected · R clear all · 1-3 tabs · q quit"
        : "Auto-refreshes every 2.5s · 1-3 tabs · Tab next · q quit";

  return (
    <Box flexDirection="column" padding={1} gap={1}>
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold color="cyan">
            agent-mesh
          </Text>
          <Text dimColor wrap="truncate-middle">
            {isExampleSource ? `example -> ${profilesPath()}` : profilesSource}
          </Text>
        </Box>
        <Box flexDirection="row" gap={1}>
          {TABS.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <Text
                key={tab.id}
                bold={selected}
                color={selected ? "black" : "gray"}
                backgroundColor={selected ? "cyan" : undefined}
              >
                {` [${tab.key}] ${tab.label} `}
              </Text>
            );
          })}
        </Box>
      </Box>

      {activeTab === "roles" ? (
        <RolesTab
          active={activeTab === "roles"}
          config={config}
          quotaState={quotaState}
          nowMs={nowMs}
          availableModels={availableModels}
          modelsLoading={modelsLoading}
          modelsError={modelsError}
          onUpdateConfig={handleUpdateConfig}
          onNotify={showToast}
          onPickerOpenChange={setPickerOpen}
        />
      ) : null}

      {activeTab === "quota" ? (
        <QuotaTab
          active={activeTab === "quota"}
          quotaState={quotaState}
          quotaFile={quotaStatePath()}
          nowMs={nowMs}
          onClearOne={handleClearOne}
          onClearAll={handleClearAll}
        />
      ) : null}

      {activeTab === "ledger" ? (
        <LedgerTab summary={ledgerSummary} ledgerFile={ledgerPath()} />
      ) : null}

      <Box flexDirection="row" justifyContent="space-between">
        <Text dimColor>{helpLine}</Text>
        {toast ? <Text color="green">{toast}</Text> : null}
      </Box>
    </Box>
  );
}
