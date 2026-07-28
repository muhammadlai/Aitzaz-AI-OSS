import { describe, expect, it } from 'vitest';
import { Kernel } from '../src/kernel/kernel.js';
import { CapabilityRegistry } from '../src/kernel/capability.js';
import { memoryCapabilities } from '../src/kernel/capabilities/memory.js';
import { systemCapabilities } from '../src/kernel/capabilities/system.js';
import {
  LocalMemoryBackend,
  MemoryEngine,
  tokenize,
  type MemoryEngineOptions,
} from '../src/kernel/memory.js';
import { MemoryStore } from '../src/storage/store.js';
import { ANONYMOUS, type Principal } from '../src/core/types.js';

const OPERATOR: Principal = { id: 'operator', privileged: true };

/** Same sleep shape the kernel itself uses (no Node typings in this project). */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function bootMemory(options: MemoryEngineOptions = {}): { kernel: Kernel; memory: MemoryEngine } {
  const kernel = new Kernel({
    store: new MemoryStore(),
    registry: new CapabilityRegistry().registerAll([...systemCapabilities]),
    release: 'test',
    environment: 'test',
  });
  const memory = new MemoryEngine(new LocalMemoryBackend(), kernel.events, options);
  kernel.attachMemory(memory);
  kernel.registry.registerAll(memoryCapabilities(memory));
  return { kernel, memory };
}

describe('tokenize', () => {
  it('splits on non-alphanumerics and lowercases', () => {
    expect(tokenize('User-Prefs: Dark Mode!')).toEqual(['user', 'prefs', 'dark', 'mode']);
    expect(tokenize('')).toEqual([]);
  });
});

describe('MemoryEngine put/get', () => {
  it('round-trips an entry with tags', async () => {
    const { memory } = bootMemory();
    const stored = await memory.put({
      namespace: 'agent-alpha',
      key: 'profile',
      value: { name: 'Alpha', role: 'planner' },
      tags: ['agent', 'core'],
      owner: 'tester',
    });
    expect(stored.id).toMatch(/^mem_/);
    expect(stored.expiresAt).toBeNull();

    const fetched = await memory.get('agent-alpha', 'profile');
    expect(fetched).not.toBeNull();
    expect(fetched?.value).toEqual({ name: 'Alpha', role: 'planner' });
    expect(fetched?.tags).toEqual(['agent', 'core']);
    expect(fetched?.owner).toBe('tester');
  });

  it('upserts in place, preserving id and createdAt', async () => {
    const { memory } = bootMemory();
    const first = await memory.put({ namespace: 'ns', key: 'k', value: { v: 1 }, owner: 'tester' });
    const second = await memory.put({ namespace: 'ns', key: 'k', value: { v: 2 }, owner: 'tester' });
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt);
    expect((await memory.get('ns', 'k'))?.value).toEqual({ v: 2 });
  });

  it('keeps namespaces isolated', async () => {
    const { memory } = bootMemory();
    await memory.put({ namespace: 'one', key: 'k', value: { side: 1 }, owner: 'tester' });
    expect(await memory.get('two', 'k')).toBeNull();
    expect((await memory.get('one', 'k'))?.value).toEqual({ side: 1 });
  });

  it('rejects malformed namespaces, keys and tags', async () => {
    const { memory } = bootMemory();
    await expect(
      memory.put({ namespace: 'Bad_Name', key: 'k', value: {}, owner: 't' }),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      memory.put({ namespace: 'ok', key: 'bad key!', value: {}, owner: 't' }),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      memory.put({ namespace: 'ok', key: 'k', value: {}, tags: ['UPPER'], owner: 't' }),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });

  it('rejects non-object and oversized values', async () => {
    const { memory } = bootMemory();
    await expect(
      memory.put({ namespace: 'ns', key: 'k', value: [1, 2] as unknown as Record<string, unknown>, owner: 't' }),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    const big = { blob: 'x'.repeat(70 * 1024) };
    await expect(memory.put({ namespace: 'ns', key: 'k', value: big, owner: 't' })).rejects.toMatchObject({
      code: 'E_BAD_REQUEST',
    });
  });

  it('expires entries after their TTL', async () => {
    const { memory } = bootMemory();
    await memory.put({ namespace: 'ns', key: 'ephemeral', value: { v: 1 }, ttlMs: 25, owner: 't' });
    expect(await memory.get('ns', 'ephemeral')).not.toBeNull();
    await sleep(40);
    expect(await memory.get('ns', 'ephemeral')).toBeNull();
  });

  it('excludes expired entries from list and search', async () => {
    const { memory } = bootMemory();
    await memory.put({ namespace: 'ns', key: 'old', value: { v: 'stale' }, ttlMs: 10, owner: 't' });
    await memory.put({ namespace: 'ns', key: 'fresh', value: { v: 'stale' }, owner: 't' });
    await sleep(25);
    expect((await memory.list('ns')).map((e) => e.key)).toEqual(['fresh']);
    const hits = await memory.search({ namespace: 'ns', query: 'stale' });
    expect(hits.map((h) => h.entry.key)).toEqual(['fresh']);
  });

  it('evicts the least recently updated entries beyond capacity', async () => {
    const { memory } = bootMemory({ capacityPerNamespace: 3 });
    await memory.put({ namespace: 'ns', key: 'a', value: {}, owner: 't' });
    await sleep(2);
    await memory.put({ namespace: 'ns', key: 'b', value: {}, owner: 't' });
    await sleep(2);
    await memory.put({ namespace: 'ns', key: 'c', value: {}, owner: 't' });
    await sleep(2);
    await memory.put({ namespace: 'ns', key: 'd', value: {}, owner: 't' });
    const keys = (await memory.list('ns', 10)).map((e) => e.key).sort();
    expect(keys).toEqual(['b', 'c', 'd']);
  });
});

describe('MemoryEngine list/forget', () => {
  it('lists newest-updated first with a clamped limit', async () => {
    const { memory } = bootMemory();
    await memory.put({ namespace: 'ns', key: 'first', value: {}, owner: 't' });
    await sleep(2);
    await memory.put({ namespace: 'ns', key: 'second', value: {}, owner: 't' });
    expect((await memory.list('ns')).map((e) => e.key)).toEqual(['second', 'first']);
    expect(await memory.list('ns', 1)).toHaveLength(1);
    await expect(memory.list('ns', 0)).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });

  it('forgets entries and reports misses', async () => {
    const { memory } = bootMemory();
    await memory.put({ namespace: 'ns', key: 'k', value: {}, owner: 't' });
    expect(await memory.forget('ns', 'k')).toBe(true);
    expect(await memory.forget('ns', 'k')).toBe(false);
    expect(await memory.get('ns', 'k')).toBeNull();
  });

  it('emits auditable events for writes and deletes', async () => {
    const { kernel, memory } = bootMemory();
    await memory.put({ namespace: 'ns', key: 'k', value: { v: 1 }, owner: 'tester' });
    await memory.forget('ns', 'k', 'tester');
    const types = (await kernel.events.list(50)).map((e) => e.type);
    expect(types).toContain('memory.put');
    expect(types).toContain('memory.forget');
  });
});

describe('MemoryEngine search', () => {
  async function seed(memory: MemoryEngine): Promise<void> {
    await memory.put({
      namespace: 'docs',
      key: 'release-plan',
      value: { title: 'Release plan', body: 'Milestones and rollout gates' },
      tags: ['planning'],
      owner: 't',
    });
    await sleep(2);
    await memory.put({
      namespace: 'docs',
      key: 'incident-7',
      value: { title: 'Incident 7', body: 'The release pipeline stalled on release day' },
      tags: ['ops'],
      owner: 't',
    });
  }

  it('ranks key matches above value-content matches', async () => {
    const { memory } = bootMemory();
    await seed(memory);
    const hits = await memory.search({ namespace: 'docs', query: 'release' });
    expect(hits[0]?.entry.key).toBe('release-plan');
    expect(hits[1]?.entry.key).toBe('incident-7');
    expect(hits[0]?.score).toBeGreaterThan(hits[1]?.score ?? 0);
  });

  it('filters by required tags and returns entries without a query', async () => {
    const { memory } = bootMemory();
    await seed(memory);
    const tagged = await memory.search({ namespace: 'docs', tags: ['ops'] });
    expect(tagged.map((h) => h.entry.key)).toEqual(['incident-7']);
    const all = await memory.search({ namespace: 'docs' });
    expect(all).toHaveLength(2);
    expect(all[0]?.entry.key).toBe('incident-7'); // newest first
  });

  it('respects the limit and validates the query length', async () => {
    const { memory } = bootMemory();
    await seed(memory);
    expect(await memory.search({ namespace: 'docs', limit: 1 })).toHaveLength(1);
    await expect(
      memory.search({ namespace: 'docs', query: 'x'.repeat(201) }),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });
});

describe('memory capabilities via syscalls', () => {
  it('denies memory.put to anonymous principals', async () => {
    const { kernel } = bootMemory();
    await expect(
      kernel.syscall(
        { capability: 'memory.put', input: { namespace: 'ns', key: 'k', value: {} } },
        ANONYMOUS,
      ),
    ).rejects.toMatchObject({ code: 'E_CAPABILITY_DENIED', status: 403 });
  });

  it('supports a put → get round trip across principals', async () => {
    const { kernel } = bootMemory();
    const put = await kernel.syscall(
      { capability: 'memory.put', input: { namespace: 'kb', key: 'fact-1', value: { fact: 'water is wet' }, tags: ['facts'] } },
      OPERATOR,
    );
    expect(put.state).toBe('succeeded');

    // Reads are public: the anonymous principal can recall what was stored.
    const got = await kernel.syscall({ capability: 'memory.get', input: { namespace: 'kb', key: 'fact-1' } }, ANONYMOUS);
    expect(got.state).toBe('succeeded');
    expect(((got.result as { entry: { value: unknown } }).entry.value as { fact: string }).fact).toBe('water is wet');
  });

  it('fails memory.get processes cleanly for missing keys', async () => {
    const { kernel } = bootMemory();
    const record = await kernel.syscall({ capability: 'memory.get', input: { namespace: 'kb', key: 'nope' } }, ANONYMOUS);
    expect(record.state).toBe('failed');
    expect(record.error?.code).toBe('E_NOT_FOUND');
  });

  it('searches through the syscall surface', async () => {
    const { kernel } = bootMemory();
    await kernel.syscall(
      { capability: 'memory.put', input: { namespace: 'kb', key: 'deploy-notes', value: { text: 'freeze window on fridays' } } },
      OPERATOR,
    );
    const found = await kernel.syscall(
      { capability: 'memory.search', input: { namespace: 'kb', query: 'freeze' } },
      ANONYMOUS,
    );
    expect(found.state).toBe('succeeded');
    expect((found.result as { count: number }).count).toBe(1);
  });

  it('validates capability input against the schema', async () => {
    const { kernel } = bootMemory();
    await expect(
      kernel.syscall({ capability: 'memory.put', input: { namespace: 'ns', key: 'k' } }, OPERATOR),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
    await expect(
      kernel.syscall(
        { capability: 'memory.put', input: { namespace: 'ns', key: 'k', value: {}, bogus: 1 } },
        OPERATOR,
      ),
    ).rejects.toMatchObject({ code: 'E_BAD_REQUEST' });
  });

  it('forgets through the privileged syscall', async () => {
    const { kernel } = bootMemory();
    await kernel.syscall(
      { capability: 'memory.put', input: { namespace: 'kb', key: 'tmp', value: {} } },
      OPERATOR,
    );
    const removed = await kernel.syscall(
      { capability: 'memory.forget', input: { namespace: 'kb', key: 'tmp' } },
      OPERATOR,
    );
    expect(removed.state).toBe('succeeded');
    const missing = await kernel.syscall({ capability: 'memory.get', input: { namespace: 'kb', key: 'tmp' } }, ANONYMOUS);
    expect(missing.state).toBe('failed');
  });
});
