export const DEFAULT_MCP_WAIT_WINDOW_MS = 150_000;
export const MAX_MCP_WAIT_WINDOW_MS = 150_000;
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
    if (job.settled) {
      return { done: true, response: job.settled };
    }

    if (opts?.signal?.aborted) {
      return { done: false, job, elapsedMs: Date.now() - job.startedAtMs };
    }

    const waitMs = Math.max(
      0,
      Math.min(opts?.waitMs ?? DEFAULT_MCP_WAIT_WINDOW_MS, MAX_MCP_WAIT_WINDOW_MS),
    );
    if (waitMs === 0) {
      return { done: false, job, elapsedMs: Date.now() - job.startedAtMs };
    }

    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let progressTimer: ReturnType<typeof setInterval> | null = null;
    let onAbort: (() => void) | null = null;

    try {
      if (opts?.onProgressTick) {
        const intervalMs = Math.max(1_000, opts.progressIntervalMs ?? 15_000);
        progressTimer = setInterval(() => {
          opts.onProgressTick?.(Date.now() - job.startedAtMs);
        }, intervalMs);
      }

      const outcome = await Promise.race([
        job.promise.then((response) => ({ done: true as const, response })),
        new Promise<{ done: false; job: ManagedMcpJob; elapsedMs: number }>((resolve) => {
          timeoutTimer = setTimeout(() => {
            resolve({ done: false, job, elapsedMs: Date.now() - job.startedAtMs });
          }, waitMs);
          if (opts?.signal) {
            onAbort = () => {
              resolve({ done: false, job, elapsedMs: Date.now() - job.startedAtMs });
            };
            opts.signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);

      return outcome;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (progressTimer) clearInterval(progressTimer);
      if (opts?.signal && onAbort) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  private pruneSettled(now: number = Date.now()): void {
    const settled: Array<{ id: string; at: number }> = [];
    for (const [id, job] of this.jobs) {
      if (job.settledAtMs !== undefined) {
        if (now - job.settledAtMs > SETTLED_JOB_TTL_MS) {
          this.jobs.delete(id);
        } else {
          settled.push({ id, at: job.settledAtMs });
        }
      }
    }
    if (settled.length > MAX_SETTLED_JOBS) {
      settled.sort((a, b) => a.at - b.at);
      for (const entry of settled.slice(0, settled.length - MAX_SETTLED_JOBS)) {
        this.jobs.delete(entry.id);
      }
    }
  }
}
