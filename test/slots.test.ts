import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countActiveSlotsByPool,
  heartbeatSlot,
  listActiveSlots,
  releaseSlot,
  releaseSlotWithStatus,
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

  test("scopes roleMaxConcurrency per chat while keeping allowedConcurrency global", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-chat-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const lockPath = join(dir, "slots.lock");
      const now = 1_700_000_000_000;

      const a1 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "run_a1",
        chatId: "chat_a",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now,
      });
      expect(a1.acquired).toBe(true);
      expect(a1.activeSlots).toBe(1);
      expect(a1.roleActiveSlots).toBe(1);

      // Same chat hits role cap on the same pool
      const a2 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "run_a2",
        chatId: "chat_a",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 10,
      });
      expect(a2.acquired).toBe(false);
      expect(a2.saturatedBy).toBe("role");
      expect(a2.activeSlots).toBe(1);
      expect(a2.roleActiveSlots).toBe(1);

      // Same chat hits role cap even on a different pool
      const a2OtherPool = tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        role: "research",
        runId: "run_a2_other",
        chatId: "chat_a",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 15,
      });
      expect(a2OtherPool.acquired).toBe(false);
      expect(a2OtherPool.saturatedBy).toBe("role");

      // Different chat can still acquire a research slot on the same pool
      const b1 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "run_b1",
        chatId: "chat_b",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 20,
      });
      expect(b1.acquired).toBe(true);
      expect(b1.activeSlots).toBe(2);
      expect(b1.roleActiveSlots).toBe(1);

      // Global pool cap still blocks a third chat across chats
      const c1 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "run_c1",
        chatId: "chat_c",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 30,
      });
      expect(c1.acquired).toBe(false);
      expect(c1.saturatedBy).toBe("pool");
      expect(c1.activeSlots).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps roleMaxConcurrency global when chatId is omitted", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-global-role-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const lockPath = join(dir, "slots.lock");
      const now = 1_700_000_000_000;

      const s1 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "run_1",
        allowedConcurrency: 3,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now,
      });
      expect(s1.acquired).toBe(true);

      const s2 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "run_2",
        allowedConcurrency: 3,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 10,
      });
      expect(s2.acquired).toBe(false);
      expect(s2.saturatedBy).toBe("role");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists reaped stale leases on both role and pool saturation", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-reap-sat-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const lockPath = join(dir, "slots.lock");
      const now = 1_700_000_000_000;

      // Seed one dead-PID lease and one live lease
      tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        role: "coder_routine",
        runId: "run_dead",
        allowedConcurrency: 5,
        slotsPath,
        lockPath,
        nowMs: now,
        pid: 999_991,
        checkPid: () => true,
      });
      tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "run_live",
        chatId: "chat_a",
        allowedConcurrency: 5,
        slotsPath,
        lockPath,
        nowMs: now + 10,
        pid: process.pid,
        checkPid: () => true,
      });

      const roleSat = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "run_blocked_role",
        chatId: "chat_a",
        allowedConcurrency: 5,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 20,
        checkPid: (p) => p === process.pid,
      });
      expect(roleSat.acquired).toBe(false);
      expect(roleSat.saturatedBy).toBe("role");
      const afterRoleSat = JSON.parse(readFileSync(slotsPath, "utf8")) as { leases: Array<{ runId: string }> };
      expect(afterRoleSat.leases.map((l) => l.runId)).toEqual(["run_live"]);

      // Seed another dead-PID lease and hit pool saturation
      tryAcquireSlot({
        poolId: "antigravity:gemini",
        runner: "antigravity",
        role: "coder_routine",
        runId: "run_dead_2",
        allowedConcurrency: 5,
        slotsPath,
        lockPath,
        nowMs: now + 30,
        pid: 999_992,
        checkPid: () => true,
      });
      const poolSat = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "coder_routine",
        runId: "run_blocked_pool",
        chatId: "chat_b",
        allowedConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 40,
        checkPid: (p) => p === process.pid,
      });
      expect(poolSat.acquired).toBe(false);
      expect(poolSat.saturatedBy).toBe("pool");
      const afterPoolSat = JSON.parse(readFileSync(slotsPath, "utf8")) as { leases: Array<{ runId: string }> };
      expect(afterPoolSat.leases.map((l) => l.runId)).toEqual(["run_live"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reclaims a fresh lockfile whose owner PID is dead", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-deadlock-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const lockPath = join(dir, "slots.lock");
      // Pick an almost-certainly dead PID
      writeFileSync(lockPath, "999999:deadbeef0102\n", "utf8");

      const res = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        runId: "run_after_dead_lock",
        allowedConcurrency: 2,
        slotsPath,
        lockPath,
      });
      expect(res.acquired).toBe(true);
      expect(existsSync(`${lockPath}.reap`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("existing fresh .reap lock prevents unlinking slots.lock", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-reap-guard-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const lockPath = join(dir, "slots.lock");
      const reapLockPath = `${lockPath}.reap`;
      const deadContent = "999999:deadbeef0102\n";
      writeFileSync(lockPath, deadContent, "utf8");
      writeFileSync(reapLockPath, `${process.pid}:cafebabe0001\n`, "utf8");

      const res = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        runId: "run_blocked_by_reap",
        allowedConcurrency: 2,
        slotsPath,
        lockPath,
      });
      expect(res.acquired).toBe(false);
      expect(res.saturatedBy).toBe("lock");
      expect(existsSync(lockPath)).toBe(true);
      expect(readFileSync(lockPath, "utf8")).toBe(deadContent);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scopes mixed chatId and anonymous role acquisitions symmetrically", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-mixed-scope-"));
    try {
      const now = 1_700_000_000_000;

      // Order 1: [chat_a, undefined]
      const slotsPath1 = join(dir, "slots-1.json");
      const lockPath1 = join(dir, "slots-1.lock");
      const a1 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        chatId: "chat_a",
        runId: "order1_chat",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath: slotsPath1,
        lockPath: lockPath1,
        nowMs: now,
      });
      const anon1 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "order1_anon",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath: slotsPath1,
        lockPath: lockPath1,
        nowMs: now + 10,
      });
      const third1 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        chatId: "chat_b",
        runId: "order1_pool_cap",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath: slotsPath1,
        lockPath: lockPath1,
        nowMs: now + 20,
      });
      expect(a1.acquired).toBe(true);
      expect(anon1.acquired).toBe(true);
      expect(third1.acquired).toBe(false);
      expect(third1.saturatedBy).toBe("pool");

      // Order 2: [undefined, chat_a]
      const slotsPath2 = join(dir, "slots-2.json");
      const lockPath2 = join(dir, "slots-2.lock");
      const anon2 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        runId: "order2_anon",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath: slotsPath2,
        lockPath: lockPath2,
        nowMs: now,
      });
      const a2 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        chatId: "chat_a",
        runId: "order2_chat",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath: slotsPath2,
        lockPath: lockPath2,
        nowMs: now + 10,
      });
      const third2 = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        chatId: "chat_b",
        runId: "order2_pool_cap",
        allowedConcurrency: 2,
        roleMaxConcurrency: 1,
        slotsPath: slotsPath2,
        lockPath: lockPath2,
        nowMs: now + 20,
      });
      expect(anon2.acquired).toBe(true);
      expect(a2.acquired).toBe(true);
      expect(third2.acquired).toBe(false);
      expect(third2.saturatedBy).toBe("pool");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prioritizes role saturation over pool saturation when both are full, while respecting allowedConcurrency <= 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-priority-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const lockPath = join(dir, "slots.lock");
      const now = 1_700_000_000_000;

      const first = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        chatId: "chat_a",
        runId: "run_1",
        allowedConcurrency: 1,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now,
      });
      expect(first.acquired).toBe(true);

      const bothFull = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        chatId: "chat_a",
        runId: "run_2",
        allowedConcurrency: 1,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 10,
      });
      expect(bothFull.acquired).toBe(false);
      expect(bothFull.saturatedBy).toBe("role");

      const poolUnavailable = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        role: "research",
        chatId: "chat_a",
        runId: "run_3",
        allowedConcurrency: 0,
        roleMaxConcurrency: 1,
        slotsPath,
        lockPath,
        nowMs: now + 20,
      });
      expect(poolUnavailable.acquired).toBe(false);
      expect(poolUnavailable.saturatedBy).toBe("pool");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("releaseSlotWithStatus returns released, absent, and contended", () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-mesh-slots-release-status-"));
    try {
      const slotsPath = join(dir, "slots.json");
      const lockPath = join(dir, "slots.lock");
      const now = 1_700_000_000_000;

      const acquired = tryAcquireSlot({
        poolId: "opencode:go",
        runner: "opencode",
        runId: "run_rel",
        allowedConcurrency: 2,
        slotsPath,
        lockPath,
        nowMs: now,
      });
      expect(acquired.acquired).toBe(true);
      const slotId = acquired.lease!.slotId;

      expect(releaseSlotWithStatus(slotId, { slotsPath, lockPath, nowMs: now + 10 })).toBe(
        "released",
      );
      expect(releaseSlotWithStatus(slotId, { slotsPath, lockPath, nowMs: now + 20 })).toBe(
        "absent",
      );

      // Simulate contention with a live-PID fresh lockfile
      writeFileSync(lockPath, `${process.pid}:deadbeef0102\n`, "utf8");
      expect(releaseSlotWithStatus(slotId, { slotsPath, lockPath, nowMs: now + 30 })).toBe(
        "contended",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
