import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { ledgerPath } from "./paths.ts";
import type { LedgerRow } from "./types.ts";

export async function appendLedger(row: LedgerRow, filePath: string = ledgerPath()): Promise<void> {
  try {
    await mkdir(dirname(filePath), { recursive: true });
    await appendFile(filePath, `${JSON.stringify(row)}\n`, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[agent-mesh] failed to append ledger: ${message}`);
  }
}
