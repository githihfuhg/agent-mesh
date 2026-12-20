import { Box, Text } from "ink";
import { normalizeRunUsage, type LedgerSummary } from "../ledger.ts";
import { computeOutputSpeed, formatOutputSpeed } from "../speed.ts";

interface LedgerTabProps {
  summary: LedgerSummary;
  ledgerFile: string;
}

function formatTime(iso: string): string {
  const idx = iso.indexOf("T");
  return idx !== -1 ? iso.slice(idx + 1, idx + 9) : iso.slice(0, 8);
}

export function LedgerTab({ summary, ledgerFile }: LedgerTabProps) {
  const roleEntries = Object.entries(summary.byRole);

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}>
        <Box flexDirection="row" justifyContent="space-between">
          <Text bold color="cyan">
            Ledger Summary
          </Text>
          <Text dimColor>{ledgerFile}</Text>
        </Box>
        <Box flexDirection="row" gap={3}>
          <Text>
            Runs: <Text bold>{summary.totalRuns}</Text>
          </Text>
          <Text color="green">
            OK: <Text bold>{summary.successCount}</Text>
          </Text>
          <Text color={summary.failCount > 0 ? "red" : undefined}>
            Fail: <Text bold>{summary.failCount}</Text>
          </Text>
          <Text color={summary.fallbackCount > 0 ? "yellow" : undefined}>
            Fallbacks: <Text bold>{summary.fallbackCount}</Text>
          </Text>
          <Text color={summary.rateLimitedCount > 0 ? "yellow" : undefined}>
            429s: <Text bold>{summary.rateLimitedCount}</Text>
          </Text>
          <Text>
            Tokens: <Text bold>{summary.totalInputTokens.toLocaleString()}</Text> in /{" "}
            <Text bold>{summary.totalOutputTokens.toLocaleString()}</Text> out
          </Text>
          <Text>
            Cost: <Text bold>${summary.totalCostUsd.toFixed(4)}</Text>
          </Text>
        </Box>
      </Box>

      {roleEntries.length > 0 ? (
        <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}>
          <Text bold color="cyan">
            By Role
          </Text>
          {roleEntries.map(([role, stats]) => (
            <Text key={role}>
              {role.padEnd(16)} runs={stats.runs} · ok={stats.ok} · fallbacks={stats.fallbacks} · avg=
              {stats.avgDurationMs}ms
            </Text>
          ))}
        </Box>
      ) : null}

      <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}>
        <Text bold color="cyan">
          Recent Runs ({summary.recent.length})
        </Text>
        {summary.recent.length === 0 ? (
          <Text dimColor>No ledger entries yet. Run `mesh_research` or `mesh_delegate` to record runs.</Text>
        ) : (
          summary.recent.slice(0, 12).map((row, idx) => {
            const norm = normalizeRunUsage(row.usage, row.runner);
            const speed = computeOutputSpeed(
              { outputTokens: norm.outputTokens, generationMs: row.usage?.generationMs },
              row.durationMs,
            );
            return (
              <Box key={`${row.ts}-${idx}`} flexDirection="row" gap={1}>
                <Text dimColor>{formatTime(row.ts)}</Text>
                <Text color={row.ok ? "green" : row.rateLimited ? "yellow" : "red"}>
                  {row.ok ? "OK  " : row.rateLimited ? "429 " : "FAIL"}
                </Text>
                <Text>
                  {row.op}:{row.role}
                </Text>
                <Text color="cyan">
                  {row.runner}:{row.model ?? "default"}
                  {row.variant ? `#${row.variant}` : ""}
                </Text>
                <Text dimColor>
                  {row.durationMs}ms
                  {speed ? ` ${formatOutputSpeed(speed)}` : ""}
                </Text>
                {row.fallbackUsed ? <Text color="yellow">[FB]</Text> : null}
              </Box>
            );
          })
        )}
      </Box>
    </Box>
  );
}
