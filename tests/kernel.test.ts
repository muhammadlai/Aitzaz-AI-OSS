import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/kernel/kernel.js';
import { CapabilityRegistry } from '../src/kernel/capability.js';
import { systemCapabilities } from '../src/kernel/capabilities/system.js';
import { textCapabilities } from '../src/kernel/capabilities/text.js';
import { MemoryStore } from '../src/storage/store.js';
import { ANONYMOUS, type Principal } from '../src/core/types.js';
import { KernelError } from '../src/core/errors.js';

const OPERATOR: Principal = { id: 'operator', privileged: true };

function bootKernel(): Kernel {
  return new Kernel({
    store: new MemoryStore(),
    registry: new CapabilityRegistry().registerAll([...systemCapabilities, ...textCapabilities]),
    release: 'test',
    environment: 'test',
  });
}

describe('Kernel syscalls', () => {
  it('executes a public capability and records a terminal process', async () => {
    const kernel = bootKernel();
    const record = await kernel.syscall(
      { capability: 'system.echo', input: { payload: { hello: 'world' } } },
      ANONYMOUS,
    );

    expect(record.state).toBe('succeeded');
    expect(record.capability).toBe('system.echo');
    expect(record.attempts).toBe(1);
    expect(record.durationMs).toBeGreaterThanOrEqual(0);
    expect(record.finishedAt).not.toBeNull();
    expect((record.result as { payload: unknown }).payload).toEqual({ hello: 'world' });
  });

  it('rejects an unknown capability', async () => {
    const kernel = bootKernel();
    await expect(kernel.syscall({ capability: 'does.not.exist' }, ANONYMOUS)).rejects.toMatchObject({
      code: 'E_CAPABILITY_UNKNOWN',
    });
  });

  it('denies privileged capabilities to anonymous principals', async () => {
    const kernel = bootKernel();
    await expect(
      kernel.syscall({ capability: 'system.sleep', input: { durationMs: 5 } }, ANONYMOUS),
    ).rejects.toMatchObject({ code: 'E_CAPABILITY_DENIED', status: 403 });
  });

  it('allows privileged capabilities for operators', async () => {
    const kernel = bootKernel();
    const record = await kernel.syscall(
      { capability: 'system.sleep', input: { durationMs: 5 } },
      OPERATOR,
    );
    expect(record.state).toBe('succeeded');
    expect((record.result as { requestedMs: number }).requestedMs).toBe(5);
  });

  it('validates input against the capability schema', async () => {
    const kernel = bootKernel();
    await expect(kernel.syscall({ capability: 'text.summarize', input: {} }, ANONYMOUS)).rejects.toMatchObject(
      { code: 'E_BAD_REQUEST' },
    );
    await expect(
      kernel.syscall({ capability: 'text.summarize', input: { text: 'hi', bogus: 1 } }, ANONYMOUS),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });

  it('captures handler failures as failed processes rather than throwing', async () => {
    const registry = new CapabilityRegistry().register({
      name: 'test.boom',
      version: '1.0.0',
      description: 'always throws',
      permission: 'public',
      timeoutMs: 1000,
      input: {},
      handler: async () => {
        throw new KernelError('E_BAD_REQUEST', 'nope');
      },
    });
    const kernel = new Kernel({ store: new MemoryStore(), registry });
    const record = await kernel.syscall({ capability: 'test.boom' }, ANONYMOUS);
    expect(record.state).toBe('failed');
    expect(record.error?.code).toBe('E_BAD_REQUEST');
    expect(record.result).toBeNull();
  });

  it('retries retryable faults up to maxAttempts', async () => {
    let calls = 0;
    const registry = new CapabilityRegistry().register({
      name: 'test.flaky',
      version: '1.0.0',
      description: 'fails once then succeeds',
      permission: 'public',
      timeoutMs: 1000,
      input: {},
      handler: async () => {
        calls++;
        if (calls < 2) throw new KernelError('E_INTERNAL', 'transient');
        return { calls };
      },
    });
    const kernel = new Kernel({ store: new MemoryStore(), registry });
    const record = await kernel.syscall({ capability: 'test.flaky', maxAttempts: 3 }, ANONYMOUS);
    expect(record.state).toBe('succeeded');
    expect(record.attempts).toBe(2);
  });

  it('does not retry non-retryable faults', async () => {
    let calls = 0;
    const registry = new CapabilityRegistry().register({
      name: 'test.invalid',
      version: '1.0.0',
      description: 'always rejects with a contract violation',
      permission: 'public',
      timeoutMs: 1000,
      input: {},
      handler: async () => {
        calls++;
        throw new KernelError('E_BAD_REQUEST', 'permanent');
      },
    });
    const kernel = new Kernel({ store: new MemoryStore(), registry });
    const record = await kernel.syscall({ capability: 'test.invalid', maxAttempts: 3 }, ANONYMOUS);
    expect(record.state).toBe('failed');
    expect(calls).toBe(1);
  });

  it('enforces capability deadlines', async () => {
    const registry = new CapabilityRegistry().register({
      name: 'test.slow',
      version: '1.0.0',
      description: 'exceeds its budget',
      permission: 'public',
      timeoutMs: 20,
      input: {},
      handler: async () => new Promise((resolve) => setTimeout(resolve, 500)),
    });
    const kernel = new Kernel({ store: new MemoryStore(), registry });
    const record = await kernel.syscall({ capability: 'test.slow' }, ANONYMOUS);
    expect(record.state).toBe('failed');
    expect(record.error?.code).toBe('E_TIMEOUT');
  });
});

describe('Process lifecycle', () => {
  it('lists processes newest-first and filters by state', async () => {
    const kernel = bootKernel();
    await kernel.syscall({ capability: 'system.echo' }, ANONYMOUS);
    await kernel.syscall({ capability: 'text.sentiment', input: { text: 'great work' } }, ANONYMOUS);

    const all = await kernel.listProcesses();
    expect(all).toHaveLength(2);
    const succeeded = await kernel.listProcesses({ state: 'succeeded' });
    expect(succeeded).toHaveLength(2);
    const failed = await kernel.listProcesses({ state: 'failed' });
    expect(failed).toHaveLength(0);
  });

  it('reads a process by id and 404s for unknown ids', async () => {
    const kernel = bootKernel();
    const created = await kernel.syscall({ capability: 'system.echo' }, ANONYMOUS);
    const fetched = await kernel.getProcess(created.id);
    expect(fetched.id).toBe(created.id);
    await expect(kernel.getProcess('proc_missing')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('refuses to cancel a terminal process', async () => {
    const kernel = bootKernel();
    const record = await kernel.syscall({ capability: 'system.echo' }, ANONYMOUS);
    await expect(kernel.cancelProcess(record.id, OPERATOR)).rejects.toMatchObject({
      code: 'E_PROCESS_STATE',
      status: 409,
    });
  });

  it('deletes processes', async () => {
    const kernel = bootKernel();
    const record = await kernel.syscall({ capability: 'system.echo' }, ANONYMOUS);
    await kernel.deleteProcess(record.id, OPERATOR);
    await expect(kernel.getProcess(record.id)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('emits an auditable event trail', async () => {
    const kernel = bootKernel();
    await kernel.syscall({ capability: 'system.echo' }, ANONYMOUS);
    const events = await kernel.events.list(20);
    const types = events.map((e) => e.type);
    expect(types).toContain('process.created');
    expect(types).toContain('process.started');
    expect(types).toContain('process.succeeded');
  });

  it('tracks metrics across syscalls', async () => {
    const kernel = bootKernel();
    await kernel.syscall({ capability: 'system.echo' }, ANONYMOUS);
    await kernel.syscall({ capability: 'text.summarize', input: {} }, ANONYMOUS).catch(() => undefined);
    const metrics = kernel.metrics();
    expect(metrics.processesCreated).toBeGreaterThanOrEqual(1);
    expect(metrics.processesSucceeded).toBe(1);
    expect(metrics.scheduler.admitted).toBeGreaterThanOrEqual(1);
  });
});
