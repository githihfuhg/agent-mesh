import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countActiveSlotsByPool,
  heartbeatSlot,
  listActiveSlots,
  releaseSlot,
  SLOT_HEARTBEAT_TTL_MS,
  tryAcquireSlot,
} from "../src/slots.ts";

describe("cross-process slot coordinator", () => {
  test("acquires up to allowedConcurrency, rejects overflow, and releases cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const lockPath = join(dir, "slots.lock");
      const now = 1_700_000_000_000;

      const s1 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        model: "gemini-4-neon-high",
        runId: "run_1",
        allowedConcurrency: 2,
        slotsPath,
        lockPath,
        nowMs: now,
      });
      expect(s1.acquired).toBe(true);
      expect(s1.activeSlots).toBe(1);

      const s2 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        model: "gemini-4-neon-high",
        runId: "run_2",
        allowedConcurrency: 2,
        slotsPath,
        lockPath,
        nowMs: now + 100,
      });
      expect(s2.acquired).toBe(true);
      expect(s2.activeSlots).toBe(2);

      // 3rd slot rejected
      const s3 = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        model: "gemini-4-neon-high",
        runId: "run_3",
        allowedConcurrency: 2,
        slotsPath,
        lockPath,
        nowMs: now + 200,
      });
      expect(s3.acquired).toBe(false);
      expect(s3.activeSlots).toBe(2);

      // Independent pool still acquires
      const oc = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        model: "opencode-go/deepseek-v4.1-flash",
        runId: "run_4",
        allowedConcurrency: 10,
        slotsPath,
        lockPath,
        nowMs: now + 250,
      });
      expect(oc.acquired).toBe(true);

      expect(countActiveSlotsByPool({ slotsPath, nowMs: now + 300 })).toEqual({
        "antigravity:gemini": 2,
        "opencode:go": 1,
      });

      // Release s1 -> s3 can acquire
      expect(releaseSlot(s1.lease!.slotId, { slotsPath, lockPath, nowMs: now + 400 })).toBe(true);
      const s3Retry = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        model: "gemini-4-neon-high",
        runId: "run_3",
        allowedConcurrency: 2,
        slotsPath,
        lockPath,
        nowMs: now + 500,
      });
      expect(s3Retry.acquired).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reaps stale leases from dead PIDs and expired heartbeats", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-stale-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const lockPath = join(dir, "slots.lock");
      const now = 1_700_000_000_000;

      // Dead PID lease
      const dead = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "run_dead",
        allowedConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now,
        pid: 999_991,
        checkPid: () => true,
      });
      expect(dead.acquired).toBe(true);

      // Reaped when PID is reported dead
      const liveAfterDead = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        runId: "run_live",
        allowedConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 5_000,
        checkPid: (p) => p === process.pid,
      });
      expect(liveAfterDead.acquired).toBe(true);
      expect(liveAfterDead.activeSlots).toBe(1);

      // Heartbeat keeps lease alive
      expect(
        heartbeatSlot(liveAfterDead.lease!.slotId, {
          slotsPath,
          lockPath,
          nowMs: now + 60_000,
        }),
      ).toBe(true);
      expect(listActiveSlots({ slotsPath, nowMs: now + 60_000 + SLOT_HEARTBEAT_TTL_MS - 1 }).length).toBe(1);

      // Expired heartbeat is reaped
      expect(listActiveSlots({ slotsPath, nowMs: now + 60_000 + SLOT_HEARTBEAT_TTL_MS + 1 }).length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
