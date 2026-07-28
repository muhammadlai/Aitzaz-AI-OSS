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
