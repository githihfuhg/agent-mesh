export const DEFAULT_MCP_START_WAIT_MS = 1_500;
export const DEFAULT_MCP_WAIT_WINDOW_MS = 8_000;
export const MAX_MCP_WAIT_WINDOW_MS = 15_000;
const WAIT_ANY_COALESCE_MS = 25;
const MAX_SETTLED_JOBS = 100;
const SETTLED_JOB_TTL_MS = 30 * 60_000;

export interface McpToolResponse {
  [key: string]: unknown;
  isError?: boolean;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
}

export interface ManagedMcpJob {
  runId: string;
  op: "research" | "delegate";
  role: string;
  chatId?: string;
  startedAtMs: number;
  promise: Promise<McpToolResponse>;
  settled?: McpToolResponse;
  settledAtMs?: number;
}

export class McpJobRegistry {
  private readonly jobs = new Map<string, ManagedMcpJob>();
  private readonly listeners = new Map<string, Set<() => void>>();

  private addListener(runId: string, listener: () => void): void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(listener);
  }

  private removeListener(runId: string, listener: () => void): void {
    const set = this.listeners.get(runId);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) {
      this.listeners.delete(runId);
    }
  }

  start(opts: {
    runId: string;
    op: "research" | "delegate";
    role: string;
    chatId?: string;
    execute: () => Promise<McpToolResponse>;
  }): ManagedMcpJob {
    this.pruneSettled();
    const startedAtMs = Date.now();
    const job: ManagedMcpJob = {
      runId: opts.runId,
      op: opts.op,
      role: opts.role,
      ...(opts.chatId ? { chatId: opts.chatId } : {}),
      startedAtMs,
      promise: Promise.resolve({ content: [] }),
    };

    job.promise = Promise.resolve()
      .then(() => opts.execute())
      .catch(
        (error): McpToolResponse => ({
          isError: true,
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error),
            },
          ],
          structuredContent: {
            status: "failed",
            runId: opts.runId,
            ...(opts.chatId ? { chatId: opts.chatId } : {}),
            ok: false,
            role: opts.role,
            error: error instanceof Error ? error.message : String(error),
          },
        }),
      )
      .then((response) => {
        job.settled = response;
        job.settledAtMs = Date.now();
        const jobListeners = this.listeners.get(opts.runId);
        if (jobListeners) {
          this.listeners.delete(opts.runId);
          for (const listener of Array.from(jobListeners)) {
            try {
              listener();
            } catch {
              // Ignore listener errors.
            }
          }
          jobListeners.clear();
        }
        return response;
      });

    this.jobs.set(opts.runId, job);
    return job;
  }

  get(runId: string): ManagedMcpJob | undefined {
    return this.jobs.get(runId);
  }

  canAccess(job: ManagedMcpJob, callerChatId: string | undefined): boolean {
    if (job.chatId) {
      return callerChatId === job.chatId;
    }
    return !callerChatId;
  }

  async wait(
    runId: string,
    opts?: {
      waitMs?: number;
      maxWaitMs?: number;
      signal?: AbortSignal;
      onProgressTick?: (elapsedMs: number) => void;
      progressIntervalMs?: number;
    },
  ): Promise<
    | { done: true; response: McpToolResponse }
    | { done: false; job: ManagedMcpJob; elapsedMs: number }
    | null
  > {
    const job = this.jobs.get(runId);
    if (!job) return null;
    if (job.settled !== undefined) {
      return { done: true, response: job.settled };
    }

    if (opts?.signal?.aborted) {
      return { done: false, job, elapsedMs: Math.max(0, Date.now() - job.startedAtMs) };
    }

    const effectiveMaxWaitMs = Math.max(0, opts?.maxWaitMs ?? MAX_MCP_WAIT_WINDOW_MS);
    const waitMs = Math.max(
      0,
      Math.min(opts?.waitMs ?? DEFAULT_MCP_WAIT_WINDOW_MS, effectiveMaxWaitMs),
    );
    if (waitMs === 0) {
      return { done: false, job, elapsedMs: Math.max(0, Date.now() - job.startedAtMs) };
    }

    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    let onAbort: (() => void) | null = null;
    let onSettle: (() => void) | null = null;

    try {
      if (opts?.onProgressTick) {
        const intervalMs = Math.max(1_000, opts.progressIntervalMs ?? 15_000);
        progressTimer = setInterval(() => {
          opts.onProgressTick?.(Math.max(0, Date.now() - job.startedAtMs));
        }, intervalMs);
      }

      const outcome = await new Promise<
        | { done: true; response: McpToolResponse }
        | { done: false; job: ManagedMcpJob; elapsedMs: number }
      >((resolve) => {
        if (job.settled !== undefined) {
          resolve({ done: true, response: job.settled });
          return;
        }
        onSettle = () => {
          if (job.settled !== undefined) {
            resolve({ done: true, response: job.settled });
          } else {
            resolve({ done: false, job, elapsedMs: Math.max(0, Date.now() - job.startedAtMs) });
          }
        };
        this.addListener(job.runId, onSettle);
        timeoutTimer = setTimeout(() => {
          resolve({ done: false, job, elapsedMs: Math.max(0, Date.now() - job.startedAtMs) });
        }, waitMs);
        if (opts?.signal) {
          onAbort = () => {
            resolve({ done: false, job, elapsedMs: Math.max(0, Date.now() - job.startedAtMs) });
          };
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }
      });

      return outcome;
    } finally {
      if (onSettle) this.removeListener(job.runId, onSettle);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (opts?.signal && onAbort) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  async waitAny(
    runIds: string[],
    opts?: {
      waitMs?: number;
      maxWaitMs?: number;
      signal?: AbortSignal;
      onProgressTick?: (elapsedMs: number, activeRunId: string) => void;
      progressIntervalMs?: number;
    },
  ): Promise<{
    settledRunIds: string[];
    pendingRunIds: string[];
    elapsedMs: number;
  }> {
    const knownJobs: ManagedMcpJob[] = [];
    const seen = new Set<string>();
    for (const id of runIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const job = this.jobs.get(id);
      if (job) knownJobs.push(job);
    }

    const partition = () => {
      const settledRunIds: string[] = [];
      const pendingRunIds: string[] = [];
      for (const job of knownJobs) {
        if (job.settled !== undefined) {
          settledRunIds.push(job.runId);
        } else {
          pendingRunIds.push(job.runId);
        }
      }
      return { settledRunIds, pendingRunIds };
    };

    const initial = partition();
    if (initial.settledRunIds.length > 0 || initial.pendingRunIds.length === 0) {
      return { ...initial, elapsedMs: 0 };
    }

    if (opts?.signal?.aborted) {
      return { ...initial, elapsedMs: 0 };
    }

    const effectiveMaxWaitMs = Math.max(0, opts?.maxWaitMs ?? MAX_MCP_WAIT_WINDOW_MS);
    const waitMs = Math.max(
      0,
      Math.min(opts?.waitMs ?? DEFAULT_MCP_WAIT_WINDOW_MS, effectiveMaxWaitMs),
    );
    if (waitMs === 0) {
      return { ...initial, elapsedMs: 0 };
    }

    const pendingJobs = knownJobs.filter((j) => j.settled === undefined);
    const waitStartedAt = Date.now();
    const deadline = waitStartedAt + waitMs;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    let onAbort: (() => void) | null = null;
    let onCoalesceAbort: (() => void) | null = null;
    const activeListeners: Array<{ runId: string; fn: () => void }> = [];
    const coalesceListeners: Array<{ runId: string; fn: () => void }> = [];

    try {
      if (opts?.onProgressTick) {
        const intervalMs = Math.max(1_000, opts.progressIntervalMs ?? 15_000);
        progressTimer = setInterval(() => {
          const active = pendingJobs.find((j) => j.settled === undefined) ?? pendingJobs[0];
          if (active) {
            opts.onProgressTick?.(Math.max(0, Date.now() - active.startedAtMs), active.runId);
          }
        }, intervalMs);
      }

      const outcome = await new Promise<"settled" | "timeout" | "aborted">((resolve) => {
        if (pendingJobs.some((j) => j.settled !== undefined)) {
          resolve("settled");
          return;
        }
        const onSettle = () => resolve("settled");
        for (const job of pendingJobs) {
          this.addListener(job.runId, onSettle);
          activeListeners.push({ runId: job.runId, fn: onSettle });
        }
        timeoutTimer = setTimeout(() => {
          resolve("timeout");
        }, waitMs);
        if (opts?.signal) {
          onAbort = () => {
            resolve("aborted");
          };
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }
      });

      // Detach phase-1 listeners before optional coalescing.
      for (const entry of activeListeners) {
        this.removeListener(entry.runId, entry.fn);
      }
      activeListeners.length = 0;

      if (
        outcome === "settled" &&
        pendingJobs.length > 1 &&
        !opts?.signal?.aborted &&
        pendingJobs.some((j) => j.settled === undefined)
      ) {
        const remainingMs = deadline - Date.now();
        const coalesceMs = Math.min(WAIT_ANY_COALESCE_MS, Math.max(0, remainingMs));
        if (coalesceMs > 0) {
          await new Promise<void>((resolve) => {
            const remainingJobs = pendingJobs.filter((j) => j.settled === undefined);
            if (remainingJobs.length === 0) {
              resolve();
              return;
            }
            const onCoalesceSettle = () => {
              if (pendingJobs.every((j) => j.settled !== undefined)) {
                resolve();
              }
            };
            for (const job of remainingJobs) {
              this.addListener(job.runId, onCoalesceSettle);
              coalesceListeners.push({ runId: job.runId, fn: onCoalesceSettle });
            }
            coalesceTimer = setTimeout(resolve, coalesceMs);
            if (opts?.signal) {
              onCoalesceAbort = () => resolve();
              opts.signal.addEventListener("abort", onCoalesceAbort, { once: true });
            }
          });
        }
      }

      const finalState = partition();
      return {
        ...finalState,
        elapsedMs: Math.max(0, Date.now() - waitStartedAt),
      };
    } finally {
      for (const entry of activeListeners) {
        this.removeListener(entry.runId, entry.fn);
      }
      for (const entry of coalesceListeners) {
        this.removeListener(entry.runId, entry.fn);
      }
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (coalesceTimer) clearTimeout(coalesceTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (opts?.signal && onAbort) {
        opts.signal.removeEventListener("abort", onAbort);
      }
      if (opts?.signal && onCoalesceAbort) {
        opts.signal.removeEventListener("abort", onCoalesceAbort);
      }
    }
  }

  private pruneSettled(now: number = Date.now()): void {
    const settled: Array<{ id: string; at: number }> = [];
    for (const [id, job] of this.jobs) {
      if (job.settledAtMs !== undefined) {
        if (now - job.settledAtMs > SETTLED_JOB_TTL_MS) {
          this.jobs.delete(id);
          this.listeners.delete(id);
        } else {
          settled.push({ id, at: job.settledAtMs });
        }
      }
    }
    if (settled.length > MAX_SETTLED_JOBS) {
      settled.sort((a, b) => a.at - b.at);
      for (const entry of settled.slice(0, settled.length - MAX_SETTLED_JOBS)) {
        this.jobs.delete(entry.id);
        this.listeners.delete(entry.id);
      }
    }
  }
}
