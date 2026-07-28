import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/kernel/kernel.js';
import { CapabilityRegistry, type Capability } from '../src/kernel/capability.js';
import { memoryCapabilities } from '../src/kernel/capabilities/memory.js';
import { pipelineCapabilities } from '../src/kernel/capabilities/pipeline.js';
import { digest, systemCapabilities } from '../src/kernel/capabilities/system.js';
import { KernelError } from '../src/core/errors.js';
import { LocalMemoryBackend, MemoryEngine } from '../src/kernel/memory.js';
import { PipelineEngine, resolveTemplates, type StepResult } from '../src/kernel/pipeline.js';
import { MemoryStore } from '../src/storage/store.js';
import { ANONYMOUS, type Principal } from '../src/core/types.js';

const OPERATOR: Principal = { id: 'operator', privileged: true };

function bootPipelines(extra: Capability[] = []): { kernel: Kernel; pipelines: PipelineEngine } {
  const registry = new CapabilityRegistry().registerAll([...systemCapabilities, ...extra]);
  const kernel = new Kernel({
    store: new MemoryStore(),
    registry,
    release: 'test',
    environment: 'test',
  });
  const memory = new MemoryEngine(new LocalMemoryBackend(), kernel.events);
  kernel.attachMemory(memory);
  kernel.registry.registerAll(memoryCapabilities(memory));
  const pipelines = new PipelineEngine(kernel, memory);
  kernel.attachPipelines(pipelines);
  kernel.registry.registerAll(pipelineCapabilities(pipelines));
  return { kernel, pipelines };
}

function stepResult(partial: Partial<StepResult> & { id: string }): StepResult {
  return {
    capability: 'system.echo',
    state: 'succeeded',
    processId: 'proc_x',
    result: null,
    error: null,
    attempts: 1,
    durationMs: 1,
    ...partial,
  };
}

describe('template resolution', () => {
  const results = new Map<string, StepResult>([
    ['fetch', stepResult({ id: 'fetch', result: { digest: 'abc123', meta: { size: 42 } } })],
    ['broken', stepResult({ id: 'broken', state: 'failed', result: null })],
  ]);
  const ctx = { input: { topic: 'edge kernels', depth: 3 }, results };

  it('resolves an exact token to the raw value', () => {
    expect(resolveTemplates('{{ steps.fetch.result.meta }}', ctx)).toEqual({ size: 42 });
    expect(resolveTemplates('{{ input.depth }}', ctx)).toBe(3);
  });

  it('interpolates tokens inside longer strings', () => {
    expect(resolveTemplates('topic={{ input.topic }}!', ctx)).toBe('topic=edge kernels!');
    expect(resolveTemplates('size={{ steps.fetch.result.meta.size }}', ctx)).toBe('size=42');
  });

  it('resolves arrays and nested objects recursively', () => {
    const resolved = resolveTemplates(
      { pair: ['{{ steps.fetch.result.digest }}', { again: '{{steps.fetch.result.digest}}' }] },
      ctx,
    );
    expect(resolved).toEqual({ pair: ['abc123', { again: 'abc123' }] });
  });

  it('rejects unknown roots, missing paths and premature or failed step reads', () => {
    expect(() => resolveTemplates('{{ bogus.x }}', ctx)).toThrowError(/cannot be resolved/);
    expect(() => resolveTemplates('{{ input.nope }}', ctx)).toThrowError(/cannot be resolved/);
    expect(() => resolveTemplates('{{ steps.later.result }}', ctx)).toThrowError(/has not run yet/);
    expect(() => resolveTemplates('{{ steps.broken.result }}', ctx)).toThrowError(/failed and has no result/);
  });
});

describe('pipeline spec validation', () => {
  it('rejects bad step counts, ids, capabilities and options', async () => {
    const { pipelines } = bootPipelines();
    await expect(pipelines.run({ steps: [] }, ANONYMOUS)).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      pipelines.run({ steps: [{ id: 'Bad Id', capability: 'system.echo' }] }, ANONYMOUS),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      pipelines.run(
        { steps: [
            { id: 'a', capability: 'system.echo' },
            { id: 'a', capability: 'system.echo' },
          ] },
        ANONYMOUS,
      ),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      pipelines.run({ steps: [{ id: 'a', capability: 'no.such.cap' }] }, ANONYMOUS),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      pipelines.run({ steps: [{ id: 'a', capability: 'system.echo', onError: 'explode' as never }] }, ANONYMOUS),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });

  it('rejects pipelines that try to nest', async () => {
    const { pipelines } = bootPipelines();
    await expect(
      pipelines.run({ steps: [{ id: 'self', capability: 'pipeline.run' }] }, ANONYMOUS),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST', message: expect.stringContaining('cannot nest') });
  });
});

describe('pipeline execution', () => {
  it('chains step results through templates', async () => {
    const { pipelines } = bootPipelines();
    const record = await pipelines.run(
      {
        name: 'double-hash',
        input: { seed: 'genesis' },
        steps: [
          { id: 'h1', capability: 'system.hash', input: { value: '{{ input.seed }}' } },
          { id: 'h2', capability: 'system.hash', input: { value: '{{ steps.h1.result.digest }}' } },
        ],
      },
      ANONYMOUS,
    );

    expect(record.state).toBe('succeeded');
    expect(record.steps).toHaveLength(2);
    expect(record.id).toMatch(/^pipe_/);
    const firstDigest = (record.steps[0]?.result as { digest: string }).digest;
    const secondDigest = (record.steps[1]?.result as { digest: string }).digest;
    expect(secondDigest).toBe(await digest('SHA-256', firstDigest));
    expect(record.owner).toBe('anonymous');
    expect(record.failedSteps).toBe(0);
  });

  it('stops at the first failed step by default', async () => {
    const { pipelines } = bootPipelines();
    const record = await pipelines.run(
      {
        steps: [
          { id: 'boom', capability: 'system.hash', input: {} }, // schema violation
          { id: 'never', capability: 'system.echo' },
        ],
      },
      ANONYMOUS,
    );
    expect(record.state).toBe('failed');
    expect(record.steps).toHaveLength(1);
    expect(record.steps[0]?.error?.code).toBe('E_BAD_REQUEST');
    expect(record.failedSteps).toBe(1);
  });

  it('continues past failures when asked and ends partial', async () => {
    const { pipelines } = bootPipelines();
    const record = await pipelines.run(
      {
        steps: [
          { id: 'boom', capability: 'system.hash', input: {}, onError: 'continue' },
          { id: 'after', capability: 'system.echo', input: { payload: { ok: true } } },
        ],
      },
      ANONYMOUS,
    );
    expect(record.state).toBe('partial');
    expect(record.steps).toHaveLength(2);
    expect(record.steps[1]?.state).toBe('succeeded');
  });

  it('fails a step that reads the result of a failed step', async () => {
    const { pipelines } = bootPipelines();
    const record = await pipelines.run(
      {
        steps: [
          { id: 'boom', capability: 'system.hash', input: {}, onError: 'continue' },
          { id: 'reader', capability: 'system.hash', input: { value: '{{ steps.boom.result.digest }}' } },
        ],
      },
      ANONYMOUS,
    );
    expect(record.state).toBe('failed'); // default onError: stop on second step
    expect(record.steps[1]?.error?.code).toBe('E_BAD_REQUEST');
    expect(record.steps[1]?.processId).toBeNull(); // failed before any process existed
  });

  it('authorises each step against the calling principal', async () => {
    const { pipelines } = bootPipelines();
    const anonymous = await pipelines.run(
      { steps: [{ id: 'nap', capability: 'system.sleep', input: { durationMs: 5 } }] },
      ANONYMOUS,
    );
    expect(anonymous.state).toBe('failed');
    expect(anonymous.steps[0]?.error?.code).toBe('E_CAPABILITY_DENIED');

    const operator = await pipelines.run(
      { steps: [{ id: 'nap', capability: 'system.sleep', input: { durationMs: 5 } }] },
      OPERATOR,
    );
    expect(operator.state).toBe('succeeded');
  });

  it('retries retryable steps according to maxAttempts', async () => {
    let calls = 0;
    const flaky: Capability = {
      name: 'test.flaky',
      version: '1.0.0',
      description: 'fails once then succeeds',
      permission: 'public',
      timeoutMs: 1000,
      input: {},
      handler: async () => {
        calls++;
        if (calls === 1) throw KernelError.internal('transient');
        return { calls };
      },
    };
    const { pipelines } = bootPipelines([flaky]);
    const record = await pipelines.run(
      { steps: [{ id: 'f', capability: 'test.flaky', maxAttempts: 3 }] },
      ANONYMOUS,
    );
    expect(record.state).toBe('succeeded');
    expect(record.steps[0]?.attempts).toBe(2);
  });

  it('emits an auditable pipeline event trail', async () => {
    const { kernel, pipelines } = bootPipelines();
    await pipelines.run({ steps: [{ id: 'e', capability: 'system.echo' }] }, ANONYMOUS);
    const types = (await kernel.events.list(50)).map((e) => e.type);
    expect(types).toContain('pipeline.started');
    expect(types).toContain('pipeline.step_succeeded');
    expect(types).toContain('pipeline.finished');
  });

  it('persists and lists run records', async () => {
    const { pipelines } = bootPipelines();
    const record = await pipelines.run({ steps: [{ id: 'e', capability: 'system.echo' }] }, ANONYMOUS);
    const fetched = await pipelines.getRecord(record.id);
    expect(fetched.state).toBe('succeeded');
    expect(fetched.steps).toHaveLength(1);
    const listed = await pipelines.listRecords(10);
    expect(listed.some((r) => r.id === record.id)).toBe(true);
    await expect(pipelines.getRecord('pipe_missing')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });
});

describe('pipeline.run capability', () => {
  it('executes through the syscall surface as a first-class process', async () => {
    const { kernel } = bootPipelines();
    const record = await kernel.syscall(
      {
        capability: 'pipeline.run',
        input: {
          name: 'via-syscall',
          steps: [{ id: 'e', capability: 'system.echo', input: { payload: { via: 'syscall' } } }],
        },
      },
      ANONYMOUS,
    );
    expect(record.state).toBe('succeeded');
    const pipeline = record.result as { state: string; steps: unknown[] };
    expect(pipeline.state).toBe('succeeded');
    expect(pipeline.steps).toHaveLength(1);
  });

  it('validates the capability schema before reaching the engine', async () => {
    const { kernel } = bootPipelines();
    await expect(
      kernel.syscall({ capability: 'pipeline.run', input: {} }, ANONYMOUS),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      kernel.syscall({ capability: 'pipeline.run', input: { steps: [], bogus: 1 } }, ANONYMOUS),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });
});
