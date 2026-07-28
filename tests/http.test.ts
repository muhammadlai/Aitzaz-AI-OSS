import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index.js';
import type { Env } from '../src/core/types.js';
import { resetFallbackStore } from '../src/storage/store.js';

const API_KEY = 'test-secret-key';

const env: Env = { ENVIRONMENT: 'test', RELEASE: 'test', NEXUS_API_KEY: API_KEY };

async function call(
  path: string,
  init: RequestInit & { key?: string } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  if (init.key) headers.set('authorization', `Bearer ${init.key}`);
  const request = new Request(`https://nexus.test${path}`, { ...init, headers });
  const response = await worker.fetch(request, env);
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    headers: response.headers,
  };
}

beforeEach(() => {
  resetFallbackStore();
});

describe('service discovery', () => {
  it('serves the root index', async () => {
    const res = await call('/');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.name).toBe('Nexus AI OS');
    expect(Array.isArray(res.body.data.routes)).toBe(true);
  });

  it('serves health with kernel metrics', async () => {
    const res = await call('/health');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('healthy');
    expect(res.body.data.capabilities).toBeGreaterThan(0);
    expect(res.body.data.metrics.scheduler.concurrency).toBeGreaterThan(0);
  });

  it('serves the v1 index', async () => {
    const res = await call('/api/v1');
    expect(res.status).toBe(200);
    expect(res.body.data.version).toBe('v1');
  });

  it('attaches request id and security headers', async () => {
    const res = await call('/health');
    expect(res.headers.get('x-request-id')).toMatch(/^req_/);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('answers CORS preflight', async () => {
    const res = await call('/api/v1/syscall', { method: 'OPTIONS' });
    expect(res.status).toBe(204);
  });
});

describe('routing errors', () => {
  it('returns a structured 404 for unknown routes', async () => {
    const res = await call('/definitely/not/here');
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe('E_NOT_FOUND');
    expect(res.body.error.details.routes.length).toBeGreaterThan(0);
  });

  it('returns 405 when the path exists under another method', async () => {
    const res = await call('/api/v1/syscall');
    expect(res.status).toBe(405);
    expect(res.body.error.details.allowed).toContain('POST');
  });
});

describe('capabilities API', () => {
  it('lists capabilities with their schemas', async () => {
    const res = await call('/api/v1/capabilities');
    expect(res.status).toBe(200);
    expect(res.body.data.count).toBeGreaterThanOrEqual(8);
    expect(res.body.data.capabilities[0].input).toBeDefined();
  });

  it('describes a single capability', async () => {
    const res = await call('/api/v1/capabilities/text.summarize');
    expect(res.status).toBe(200);
    expect(res.body.data.permission).toBe('public');
  });

  it('404s for an unknown capability', async () => {
    const res = await call('/api/v1/capabilities/no.such.thing');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('E_CAPABILITY_UNKNOWN');
  });
});

describe('syscall API', () => {
  it('executes a syscall and returns 201 with the process record', async () => {
    const res = await call('/api/v1/syscall', {
      method: 'POST',
      body: JSON.stringify({ capability: 'system.echo', input: { payload: { a: 1 } } }),
    });
    expect(res.status).toBe(201);
    expect(res.body.data.state).toBe('succeeded');
    expect(res.body.data.id).toMatch(/^proc_/);
  });

  it('rejects malformed JSON', async () => {
    const res = await call('/api/v1/syscall', { method: 'POST', body: '{not json' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('E_BAD_REQUEST');
  });

  it('rejects a missing capability field', async () => {
    const res = await call('/api/v1/syscall', { method: 'POST', body: JSON.stringify({}) });
    expect(res.status).toBe(400);
  });

  it('surfaces capability validation failures as 400', async () => {
    const res = await call('/api/v1/syscall', {
      method: 'POST',
      body: JSON.stringify({ capability: 'text.summarize', input: {} }),
    });
    expect(res.status).toBe(400);
  });

  it('invokes a capability through the alias route', async () => {
    const res = await call('/api/v1/capabilities/text.sentiment/invoke', {
      method: 'POST',
      body: JSON.stringify({ text: 'this is excellent and wonderful' }),
    });
    expect(res.status).toBe(200);
    expect(res.body.data.result.label).toBe('positive');
  });

  it('denies privileged capabilities without a key', async () => {
    const res = await call('/api/v1/syscall', {
      method: 'POST',
      body: JSON.stringify({ capability: 'system.sleep', input: { durationMs: 5 } }),
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('E_CAPABILITY_DENIED');
  });

  it('allows privileged capabilities with a valid key', async () => {
    const res = await call('/api/v1/syscall', {
      method: 'POST',
      key: API_KEY,
      body: JSON.stringify({ capability: 'system.sleep', input: { durationMs: 5 } }),
    });
    expect(res.status).toBe(201);
    expect(res.body.data.state).toBe('succeeded');
  });

  it('rejects an invalid key with 401', async () => {
    const res = await call('/health', { key: 'wrong-key-value-x' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('E_UNAUTHORIZED');
  });
});

describe('process API', () => {
  it('lists and reads processes created by syscalls', async () => {
    const created = await call('/api/v1/syscall', {
      method: 'POST',
      body: JSON.stringify({ capability: 'system.echo' }),
    });
    const id = created.body.data.id as string;

    const list = await call('/api/v1/processes');
    expect(list.status).toBe(200);
    expect(list.body.data.count).toBeGreaterThanOrEqual(1);

    const read = await call(`/api/v1/processes/${id}`);
    expect(read.status).toBe(200);
    expect(read.body.data.id).toBe(id);
  });

  it('validates list query parameters', async () => {
    expect((await call('/api/v1/processes?limit=abc')).status).toBe(400);
    expect((await call('/api/v1/processes?state=bogus')).status).toBe(400);
    expect((await call('/api/v1/processes?limit=5&state=succeeded')).status).toBe(200);
  });

  it('404s on an unknown process id', async () => {
    const res = await call('/api/v1/processes/proc_missing');
    expect(res.status).toBe(404);
  });

  it('requires a privileged key to delete a process', async () => {
    const created = await call('/api/v1/syscall', {
      method: 'POST',
      body: JSON.stringify({ capability: 'system.echo' }),
    });
    const id = created.body.data.id as string;

    const denied = await call(`/api/v1/processes/${id}`, { method: 'DELETE' });
    expect(denied.status).toBe(403);

    const allowed = await call(`/api/v1/processes/${id}`, { method: 'DELETE', key: API_KEY });
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.deleted).toBe(true);

    expect((await call(`/api/v1/processes/${id}`)).status).toBe(404);
  });
});

describe('memory API (Phase 3)', () => {
  it('requires a privileged key to write memory', async () => {
    const res = await call('/api/v1/memory', {
      method: 'POST',
      body: JSON.stringify({ namespace: 'http-mem', key: 'k1', value: { v: 1 } }),
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('E_FORBIDDEN');
  });

  it('writes and reads memory round trip with a key', async () => {
    const stored = await call('/api/v1/memory', {
      method: 'POST',
      key: API_KEY,
      body: JSON.stringify({
        namespace: 'http-mem',
        key: 'k1',
        value: { color: 'green' },
        tags: ['prefs'],
      }),
    });
    expect(stored.status).toBe(200);
    expect(stored.body.data.stored).toBe(true);
    expect(stored.body.data.entry.id).toMatch(/^mem_/);

    const fetched = await call('/api/v1/memory/http-mem/k1');
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.value).toEqual({ color: 'green' });

    const list = await call('/api/v1/memory/http-mem');
    expect(list.status).toBe(200);
    expect(list.body.data.count).toBeGreaterThanOrEqual(1);
  });

  it('404s for missing entries and validates the body', async () => {
    const missing = await call('/api/v1/memory/http-mem/definitely-missing');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('E_NOT_FOUND');

    const invalid = await call('/api/v1/memory', {
      method: 'POST',
      key: API_KEY,
      body: JSON.stringify({ namespace: 'http-mem', key: 'k2' }),
    });
    expect(invalid.status).toBe(400);
  });

  it('searches a namespace via the literal search route', async () => {
    await call('/api/v1/memory', {
      method: 'POST',
      key: API_KEY,
      body: JSON.stringify({
        namespace: 'http-search',
        key: 'ops-runbook',
        value: { body: 'restart the edge scheduler first' },
        tags: ['ops'],
      }),
    });
    const hits = await call('/api/v1/memory/http-search/search?q=scheduler&tags=ops');
    expect(hits.status).toBe(200);
    expect(hits.body.data.count).toBe(1);
    expect(hits.body.data.results[0].entry.key).toBe('ops-runbook');

    // The literal "search" segment must not be shadowed by the :key route.
    const empty = await call('/api/v1/memory/http-empty/search');
    expect(empty.status).toBe(200);
    expect(empty.body.data.count).toBe(0);
  });

  it('deletes entries with a key and rejects anonymous deletes', async () => {
    await call('/api/v1/memory', {
      method: 'POST',
      key: API_KEY,
      body: JSON.stringify({ namespace: 'http-del', key: 'tmp', value: {} }),
    });
    const denied = await call('/api/v1/memory/http-del/tmp', { method: 'DELETE' });
    expect(denied.status).toBe(403);

    const deleted = await call('/api/v1/memory/http-del/tmp', { method: 'DELETE', key: API_KEY });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toBe(true);
    expect((await call('/api/v1/memory/http-del/tmp')).status).toBe(404);
  });

  it('exposes the memory syscalls in the capability registry', async () => {
    const res = await call('/api/v1/capabilities');
    const names = res.body.data.capabilities.map((c: { name: string }) => c.name);
    expect(names).toContain('memory.put');
    expect(names).toContain('memory.get');
    expect(names).toContain('memory.search');
    expect(names).toContain('memory.forget');

    const descriptor = await call('/api/v1/capabilities/memory.put');
    expect(descriptor.status).toBe(200);
    expect(descriptor.body.data.permission).toBe('privileged');
  });
});

describe('pipeline API (Phase 3)', () => {
  it('runs a public pipeline anonymously and returns the record', async () => {
    const res = await call('/api/v1/pipelines', {
      method: 'POST',
      body: JSON.stringify({
        name: 'http-chain',
        steps: [
          { id: 'h1', capability: 'system.hash', input: { value: 'payload' } },
          { id: 'h2', capability: 'system.hash', input: { value: '{{ steps.h1.result.digest }}' } },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.body.data.id).toMatch(/^pipe_/);
    expect(res.body.data.state).toBe('succeeded');
    expect(res.body.data.steps).toHaveLength(2);

    const list = await call('/api/v1/pipelines');
    expect(list.status).toBe(200);
    expect(list.body.data.pipelines.some((p: { id: string }) => p.id === res.body.data.id)).toBe(true);

    const fetched = await call(`/api/v1/pipelines/${res.body.data.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.name).toBe('http-chain');
  });

  it('authorises privileged steps against the caller', async () => {
    const res = await call('/api/v1/pipelines', {
      method: 'POST',
      body: JSON.stringify({
        steps: [{ id: 'nap', capability: 'system.sleep', input: { durationMs: 5 } }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.body.data.state).toBe('failed');
    expect(res.body.data.steps[0].error.code).toBe('E_CAPABILITY_DENIED');
  });

  it('rejects invalid specs and reports missing runs', async () => {
    const empty = await call('/api/v1/pipelines', {
      method: 'POST',
      body: JSON.stringify({ steps: [] }),
    });
    expect(empty.status).toBe(400);

    const nested = await call('/api/v1/pipelines', {
      method: 'POST',
      body: JSON.stringify({ steps: [{ id: 'self', capability: 'pipeline.run' }] }),
    });
    expect(nested.status).toBe(400);

    const missing = await call('/api/v1/pipelines/pipe_missing');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('E_NOT_FOUND');
  });

  it('exposes pipeline.run in the registry and via the syscall route', async () => {
    const caps = await call('/api/v1/capabilities/pipeline.run');
    expect(caps.status).toBe(200);
    expect(caps.body.data.permission).toBe('public');

    const syscall = await call('/api/v1/syscall', {
      method: 'POST',
      body: JSON.stringify({
        capability: 'pipeline.run',
        input: { steps: [{ id: 'e', capability: 'system.echo' }] },
      }),
    });
    expect(syscall.status).toBe(201);
    expect(syscall.body.data.result.state).toBe('succeeded');
  });
});

describe('agent API (Phase 3)', () => {
  const ECHO_STEP = { id: 'ping', capability: 'system.echo', input: { payload: { ok: true } } };

  it('requires a privileged key to spawn agents', async () => {
    const res = await call('/api/v1/agents', {
      method: 'POST',
      body: JSON.stringify({ goal: 'anonymous attempt', steps: [ECHO_STEP] }),
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('E_FORBIDDEN');
  });

  it('spawns an agent with a key and exposes it publicly', async () => {
    const spawned = await call('/api/v1/agents', {
      method: 'POST',
      key: API_KEY,
      body: JSON.stringify({ goal: 'http agent', name: 'webby', steps: [ECHO_STEP], maxIterations: 2 }),
    });
    expect(spawned.status).toBe(200);
    expect(spawned.body.data.id).toMatch(/^agent_/);
    expect(spawned.body.data.state).toBe('succeeded');
    expect(spawned.body.data.iterations).toHaveLength(1);

    const list = await call('/api/v1/agents');
    expect(list.status).toBe(200);
    expect(list.body.data.agents.some((a: { id: string }) => a.id === spawned.body.data.id)).toBe(true);

    const fetched = await call(`/api/v1/agents/${spawned.body.data.id}`);
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.goal).toBe('http agent');

    // Terminal agents reject further control-plane traffic.
    const send = await call(`/api/v1/agents/${spawned.body.data.id}/send`, {
      method: 'POST',
      key: API_KEY,
      body: JSON.stringify({ content: 'anyone there?' }),
    });
    expect(send.status).toBe(409);
    expect(send.body.error.code).toBe('E_PROCESS_STATE');

    const stop = await call(`/api/v1/agents/${spawned.body.data.id}/stop`, { method: 'POST', key: API_KEY });
    expect(stop.status).toBe(409);
  });

  it('validates spawn input and reports missing agents', async () => {
    const invalid = await call('/api/v1/agents', {
      method: 'POST',
      key: API_KEY,
      body: JSON.stringify({ steps: [ECHO_STEP] }),
    });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('E_BAD_REQUEST');

    const deniedSend = await call('/api/v1/agents/agent_missing/send', {
      method: 'POST',
      body: JSON.stringify({ content: 'hi' }),
    });
    expect(deniedSend.status).toBe(403); // control-plane routes stay privileged

    const missing = await call('/api/v1/agents/agent_missing');
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('E_NOT_FOUND');
  });

  it('exposes the agent syscalls in the registry', async () => {
    const res = await call('/api/v1/capabilities/agent.spawn');
    expect(res.status).toBe(200);
    expect(res.body.data.permission).toBe('privileged');
  });
});

describe('observability API', () => {
  it('exposes the event trail', async () => {
    await call('/api/v1/syscall', { method: 'POST', body: JSON.stringify({ capability: 'system.echo' }) });
    const res = await call('/api/v1/events');
    expect(res.status).toBe(200);
    expect(res.body.data.count).toBeGreaterThan(0);
  });

  it('exposes system info and metrics', async () => {
    expect((await call('/api/v1/system/info')).status).toBe(200);
    const metrics = await call('/api/v1/system/metrics');
    expect(metrics.status).toBe(200);
    expect(metrics.body.data.scheduler).toBeDefined();
  });
});
