/**
 * Cooperative scheduler.
 *
 * Cloudflare Workers give us a single-threaded event loop per isolate, so the
 * scheduler's job is admission control rather than pre-emption: it bounds how
 * many capability invocations run concurrently, orders waiters by priority, and
 * enforces per-invocation deadlines with `AbortSignal`.
 */

import { KernelError } from '../core/errors.js';
import { PRIORITY_WEIGHT, type Priority } from '../core/types.js';

interface Waiter {
  priority: Priority;
  sequence: number;
  resolve: () => void;
}

export interface SchedulerOptions {
  /** Maximum simultaneous capability invocations. */
  concurrency?: number;
  /** Upper bound on the admission queue; protects against unbounded memory. */
  maxQueueDepth?: number;
}

export interface SchedulerStats {
  concurrency: number;
  active: number;
  queued: number;
  admitted: number;
  rejected: number;
  peakActive: number;
}

export class Scheduler {
  private readonly concurrency: number;
  private readonly maxQueueDepth: number;
  private readonly waiters: Waiter[] = [];
  private active = 0;
  private sequence = 0;
  private admitted = 0;
  private rejected = 0;
  private peakActive = 0;

  constructor(options: SchedulerOptions = {}) {
    this.concurrency = Math.max(1, options.concurrency ?? 8);
    this.maxQueueDepth = Math.max(1, options.maxQueueDepth ?? 256);
  }

  stats(): SchedulerStats {
    return {
      concurrency: this.concurrency,
      active: this.active,
      queued: this.waiters.length,
      admitted: this.admitted,
      rejected: this.rejected,
      peakActive: this.peakActive,
    };
  }

  /** Acquires an execution slot, waiting in priority order when saturated. */
  private acquire(priority: Priority): Promise<void> {
    if (this.active < this.concurrency) {
      this.active++;
      this.peakActive = Math.max(this.peakActive, this.active);
      return Promise.resolve();
    }
    if (this.waiters.length >= this.maxQueueDepth) {
      this.rejected++;
      return Promise.reject(
        new KernelError('E_QUOTA_EXCEEDED', 'Scheduler admission queue is full', {
          details: { maxQueueDepth: this.maxQueueDepth, active: this.active },
        }),
      );
    }
    return new Promise<void>((resolve) => {
      const waiter: Waiter = { priority, sequence: this.sequence++, resolve };
      // Insert maintaining (priority asc, sequence asc) — a stable priority queue.
      const index = this.waiters.findIndex(
        (w) =>
          PRIORITY_WEIGHT[w.priority] > PRIORITY_WEIGHT[priority] ||
          (PRIORITY_WEIGHT[w.priority] === PRIORITY_WEIGHT[priority] && w.sequence > waiter.sequence),
      );
      if (index === -1) this.waiters.push(waiter);
      else this.waiters.splice(index, 0, waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      this.peakActive = Math.max(this.peakActive, this.active);
      next.resolve();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }

  /**
   * Runs `task` under an execution slot with a hard deadline. The task receives
   * an `AbortSignal` so cooperative handlers can unwind early; the scheduler
   * additionally races the deadline so a non-cooperative handler cannot pin a
   * slot forever.
   */
  async run<T>(
    options: { priority: Priority; timeoutMs: number },
    task: (signal: AbortSignal, deadline: number) => Promise<T>,
  ): Promise<T> {
    await this.acquire(options.priority);
    this.admitted++;
    const controller = new AbortController();
    const deadline = Date.now() + options.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(
            new KernelError('E_TIMEOUT', `Capability exceeded its ${options.timeoutMs}ms budget`, {
              details: { timeoutMs: options.timeoutMs },
            }),
          );
        }, options.timeoutMs);
      });
      return await Promise.race([task(controller.signal, deadline), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort();
      this.release();
    }
  }
}
