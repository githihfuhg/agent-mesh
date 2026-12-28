import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { slotsLockPath, slotsStatePath } from "./paths.ts";
import type { QuotaPoolId, RunnerKind, SlotLease } from "./types.ts";

export const SLOT_HEARTBEAT_TTL_MS = 90_000;
const STALE_LOCK_MS = 5_000;
const LOCK_WAIT_MAX_MS = 500;

interface SlotsFileData {
  leases: SlotLease[];
  updatedAt: string;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 4_194_304) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    return true;
  }
}

export function reapStaleLeases(
  leases: SlotLease[],
  nowMs: number = Date.now(),
  checkPid: (pid: number) => boolean = isPidAlive,
): SlotLease[] {
  return leases.filter((lease) => {
    if (!lease || typeof lease.slotId !== "string") return false;
    if (nowMs - lease.heartbeatAt > SLOT_HEARTBEAT_TTL_MS) return false;
    if (lease.pid !== process.pid && !checkPid(lease.pid)) return false;
    return true;
  });
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // Short bounded spin for lockfile contention (<15ms).
  }
}

function withSlotLock<T>(
  lockPath: string,
  fn: () => T,
  onTimeout: () => T,
): T {
  mkdirSync(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MAX_MS;
  const token = `${process.pid}:${randomBytes(6).toString("hex")}`;
  let fd: number | null = null;

  const reapLockPath = `${lockPath}.reap`;
  while (Date.now() <= deadline) {
    try {
      fd = openSync(lockPath, "wx");
      writeFileSync(fd, `${token}\n`, "utf8");
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw err;
      try {
        const st = statSync(lockPath);
        const content = readFileSync(lockPath, "utf8").trim();
        const match = /^(\d+):([0-9a-f]+)$/.exec(content);
        const lockPid = match ? Number.parseInt(match[1]!, 10) : Number.NaN;
        const hasValidParsedPid =
          Number.isInteger(lockPid) && lockPid > 0 && lockPid <= 4_194_304;
        const hasValidLiveOwner = hasValidParsedPid && isPidAlive(lockPid);
        const ageMs = Date.now() - st.mtimeMs;
        const staleByDeadPid = hasValidParsedPid && lockPid !== process.pid && !hasValidLiveOwner;
        const staleByAge =
          ageMs > STALE_LOCK_MS && (!hasValidLiveOwner || ageMs > STALE_LOCK_MS * 4);
        if (staleByAge || staleByDeadPid) {
          let reapFd: number | null = null;
          try {
            reapFd = openSync(reapLockPath, "wx");
            writeFileSync(reapFd, `${token}\n`, "utf8");
          } catch (reapErr) {
            const reapCode = (reapErr as NodeJS.ErrnoException)?.code;
            if (reapCode === "EEXIST") {
              try {
                const reapSt = statSync(reapLockPath);
                if (Date.now() - reapSt.mtimeMs > STALE_LOCK_MS) {
                  unlinkSync(reapLockPath);
                }
              } catch {
                // Ignore if .reap disappeared.
              }
            }
            // Do not unlink slots.lock when .reap already exists; fall through to sleep and retry.
          }
          if (reapFd !== null) {
            let unlinked = false;
            try {
              const latestSt = statSync(lockPath);
              const latestContent = readFileSync(lockPath, "utf8").trim();
              const sameContent = latestContent === content;
              const sameMtime = !staleByAge || latestSt.mtimeMs === st.mtimeMs;
              if (sameContent && sameMtime) {
                unlinkSync(lockPath);
                unlinked = true;
              }
            } catch (verifyErr) {
              if ((verifyErr as NodeJS.ErrnoException)?.code === "ENOENT") {
                unlinked = true;
              }
            } finally {
              try {
                closeSync(reapFd);
              } catch {
                // Ignore close error.
              }
              try {
                unlinkSync(reapLockPath);
              } catch {
                // Ignore if already removed.
              }
            }
            if (unlinked) {
              continue;
            }
          }
        }
      } catch (inspectErr) {
        if ((inspectErr as NodeJS.ErrnoException)?.code === "ENOENT") {
          continue;
        }
      }
      sleepSync(5 + Math.floor(Math.random() * 10));
    }
  }

  if (fd === null) {
    return onTimeout();
  }

  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error.
    }
    try {
      // Only unlink if the lockfile still belongs to this acquisition.
      const current = readFileSync(lockPath, "utf8").trim();
      if (current === token) {
        unlinkSync(lockPath);
      }
    } catch {
      // Lock already removed or replaced.
    }
  }
}

function readSlotsRaw(filePath: string): SlotLease[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<SlotsFileData>;
    if (!parsed || !Array.isArray(parsed.leases)) return [];
    return parsed.leases;
  } catch {
    return [];
  }
}

function writeSlotsAtomic(filePath: string, leases: SlotLease[], nowMs: number): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  const payload: SlotsFileData = {
    leases,
    updatedAt: new Date(nowMs).toISOString(),
  };
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tmpPath, filePath);
}

export interface AcquireSlotOptions {
  poolId: QuotaPoolId;
  runner: RunnerKind;
  model?: string;
  role?: string;
  runId: string;
  chatId?: string;
  allowedConcurrency: number;
  roleMaxConcurrency?: number;
  slotsPath?: string;
  lockPath?: string;
  nowMs?: number;
  pid?: number;
  checkPid?: (pid: number) => boolean;
}

export interface AcquireSlotResult {
  acquired: boolean;
  lease?: SlotLease;
  activeSlots: number;
  roleActiveSlots: number;
  saturatedBy?: "pool" | "role" | "lock";
  reason?: string;
}

export function tryAcquireSlot(opts: AcquireSlotOptions): AcquireSlotResult {
  const filePath = opts.slotsPath ?? slotsStatePath();
  const lockPath = opts.lockPath ?? slotsLockPath();
  const nowMs = opts.nowMs ?? Date.now();
  const pid = opts.pid ?? process.pid;

  return withSlotLock<AcquireSlotResult>(
    lockPath,
    () => {
      const raw = readSlotsRaw(filePath);
      const active = reapStaleLeases(raw, nowMs, opts.checkPid);
      const poolCount = active.filter((l) => l.poolId === opts.poolId).length;
      const reqScope = opts.chatId ?? "";
      const roleCount = opts.role
        ? active.filter((l) => l.role === opts.role && (l.chatId ?? "") === reqScope).length
        : 0;

      if (opts.allowedConcurrency <= 0) {
        if (active.length !== raw.length) {
          writeSlotsAtomic(filePath, active, nowMs);
        }
        return {
          acquired: false,
          activeSlots: poolCount,
          roleActiveSlots: roleCount,
          saturatedBy: "pool",
          reason: `pool ${opts.poolId} saturated (${poolCount}/${opts.allowedConcurrency} slots)`,
        };
      }

      if (opts.roleMaxConcurrency && opts.role && roleCount >= opts.roleMaxConcurrency) {
        if (active.length !== raw.length) {
          writeSlotsAtomic(filePath, active, nowMs);
        }
        return {
          acquired: false,
          activeSlots: poolCount,
          roleActiveSlots: roleCount,
          saturatedBy: "role",
          reason: `role ${opts.role} saturated (${roleCount}/${opts.roleMaxConcurrency} slots)`,
        };
      }

      if (poolCount >= opts.allowedConcurrency) {
        if (active.length !== raw.length) {
          writeSlotsAtomic(filePath, active, nowMs);
        }
        return {
          acquired: false,
          activeSlots: poolCount,
          roleActiveSlots: roleCount,
          saturatedBy: "pool",
          reason: `pool ${opts.poolId} saturated (${poolCount}/${opts.allowedConcurrency} slots)`,
        };
      }

      const lease: SlotLease = {
        slotId: `slot_${nowMs.toString(36)}_${randomBytes(4).toString("hex")}`,
        runId: opts.runId,
        poolId: opts.poolId,
        runner: opts.runner,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.role ? { role: opts.role } : {}),
        pid,
        ...(opts.chatId ? { chatId: opts.chatId } : {}),
        acquiredAt: nowMs,
        heartbeatAt: nowMs,
      };
      active.push(lease);
      writeSlotsAtomic(filePath, active, nowMs);
      return {
        acquired: true,
        lease,
        activeSlots: poolCount + 1,
        roleActiveSlots: roleCount + (opts.role ? 1 : 0),
      };
    },
    () => ({
      acquired: false,
      activeSlots: opts.allowedConcurrency,
      roleActiveSlots: 0,
      saturatedBy: "lock",
      reason: `slot lock contention on ${opts.poolId}`,
    }),
  );
}

export function heartbeatSlot(
  slotId: string,
  opts?: { slotsPath?: string; lockPath?: string; nowMs?: number; checkPid?: (pid: number) => boolean },
): boolean {
  const filePath = opts?.slotsPath ?? slotsStatePath();
  const lockPath = opts?.lockPath ?? slotsLockPath();
  const nowMs = opts?.nowMs ?? Date.now();

  return withSlotLock(
    lockPath,
    () => {
      const active = reapStaleLeases(readSlotsRaw(filePath), nowMs, opts?.checkPid);
      const target = active.find((l) => l.slotId === slotId);
      if (!target) return false;
      target.heartbeatAt = nowMs;
      writeSlotsAtomic(filePath, active, nowMs);
      return true;
    },
    () => false,
  );
}

export type ReleaseSlotStatus = "released" | "absent" | "contended";

export function releaseSlotWithStatus(
  slotId: string,
  opts?: { slotsPath?: string; lockPath?: string; nowMs?: number; checkPid?: (pid: number) => boolean },
): ReleaseSlotStatus {
  const filePath = opts?.slotsPath ?? slotsStatePath();
  const lockPath = opts?.lockPath ?? slotsLockPath();
  const nowMs = opts?.nowMs ?? Date.now();

  return withSlotLock<ReleaseSlotStatus>(
    lockPath,
    () => {
      const raw = readSlotsRaw(filePath);
      const active = reapStaleLeases(raw, nowMs, opts?.checkPid);
      const next = active.filter((l) => l.slotId !== slotId);
      const removed = next.length !== active.length;
      if (removed || active.length !== raw.length) {
        writeSlotsAtomic(filePath, next, nowMs);
      }
      return removed ? "released" : "absent";
    },
    () => "contended",
  );
}

export function releaseSlot(
  slotId: string,
  opts?: { slotsPath?: string; lockPath?: string; nowMs?: number; checkPid?: (pid: number) => boolean },
): boolean {
  return releaseSlotWithStatus(slotId, opts) === "released";
}

export function listActiveSlots(opts?: {
  slotsPath?: string;
  nowMs?: number;
  checkPid?: (pid: number) => boolean;
}): SlotLease[] {
  const filePath = opts?.slotsPath ?? slotsStatePath();
  const nowMs = opts?.nowMs ?? Date.now();
  return reapStaleLeases(readSlotsRaw(filePath), nowMs, opts?.checkPid);
}

export function countActiveSlotsByPool(opts?: {
  slotsPath?: string;
  nowMs?: number;
  checkPid?: (pid: number) => boolean;
}): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const lease of listActiveSlots(opts)) {
    counts[lease.poolId] = (counts[lease.poolId] ?? 0) + 1;
  }
  return counts;
}
