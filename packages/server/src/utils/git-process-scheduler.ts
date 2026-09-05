import { setImmediate as scheduleImmediate } from "node:timers";
import pThrottle from "p-throttle";

export interface GitProcessPolicy {
  maxProcessesPerSecond: number;
  maxProcessConcurrency: number;
}

export const DEFAULT_GIT_PROCESS_POLICY: GitProcessPolicy = {
  maxProcessesPerSecond: 64,
  maxProcessConcurrency: 8,
};

export interface ScheduledGitProcess<T> {
  result: Promise<T>;
  exited: Promise<void>;
}

export type GitProcessPriority = "normal" | "high";

interface PendingGitProcess {
  admit: () => void;
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveGitProcessPolicy(input: {
  env: NodeJS.ProcessEnv;
  persisted?: Partial<GitProcessPolicy>;
}): GitProcessPolicy {
  return {
    maxProcessesPerSecond:
      parsePositiveInteger(input.env.PASEO_GIT_MAX_PROCESSES_PER_SECOND) ??
      input.persisted?.maxProcessesPerSecond ??
      DEFAULT_GIT_PROCESS_POLICY.maxProcessesPerSecond,
    maxProcessConcurrency:
      parsePositiveInteger(input.env.PASEO_GIT_MAX_PROCESS_CONCURRENCY) ??
      // COMPAT(gitConcurrencyEnv): renamed in v0.2.6; remove after 2027-02-02.
      parsePositiveInteger(input.env.PASEO_GIT_CONCURRENCY) ??
      input.persisted?.maxProcessConcurrency ??
      DEFAULT_GIT_PROCESS_POLICY.maxProcessConcurrency,
  };
}

export class GitProcessScheduler {
  private readonly startThrottled;
  private readonly highPriorityQueue: PendingGitProcess[] = [];
  private readonly normalPriorityQueue: PendingGitProcess[] = [];
  private admitted = 0;
  private running = 0;
  private waiting = 0;
  private drainScheduled = false;

  constructor(readonly policy: GitProcessPolicy) {
    const throttle = pThrottle({
      limit: policy.maxProcessesPerSecond,
      interval: 1_000,
      strict: true,
    });
    this.startThrottled = throttle((start: () => Promise<void>) => start());
  }

  get activeCount(): number {
    return this.running;
  }

  get pendingCount(): number {
    return this.waiting;
  }

  run<T>(
    start: () => ScheduledGitProcess<T>,
    options?: { priority?: GitProcessPriority; signal?: AbortSignal },
  ): Promise<T> {
    this.waiting += 1;
    return new Promise<T>((resolve, reject) => {
      const queue =
        options?.priority === "high" ? this.highPriorityQueue : this.normalPriorityQueue;
      let state: "queued" | "throttled" | "started" | "canceled" = "queued";
      const pending: PendingGitProcess = {
        admit: () => {
          if (state !== "queued") return;
          state = "throttled";
          void this.startThrottled(async () => {
            if (state === "canceled") return;
            state = "started";
            options?.signal?.removeEventListener("abort", cancel);
            await this.execute(start, resolve, reject);
          }).catch((error) => {
            if (state === "canceled") return;
            this.waiting = Math.max(0, this.waiting - 1);
            this.admitted = Math.max(0, this.admitted - 1);
            reject(error);
            this.scheduleDrain();
          });
        },
      };
      const cancel = () => {
        if (state === "started" || state === "canceled") return;
        if (state === "queued") {
          const index = queue.indexOf(pending);
          if (index >= 0) queue.splice(index, 1);
        } else {
          this.admitted = Math.max(0, this.admitted - 1);
        }
        state = "canceled";
        this.waiting = Math.max(0, this.waiting - 1);
        const reason: unknown = options?.signal?.reason;
        reject(reason instanceof Error ? reason : new Error("Git command canceled before start"));
        this.scheduleDrain();
      };
      if (options?.signal?.aborted) {
        cancel();
        return;
      }
      options?.signal?.addEventListener("abort", cancel, { once: true });
      queue.push(pending);
      if (this.admitted === 0 && !this.drainScheduled) {
        this.drainOne();
      } else {
        this.scheduleDrain();
      }
    });
  }

  private scheduleDrain(): void {
    if (this.drainScheduled || this.admitted >= this.policy.maxProcessConcurrency) {
      return;
    }
    if (this.highPriorityQueue.length === 0 && this.normalPriorityQueue.length === 0) {
      return;
    }
    this.drainScheduled = true;
    scheduleImmediate(() => this.drainOne());
  }

  private drainOne(): void {
    this.drainScheduled = false;
    if (this.admitted >= this.policy.maxProcessConcurrency) {
      return;
    }
    const pending = this.highPriorityQueue.shift() ?? this.normalPriorityQueue.shift();
    if (!pending) {
      return;
    }
    this.admitted += 1;
    pending.admit();
    // Spawning can be synchronous and expensive on a throttled host. Let timers,
    // sockets, and child exits run before admitting another Git process.
    this.scheduleDrain();
  }

  private async execute<T>(
    start: () => ScheduledGitProcess<T>,
    resolve: (value: T | PromiseLike<T>) => void,
    reject: (reason?: unknown) => void,
  ): Promise<void> {
    this.waiting = Math.max(0, this.waiting - 1);
    this.running += 1;
    try {
      const process = start();
      void process.result.then(resolve, reject);
      await process.exited;
    } catch (error) {
      reject(error);
    } finally {
      this.running = Math.max(0, this.running - 1);
      this.admitted = Math.max(0, this.admitted - 1);
      this.scheduleDrain();
    }
  }
}
