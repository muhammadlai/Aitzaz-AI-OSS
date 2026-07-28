/**
 * Multi-agent runtime — supervised, goal-driven processes on the edge.
 *
 * An agent owns a goal and a plan (a bounded pipeline). Each iteration the
 * runtime drains the agent's inbox, runs the plan through the pipeline engine
 * — so every action an agent takes is an authorised, audited kernel process —
 * and retries on failure until the iteration budget is spent. Agents talk to
 * each other (and to operators) through bounded inboxes, which is the entire
 * inter-process-communication model: messages, not shared memory.
 *
 * Design decisions:
 *  - Deterministic control loop: plan-then-retry with a hard iteration
 *    ceiling; no unbounded autonomy, no background timers.
 *  - An agent's combined input per iteration is the caller input plus a
 *    reserved `agent` envelope ({ id, goal, iteration, inbox }), which is how
 *    chain steps address the runtime they run inside.
 *  - Stop is cooperative: `stop()` sets a flag and the persistent state; the
 *    control loop checks both at every iteration boundary.
 *  - Records persist through the memory engine (namespace `agents`),
 *    inheriting its durability and retention semantics.
 */

import { KernelError } from '../core/errors.js';
import { newAgentId, newMessageId } from '../core/ids.js';
import type { Principal } from '../core/types.js';
import type { Kernel } from './kernel.js';
import type { MemoryEngine } from './memory.js';
import type { PipelineEngine, PipelineSpec, PipelineState, PipelineStepSpec } from './pipeline.js';

export const AGENT_NAMESPACE = 'agents';
export const MAX_AGENT_STEPS = 8;
export const MAX_AGENT_ITERATIONS = 8;
export const MAX_INBOX = 32;

export type AgentState = 'running' | 'succeeded' | 'failed' | 'stopped';

export interface AgentMessage {
  id: string;
  from: string;
  content: string;
  at: string;
}

export interface AgentIteration {
  iteration: number;
  pipelineId: string;
  state: PipelineState;
  /** Messages consumed from the inbox at the start of this iteration. */
  inbox: number;
  durationMs: number;
}

/** Reserved per-iteration envelope merged into the plan input. */
export interface AgentEnvelope {
  id: string;
  goal: string;
  iteration: number;
  inbox: AgentMessage[];
}

export interface AgentRecord {
  id: string;
  name: string | null;
  goal: string;
  state: AgentState;
  owner: string;
  steps: PipelineStepSpec[];
  input: Record<string, unknown>;
  maxIterations: number;
  iterations: AgentIteration[];
  inbox: AgentMessage[];
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface SpawnOptions {
  name?: string;
  goal: string;
  steps: PipelineStepSpec[];
  input?: Record<string, unknown>;
  maxIterations?: number;
}

export interface SendOptions {
  from?: string;
  content: string;
}

export class AgentRuntime {
  /** Cooperative stop signals, checked at every iteration boundary. */
  private readonly stopFlags = new Set<string>();

  constructor(
    private readonly kernel: Kernel,
    private readonly pipelines: PipelineEngine,
    private readonly memory: MemoryEngine,
  ) {}

  private async persist(record: AgentRecord): Promise<void> {
    record.updatedAt = new Date().toISOString();
    await this.memory.put({
      namespace: AGENT_NAMESPACE,
      key: record.id,
      value: record as unknown as Record<string, unknown>,
      tags: ['agent', record.state],
      owner: record.owner,
    });
  }

  /** Validates the spawn spec before any record or iteration exists. */
  validate(spec: SpawnOptions): void {
    if (typeof spec.goal !== 'string' || spec.goal.trim().length === 0 || spec.goal.length > 500) {
      throw KernelError.badRequest('goal must be a string of 1-500 characters', {
        length: typeof spec.goal === 'string' ? spec.goal.length : null,
      });
    }
    if (spec.name !== undefined && (typeof spec.name !== 'string' || spec.name.length > 100)) {
      throw KernelError.badRequest('name must be a string of at most 100 characters', { name: spec.name });
    }
    if (
      spec.maxIterations !== undefined &&
      (!Number.isInteger(spec.maxIterations) ||
        (spec.maxIterations as number) < 1 ||
        (spec.maxIterations as number) > MAX_AGENT_ITERATIONS)
    ) {
      throw KernelError.badRequest(`maxIterations must be an integer between 1 and ${MAX_AGENT_ITERATIONS}`, {
        maxIterations: spec.maxIterations,
      });
    }
    if (spec.input !== undefined) {
      if (typeof spec.input !== 'object' || spec.input === null || Array.isArray(spec.input)) {
        throw KernelError.badRequest('input must be a JSON object');
      }
    }
    if (!Array.isArray(spec.steps) || spec.steps.length < 1 || spec.steps.length > MAX_AGENT_STEPS) {
      throw KernelError.badRequest(`steps must be an array of 1-${MAX_AGENT_STEPS} entries`, {
        count: Array.isArray(spec.steps) ? spec.steps.length : null,
      });
    }
    // Reuse the pipeline engine's step validation (ids, capabilities,
    // no-nesting, retry/priority/failure-policy shapes).
    this.pipelines.validate({ steps: spec.steps });
  }

  /** Reads an agent record or throws `E_NOT_FOUND`. */
  async get(id: string): Promise<AgentRecord> {
    const entry = await this.memory.get(AGENT_NAMESPACE, id);
    if (!entry) throw KernelError.notFound(`No agent with id "${id}"`, { agentId: id });
    return entry.value as unknown as AgentRecord;
  }

  /** Lists agent records, newest first. */
  async list(limit?: number): Promise<AgentRecord[]> {
    const entries = await this.memory.list(AGENT_NAMESPACE, limit);
    return entries.map((entry) => entry.value as unknown as AgentRecord);
  }

  /**
   * Spawns an agent and runs its control loop to a terminal state. The
   * returned record is always terminal ('succeeded' | 'failed' | 'stopped').
   */
  async spawn(spec: SpawnOptions, principal: Principal): Promise<AgentRecord> {
    this.validate(spec);

    const now = new Date().toISOString();
    const record: AgentRecord = {
      id: newAgentId(),
      name: spec.name ?? null,
      goal: spec.goal.trim(),
      state: 'running',
      owner: principal.id,
      steps: spec.steps,
      input: spec.input ?? {},
      maxIterations: spec.maxIterations ?? 4,
      iterations: [],
      inbox: [],
      result: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    await this.persist(record);
    await this.kernel.events.emit('agent.spawned', {
      actor: principal.id,
      data: { agentId: record.id, goal: record.goal, maxIterations: record.maxIterations },
    });

    const startedMs = Date.now();
    try {
      for (let iteration = 1; iteration <= record.maxIterations; iteration++) {
        if (this.stopFlags.has(record.id)) {
          return await this.transition(record, 'stopped', principal, startedMs);
        }

        // Drain the inbox into this iteration's input envelope.
        const drained = record.inbox;
        record.inbox = [];
        const envelope: AgentEnvelope = { id: record.id, goal: record.goal, iteration, inbox: drained };
        const pipelineSpec: PipelineSpec = {
          name: `agent:${record.id}`,
          input: { ...record.input, agent: envelope as unknown as Record<string, unknown> },
          steps: record.steps,
        };

        const pipeline = await this.pipelines.run(pipelineSpec, principal);
        record.iterations.push({
          iteration,
          pipelineId: pipeline.id,
          state: pipeline.state,
          inbox: drained.length,
          durationMs: pipeline.durationMs,
        });
        await this.persist(record);
        await this.kernel.events.emit('agent.iteration', {
          actor: principal.id,
          data: { agentId: record.id, iteration, state: pipeline.state },
        });

        if (pipeline.state === 'succeeded') {
          const last = pipeline.steps[pipeline.steps.length - 1];
          record.result = last ? last.result : null;
          return await this.transition(record, 'succeeded', principal, startedMs);
        }
        const failedStep = pipeline.steps.find((step) => step.state === 'failed');
        record.error = failedStep?.error?.message ?? `Pipeline ended ${pipeline.state}`;
      }

      return await this.transition(record, 'failed', principal, startedMs);
    } finally {
      this.stopFlags.delete(record.id);
    }
  }

  /** Terminal transition: state, timestamps, persistence and audit event. */
  private async transition(
    record: AgentRecord,
    state: AgentState,
    principal: Principal,
    startedMs: number,
  ): Promise<AgentRecord> {
    record.state = state;
    record.finishedAt = new Date().toISOString();
    await this.persist(record);
    await this.kernel.events.emit(`agent.${state}`, {
      actor: principal.id,
      data: {
        agentId: record.id,
        iterations: record.iterations.length,
        durationMs: Date.now() - startedMs,
        ...(record.error ? { error: record.error } : {}),
      },
    });
    return { ...record, iterations: [...record.iterations], inbox: [...record.inbox] };
  }

  /** Delivers a message to a running agent's inbox. */
  async sendMessage(id: string, options: SendOptions): Promise<AgentMessage> {
    const record = await this.get(id);
    if (record.state !== 'running') {
      throw new KernelError('E_PROCESS_STATE', `Agent "${id}" is ${record.state} and cannot receive messages`, {
        details: { agentId: id, state: record.state },
      });
    }
    if (typeof options.content !== 'string' || options.content.trim().length === 0 || options.content.length > 4_000) {
      throw KernelError.badRequest('content must be a string of 1-4000 characters');
    }
    if (options.from !== undefined && (typeof options.from !== 'string' || options.from.length > 64)) {
      throw KernelError.badRequest('from must be a string of at most 64 characters');
    }
    if (record.inbox.length >= MAX_INBOX) {
      throw new KernelError('E_QUOTA_EXCEEDED', `Agent "${id}" inbox is full (${MAX_INBOX} messages)`, {
        details: { agentId: id, maxInbox: MAX_INBOX },
      });
    }

    const message: AgentMessage = {
      id: newMessageId(),
      from: options.from ?? 'api',
      content: options.content,
      at: new Date().toISOString(),
    };
    record.inbox.push(message);
    await this.persist(record);
    await this.kernel.events.emit('agent.message', {
      actor: options.from ?? 'api',
      data: { agentId: id, messageId: message.id, inbox: record.inbox.length },
    });
    return message;
  }

  /** Requests a cooperative stop; running control loops halt at the boundary. */
  requestStop(id: string): void {
    this.stopFlags.add(id);
  }

  /** Stops a running agent. Only the owning principal may stop it. */
  async stop(id: string, principal: Principal): Promise<AgentRecord> {
    const record = await this.get(id);
    if (record.owner !== principal.id) {
      throw KernelError.forbidden(`Only the owner ("${record.owner}") may stop agent "${id}"`, {
        agentId: id,
        owner: record.owner,
      });
    }
    if (record.state !== 'running') {
      throw new KernelError('E_PROCESS_STATE', `Agent "${id}" is already ${record.state}`, {
        details: { agentId: id, state: record.state },
      });
    }
    this.stopFlags.add(id);
    record.state = 'stopped';
    record.finishedAt = new Date().toISOString();
    await this.persist(record);
    await this.kernel.events.emit('agent.stopped', {
      actor: principal.id,
      data: { agentId: id, iterations: record.iterations.length },
    });
    return record;
  }
}
