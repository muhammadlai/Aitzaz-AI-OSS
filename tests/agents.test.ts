import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/kernel/kernel.js';
import { CapabilityRegistry, type Capability } from '../src/kernel/capability.js';
import { agentCapabilities } from '../src/kernel/capabilities/agents.js';
import { memoryCapabilities } from '../src/kernel/capabilities/memory.js';
import { pipelineCapabilities } from '../src/kernel/capabilities/pipeline.js';
import { systemCapabilities } from '../src/kernel/capabilities/system.js';
import { KernelError } from '../src/core/errors.js';
import { newAgentId } from '../src/core/ids.js';
import { AGENT_NAMESPACE, AgentRuntime, type AgentRecord } from '../src/kernel/agents.js';
import { LocalMemoryBackend, MemoryEngine } from '../src/kernel/memory.js';
import { PipelineEngine } from '../src/kernel/pipeline.js';
import { MemoryStore } from '../src/storage/store.js';
import { ANONYMOUS, type Principal } from '../src/core/types.js';

const OPERATOR: Principal = { id: 'operator', privileged: true };

function bootAgents(extra: Capability[] = []): { kernel: Kernel; agents: AgentRuntime; memory: MemoryEngine } {
  const kernel = new Kernel({
    store: new MemoryStore(),
    registry: new CapabilityRegistry().registerAll([...systemCapabilities, ...extra]),
    release: 'test',
    environment: 'test',
  });
  const memory = new MemoryEngine(new LocalMemoryBackend(), kernel.events);
  kernel.attachMemory(memory);
  kernel.registry.registerAll(memoryCapabilities(memory));
  const pipelines = new PipelineEngine(kernel, memory);
  kernel.attachPipelines(pipelines);
  kernel.registry.registerAll(pipelineCapabilities(pipelines));
  const agents = new AgentRuntime(kernel, pipelines, memory);
  kernel.attachAgents(agents);
  kernel.registry.registerAll(agentCapabilities(agents));
  return { kernel, agents, memory };
}

/** Seeds a running record directly (agents in flight across requests look like this). */
async function seedRunningAgent(memory: MemoryEngine, partial: Partial<AgentRecord> = {}): Promise<AgentRecord> {
  const now = new Date().toISOString();
  const record: AgentRecord = {
    id: newAgentId(),
    name: null,
    goal: 'seeded',
    state: 'running',
    owner: 'operator',
    steps: [],
    input: {},
    maxIterations: 4,
    iterations: [],
    inbox: [],
    result: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    ...partial,
  };
  await memory.put({
    namespace: AGENT_NAMESPACE,
    key: record.id,
    value: record as unknown as Record<string, unknown>,
    tags: ['agent', record.state],
    owner: record.owner,
  });
  return record;
}

const ECHO_STEP = { id: 'ping', capability: 'system.echo', input: { payload: { ok: true } } };

describe('agent spawn validation', () => {
  it('rejects malformed goals, budgets and plans', async () => {
    const { agents } = bootAgents();
    await expect(agents.spawn({ goal: '', steps: [ECHO_STEP] }, OPERATOR)).rejects.toMatchObject({
      code: 'E_BAD_REQUEST',
    });
    await expect(
      agents.spawn({ goal: 'x'.repeat(501), steps: [ECHO_STEP] }, OPERATOR),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      agents.spawn({ goal: 'g', steps: [ECHO_STEP], maxIterations: 9 }, OPERATOR),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      agents.spawn({ goal: 'g', steps: [] }, OPERATOR),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      agents.spawn({ goal: 'g', steps: [{ id: 'x', capability: 'no.such.cap' }] }, OPERATOR),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });
});

describe('agent control loop', () => {
  it('runs a single-iteration agent to success and persists the record', async () => {
    const { agents } = bootAgents();
    const record = await agents.spawn({ goal: 'prove liveness', name: 'pinger', steps: [ECHO_STEP] }, OPERATOR);
    expect(record.id).toMatch(/^agent_/);
    expect(record.state).toBe('succeeded');
    expect(record.iterations).toHaveLength(1);
    expect(record.iterations[0]?.state).toBe('succeeded');
    expect(record.finishedAt).not.toBeNull();
    expect((record.result as { payload: unknown }).payload).toEqual({ ok: true });

    const fetched = await agents.get(record.id);
    expect(fetched.state).toBe('succeeded');
    expect(fetched.goal).toBe('prove liveness');

    const listed = await agents.list(10);
    expect(listed.some((a) => a.id === record.id)).toBe(true);
    await expect(agents.get('agent_missing')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('injects the agent envelope into every iteration input', async () => {
    const seen: unknown[] = [];
    const recorder: Capability = {
      name: 'test.envelope',
      version: '1.0.0',
      description: 'records the envelope it receives',
      permission: 'public',
      timeoutMs: 1000,
      input: { envelope: { type: 'object', required: true } },
      handler: async (input) => {
        seen.push(input.envelope);
        return { ok: true };
      },
    };
    const { agents } = bootAgents([recorder]);
    const record = await agents.spawn(
      { goal: 'observe', steps: [{ id: 'r', capability: 'test.envelope', input: { envelope: '{{ input.agent }}' } }] },
      OPERATOR,
    );
    expect(record.state).toBe('succeeded');
    const envelope = seen[0] as { id: string; goal: string; iteration: number; inbox: unknown[] };
    expect(envelope.id).toBe(record.id);
    expect(envelope.goal).toBe('observe');
    expect(envelope.iteration).toBe(1);
    expect(envelope.inbox).toEqual([]);
  });

  it('retries failed iterations up to the budget, then fails with the step error', async () => {
    const alwaysFails: Capability = {
      name: 'test.alwaysfails',
      version: '1.0.0',
      description: 'fails deterministically',
      permission: 'public',
      timeoutMs: 1000,
      input: {},
      handler: async () => {
        throw new KernelError('E_BAD_REQUEST', 'permanent failure');
      },
    };
    const { agents } = bootAgents([alwaysFails]);
    const record = await agents.spawn(
      { goal: 'doomed', steps: [{ id: 'f', capability: 'test.alwaysfails' }], maxIterations: 3 },
      OPERATOR,
    );
    expect(record.state).toBe('failed');
    expect(record.iterations).toHaveLength(3);
    expect(record.error).toContain('permanent failure');
  });

  it('recovers on a later iteration when the plan starts succeeding', async () => {
    let calls = 0;
    const flaky: Capability = {
      name: 'test.agentflaky',
      version: '1.0.0',
      description: 'fails first call, succeeds after',
      permission: 'public',
      timeoutMs: 1000,
      input: {},
      handler: async () => {
        calls++;
        if (calls === 1) throw KernelError.internal('transient');
        return { calls };
      },
    };
    const { agents } = bootAgents([flaky]);
    const record = await agents.spawn(
      { goal: 'eventually', steps: [{ id: 'f', capability: 'test.agentflaky' }] },
      OPERATOR,
    );
    expect(record.state).toBe('succeeded');
    expect(record.iterations).toHaveLength(2);
    expect(record.iterations[0]?.state).toBe('failed');
    expect((record.result as { calls: number }).calls).toBe(2);
  });

  it(' delivers inbox messages to the next iteration of a running agent', async () => {
    const envelopes: { iteration: number; inbox: { content: string }[] }[] = [];
    let runtime: AgentRuntime | null = null;
    const messenger: Capability = {
      name: 'test.messenger',
      version: '1.0.0',
      description: 'fails iteration 1 after messaging the agent; reports inbox after',
      permission: 'public',
      timeoutMs: 2_000,
      input: { envelope: { type: 'object', required: true } },
      handler: async (input) => {
        const envelope = input.envelope as { id: string; iteration: number; inbox: { content: string }[] };
        envelopes.push(envelope);
        if (envelope.iteration === 1) {
          // A collaborator (or the plan itself) talks to the agent mid-flight.
          await (runtime as AgentRuntime | null)?.sendMessage(envelope.id, { from: 'collaborator', content: 'hello agent' });
          throw KernelError.internal('retry me');
        }
        return { inboxSeen: envelope.inbox.map((m) => m.content) };
      },
    };
    const booted = bootAgents([messenger]);
    runtime = booted.agents;
    const record = await booted.agents.spawn(
      { goal: 'converse', steps: [{ id: 'm', capability: 'test.messenger', input: { envelope: '{{ input.agent }}' } }] },
      OPERATOR,
    );
    expect(record.state).toBe('succeeded');
    expect(record.iterations).toHaveLength(2);
    expect(record.iterations[0]?.inbox).toBe(0);
    expect(record.iterations[1]?.inbox).toBe(1);
    expect(envelopes[1]?.inbox.map((m) => m.content)).toEqual(['hello agent']);
    expect((record.result as { inboxSeen: string[] }).inboxSeen).toEqual(['hello agent']);
  });

  it('halts cooperatively at the next iteration boundary when stopped', async () => {
    let runtime: AgentRuntime | null = null;
    const stopper: Capability = {
      name: 'test.stopper',
      version: '1.0.0',
      description: 'stops its own agent, then fails the iteration',
      permission: 'public',
      timeoutMs: 2_000,
      input: { envelope: { type: 'object', required: true } },
      handler: async (input) => {
        const envelope = input.envelope as { id: string };
        await (runtime as AgentRuntime | null)?.stop(envelope.id, OPERATOR);
        throw KernelError.internal('would retry');
      },
    };
    const booted = bootAgents([stopper]);
    runtime = booted.agents;
    const record = await booted.agents.spawn(
      { goal: 'self-terminating', steps: [{ id: 's', capability: 'test.stopper', input: { envelope: '{{ input.agent }}' } }] },
      OPERATOR,
    );
    expect(record.state).toBe('stopped');
    expect(record.iterations).toHaveLength(1);
  });

  it('emits the agent lifecycle into the audit trail', async () => {
    const { kernel, agents } = bootAgents();
    await agents.spawn({ goal: 'audit me', steps: [ECHO_STEP] }, OPERATOR);
    const types = (await kernel.events.list(100)).map((e) => e.type);
    expect(types).toContain('agent.spawned');
    expect(types).toContain('agent.iteration');
    expect(types).toContain('agent.succeeded');
  });
});

describe('agent messaging and stopping (control plane)', () => {
  it('accepts messages for running agents and enforces the inbox bound', async () => {
    const { agents, memory } = bootAgents();
    const seeded = await seedRunningAgent(memory);
    const message = await agents.sendMessage(seeded.id, { from: 'tester', content: 'status?' });
    expect(message.id).toMatch(/^msg_/);
    expect((await agents.get(seeded.id)).inbox).toHaveLength(1);

    for (let i = 0; i < 31; i++) {
      await agents.sendMessage(seeded.id, { content: `m${i}` });
    }
    await expect(agents.sendMessage(seeded.id, { content: 'one too many' })).rejects.toMatchObject({
      code: 'E_QUOTA_EXCEEDED',
    });
  });

  it('rejects messages to missing or terminal agents', async () => {
    const { agents, memory } = bootAgents();
    await expect(agents.sendMessage('agent_missing', { content: 'hi' })).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    const finished = await seedRunningAgent(memory, { state: 'succeeded' });
    await expect(agents.sendMessage(finished.id, { content: 'hi' })).rejects.toMatchObject({
      code: 'E_PROCESS_STATE',
    });
  });

  it('stops running agents, enforcing ownership and state', async () => {
    const { agents, memory } = bootAgents();
    const seeded = await seedRunningAgent(memory);
    await expect(agents.stop(seeded.id, ANONYMOUS)).rejects.toMatchObject({
      code: 'E_FORBIDDEN',
    });
    const stopped = await agents.stop(seeded.id, OPERATOR);
    expect(stopped.state).toBe('stopped');
    expect(stopped.finishedAt).not.toBeNull();
    await expect(agents.stop(seeded.id, OPERATOR)).rejects.toMatchObject({
      code: 'E_PROCESS_STATE',
    });
  });
});

describe('agent capabilities via syscalls', () => {
  it('denies agent.spawn to anonymous principals', async () => {
    const { kernel } = bootAgents();
    await expect(
      kernel.syscall({ capability: 'agent.spawn', input: { goal: 'g', steps: [ECHO_STEP] } }, ANONYMOUS),
    ).rejects.toMatchObject({ code: 'E_CAPABILITY_DENIED', status: 403 });
  });

  it('spawns through the privileged syscall path', async () => {
    const { kernel } = bootAgents();
    const record = await kernel.syscall(
      { capability: 'agent.spawn', input: { goal: 'via syscall', steps: [ECHO_STEP], maxIterations: 2 } },
      OPERATOR,
    );
    expect(record.state).toBe('succeeded');
    const agent = record.result as AgentRecord;
    expect(agent.state).toBe('succeeded');
    expect(agent.iterations).toHaveLength(1);
  });

  it('sends and stops through syscalls', async () => {
    const { kernel, memory } = bootAgents();
    const seeded = await seedRunningAgent(memory);

    const sent = await kernel.syscall(
      { capability: 'agent.send', input: { agentId: seeded.id, content: 'ping', from: 'test' } },
      OPERATOR,
    );
    expect(sent.state).toBe('succeeded');

    const stopped = await kernel.syscall(
      { capability: 'agent.stop', input: { agentId: seeded.id } },
      OPERATOR,
    );
    expect(stopped.state).toBe('succeeded');

    const lateSend = await kernel.syscall(
      { capability: 'agent.send', input: { agentId: seeded.id, content: 'too late' } },
      OPERATOR,
    );
    expect(lateSend.state).toBe('failed');
    expect(lateSend.error?.code).toBe('E_PROCESS_STATE');
  });
});
