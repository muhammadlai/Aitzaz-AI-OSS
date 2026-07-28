/**
 * The Nexus kernel.
 *
 * Responsibilities:
 *  - resolve and authorise capabilities (the syscall table),
 *  - validate syscall arguments against the capability contract,
 *  - create, persist and transition process records,
 *  - execute work under the scheduler with deadlines and retries,
 *  - emit an auditable event for every transition.
 */

import { KernelError, toKernelError } from '../core/errors.js';
import { newProcessId } from '../core/ids.js';
import {
  isTerminal,
  type Principal,
  type Priority,
  type ProcessRecord,
  type ProcessState,
} from '../core/types.js';
import { validateObject } from '../core/validate.js';
import type { KernelStore, ListOptions } from '../storage/store.js';
import type { AgentRuntime } from './agents.js';
import { CapabilityRegistry, type Capability } from './capability.js';
import { EventBus } from './events.js';
import type { MemoryEngine } from './memory.js';
import type { PipelineEngine } from './pipeline.js';
import { Scheduler, type SchedulerStats } from './scheduler.js';

export interface KernelOptions {
  store: KernelStore;
  registry: CapabilityRegistry;
  concurrency?: number;
  maxQueueDepth?: number;
  /** Version stamp reported by `/health` and `/api/v1/system/info`. */
  release?: string;
  environment?: string;
}

export interface SyscallRequest {
  capability: string;
  input?: unknown;
  priority?: Priority;
  maxAttempts?: number;
  metadata?: Record<string, unknown>;
}

export interface KernelMetrics {
  processesCreated: number;
  processesSucceeded: number;
  processesFailed: number;
  processesCancelled: number;
  totalDurationMs: number;
  scheduler: SchedulerStats;
}

const MAX_ATTEMPTS_CEILING = 5;

export class Kernel {
  readonly registry: CapabilityRegistry;
  readonly events: EventBus;
  readonly bootedAt = new Date().toISOString();
  readonly release: string;
  readonly environment: string;

  private readonly store: KernelStore;
  private readonly scheduler: Scheduler;
  private memoryEngine: MemoryEngine | null = null;
  private pipelinesEngine: PipelineEngine | null = null;
  private agentsRuntime: AgentRuntime | null = null;
  private readonly counters = {
    processesCreated: 0,
    processesSucceeded: 0,
    processesFailed: 0,
    processesCancelled: 0,
    totalDurationMs: 0,
  };

  constructor(options: KernelOptions) {
    this.store = options.store;
    this.registry = options.registry;
    this.events = new EventBus(options.store);
    this.scheduler = new Scheduler({
      concurrency: options.concurrency ?? 8,
      maxQueueDepth: options.maxQueueDepth ?? 256,
    });
    this.release = options.release ?? '0.1.0';
    this.environment = options.environment ?? 'development';
  }

  metrics(): KernelMetrics {
    return { ...this.counters, scheduler: this.scheduler.stats() };
  }

  /**
   * Composition hook for the Phase 3 data plane. The composition root attaches
   * the memory engine after construction so capabilities can close over it.
   */
  attachMemory(engine: MemoryEngine): void {
    this.memoryEngine = engine;
  }

  /** The kernel memory engine; throws if the composition root did not attach one. */
  get memory(): MemoryEngine {
    if (!this.memoryEngine) {
      throw KernelError.internal('Memory engine is not attached to this kernel');
    }
    return this.memoryEngine;
  }

  /** Composition hook for the Phase 3 orchestration engine. */
  attachPipelines(engine: PipelineEngine): void {
    this.pipelinesEngine = engine;
  }

  /** The pipeline orchestration engine; throws if unattached. */
  get pipelines(): PipelineEngine {
    if (!this.pipelinesEngine) {
      throw KernelError.internal('Pipeline engine is not attached to this kernel');
    }
    return this.pipelinesEngine;
  }

  /** Composition hook for the Phase 3 multi-agent runtime. */
  attachAgents(runtime: AgentRuntime): void {
    this.agentsRuntime = runtime;
  }

  /** The multi-agent runtime; throws if unattached. */
  get agents(): AgentRuntime {
    if (!this.agentsRuntime) {
      throw KernelError.internal('Agent runtime is not attached to this kernel');
    }
    return this.agentsRuntime;
  }

  /** Enforces the capability's permission tier against the calling principal. */
  private authorize(capability: Capability, principal: Principal): void {
    if (capability.permission === 'privileged' && !principal.privileged) {
      throw new KernelError(
        'E_CAPABILITY_DENIED',
        `Capability "${capability.name}" requires a privileged principal`,
        { details: { capability: capability.name, permission: capability.permission } },
      );
    }
  }

  /**
   * Executes a syscall end-to-end: validate → schedule → run → persist.
   * The returned record is always terminal (`succeeded` or `failed`).
   */
  async syscall(request: SyscallRequest, principal: Principal): Promise<ProcessRecord> {
    const capability = this.registry.get(request.capability);
    this.authorize(capability, principal);

    const input = validateObject(capability.input, request.input ?? {});
    const priority: Priority = request.priority ?? 'normal';
    const maxAttempts = this.resolveMaxAttempts(request.maxAttempts);

    const record: ProcessRecord = {
      id: newProcessId(),
      capability: capability.name,
      input,
      state: 'pending',
      priority,
      owner: principal.id,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
      attempts: 0,
      maxAttempts,
      durationMs: null,
      metadata: request.metadata ?? {},
    };

    this.counters.processesCreated++;
    await this.store.putProcess(record);
    await this.events.emit('process.created', {
      processId: record.id,
      actor: principal.id,
      data: { capability: capability.name, priority },
    });

    return this.execute(record, capability, principal);
  }

  private resolveMaxAttempts(requested: number | undefined): number {
    if (requested === undefined) return 1;
    if (!Number.isInteger(requested) || requested < 1 || requested > MAX_ATTEMPTS_CEILING) {
      throw KernelError.badRequest(`maxAttempts must be an integer between 1 and ${MAX_ATTEMPTS_CEILING}`, {
        maxAttempts: requested,
      });
    }
    return requested;
  }

  /** Runs the capability with bounded retries and full state persistence. */
  private async execute(
    record: ProcessRecord,
    capability: Capability,
    principal: Principal,
  ): Promise<ProcessRecord> {
    const startedAtMs = Date.now();
    let current: ProcessRecord = {
      ...record,
      state: 'running',
      startedAt: new Date().toISOString(),
    };
    await this.store.putProcess(current);
    await this.events.emit('process.started', {
      processId: current.id,
      actor: current.owner,
      data: { capability: capability.name },
    });

    let lastError: KernelError | null = null;

    for (let attempt = 1; attempt <= current.maxAttempts; attempt++) {
      current = { ...current, attempts: attempt };
      try {
        const result = await this.scheduler.run(
          { priority: current.priority, timeoutMs: capability.timeoutMs },
          (signal, deadline) =>
            capability.handler(current.input, {
              processId: current.id,
              owner: current.owner,
              privileged: principal.privileged,
              deadline,
              signal,
              log: (message, data) => {
                void this.events.emit('process.log', {
                  processId: current.id,
                  actor: capability.name,
                  data: { message, ...(data ?? {}) },
                });
              },
            }),
        );
        return this.finish(current, 'succeeded', { result, startedAtMs });
      } catch (err) {
        lastError = toKernelError(err);
        const retryable = this.isRetryable(lastError) && attempt < current.maxAttempts;
        await this.events.emit(retryable ? 'process.retry' : 'process.error', {
          processId: current.id,
          actor: current.owner,
          data: { attempt, code: lastError.code, message: lastError.message },
        });
        if (!retryable) break;
        // Exponential backoff, capped so a Worker invocation never stalls.
        await new Promise((resolve) => setTimeout(resolve, Math.min(50 * 2 ** (attempt - 1), 400)));
      }
    }

    return this.finish(current, 'failed', {
      error: lastError ?? KernelError.internal('Capability failed without an error'),
      startedAtMs,
    });
  }

  /** Transient faults are worth retrying; contract violations are not. */
  private isRetryable(error: KernelError): boolean {
    return error.code === 'E_TIMEOUT' || error.code === 'E_STORAGE' || error.code === 'E_INTERNAL';
  }

  private async finish(
    record: ProcessRecord,
    state: Extract<ProcessState, 'succeeded' | 'failed'>,
    outcome: { result?: unknown; error?: KernelError; startedAtMs: number },
  ): Promise<ProcessRecord> {
    const durationMs = Date.now() - outcome.startedAtMs;
    const finished: ProcessRecord = {
      ...record,
      state,
      finishedAt: new Date().toISOString(),
      durationMs,
      result: state === 'succeeded' ? (outcome.result ?? null) : null,
      error: state === 'failed' && outcome.error ? outcome.error.toJSON() : null,
    };

    if (state === 'succeeded') this.counters.processesSucceeded++;
    else this.counters.processesFailed++;
    this.counters.totalDurationMs += durationMs;

    await this.store.putProcess(finished);
    await this.events.emit(`process.${state}`, {
      processId: finished.id,
      actor: finished.owner,
      data: {
        capability: finished.capability,
        durationMs,
        ...(finished.error ? { code: finished.error.code } : {}),
      },
    });
    return finished;
  }

  async getProcess(id: string): Promise<ProcessRecord> {
    const record = await this.store.getProcess(id);
    if (!record) throw KernelError.notFound(`No process with id "${id}"`, { processId: id });
    return record;
  }

  listProcesses(options: ListOptions = {}): Promise<ProcessRecord[]> {
    return this.store.listProcesses(options);
  }

  /** Cancels a non-terminal process; terminal processes are rejected with 409. */
  async cancelProcess(id: string, principal: Principal): Promise<ProcessRecord> {
    const record = await this.getProcess(id);
    if (isTerminal(record.state)) {
      throw new KernelError('E_PROCESS_STATE', `Process "${id}" is already ${record.state}`, {
        details: { processId: id, state: record.state },
      });
    }
    const cancelled: ProcessRecord = {
      ...record,
      state: 'cancelled',
      finishedAt: new Date().toISOString(),
      error: { code: 'E_CANCELLED', message: 'Cancelled by operator', details: { by: principal.id } },
    };
    this.counters.processesCancelled++;
    await this.store.putProcess(cancelled);
    await this.events.emit('process.cancelled', {
      processId: id,
      actor: principal.id,
      data: { previousState: record.state },
    });
    return cancelled;
  }

  async deleteProcess(id: string, principal: Principal): Promise<void> {
    const deleted = await this.store.deleteProcess(id);
    if (!deleted) throw KernelError.notFound(`No process with id "${id}"`, { processId: id });
    await this.events.emit('process.deleted', { processId: id, actor: principal.id });
  }

  /** Snapshot of kernel identity and health, used by `/health` and info routes. */
  info(): Record<string, unknown> {
    const metrics = this.metrics();
    return {
      name: 'Nexus AI OS',
      release: this.release,
      environment: this.environment,
      bootedAt: this.bootedAt,
      capabilities: this.registry.size,
      metrics,
    };
  }
}
