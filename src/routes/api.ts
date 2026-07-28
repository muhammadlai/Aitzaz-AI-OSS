/**
 * Public HTTP surface of Nexus AI OS.
 *
 * Versioned under `/api/v1`. Control-plane mutations (cancel, delete) require a
 * privileged principal; read and syscall routes are open unless the invoked
 * capability itself is privileged.
 */

import { KernelError } from '../core/errors.js';
import type { Principal, Priority } from '../core/types.js';
import { isPriority } from '../core/types.js';
import { parseJsonBody, validateObject } from '../core/validate.js';
import type { Kernel } from '../kernel/kernel.js';
import type { PipelineStepSpec } from '../kernel/pipeline.js';
import { requirePrivileged } from '../middleware/auth.js';
import { intParam } from '../middleware/http.js';
import { Router } from './router.js';

export interface ApiEnv {
  kernel: Kernel;
  principal: Principal;
}

const SYSCALL_SCHEMA = {
  capability: { type: 'string' as const, required: true, minLength: 1, maxLength: 128 },
  input: { type: 'object' as const, default: {} },
  priority: { type: 'string' as const, enum: ['low', 'normal', 'high'] as const, default: 'normal' },
  maxAttempts: { type: 'integer' as const, min: 1, max: 5, default: 1 },
  metadata: { type: 'object' as const, default: {} },
};

const VALID_STATES = ['pending', 'running', 'succeeded', 'failed', 'cancelled'];

const MEMORY_PUT_SCHEMA = {
  namespace: { type: 'string' as const, required: true, minLength: 1, maxLength: 63 },
  key: { type: 'string' as const, required: true, minLength: 1, maxLength: 127 },
  value: { type: 'object' as const, required: true },
  tags: { type: 'array' as const, maxItems: 8, default: [] },
  ttlMs: { type: 'integer' as const, min: 1, max: 2_592_000_000 },
};

const PIPELINE_RUN_SCHEMA = {
  name: { type: 'string' as const, maxLength: 100 },
  input: { type: 'object' as const, default: {} },
  steps: { type: 'array' as const, required: true, minItems: 1, maxItems: 16 },
};

const AGENT_SPAWN_SCHEMA = {
  goal: { type: 'string' as const, required: true, minLength: 1, maxLength: 500 },
  name: { type: 'string' as const, maxLength: 100 },
  steps: { type: 'array' as const, required: true, minItems: 1, maxItems: 8 },
  input: { type: 'object' as const, default: {} },
  maxIterations: { type: 'integer' as const, min: 1, max: 8 },
};

const AGENT_SEND_SCHEMA = {
  content: { type: 'string' as const, required: true, minLength: 1, maxLength: 4000 },
  from: { type: 'string' as const, maxLength: 64, default: 'api' },
};

export function buildRouter(): Router<ApiEnv> {
  const router = new Router<ApiEnv>();

  // ---- Discovery -----------------------------------------------------------
  router.get('/', ({ env }) => ({
    name: 'Nexus AI OS',
    release: env.kernel.release,
    environment: env.kernel.environment,
    documentation: '/api/v1',
    health: '/health',
    routes: router.list(),
  }));

  router.get('/api/v1', ({ env }) => ({
    version: 'v1',
    release: env.kernel.release,
    endpoints: router.list(),
    capabilities: env.kernel.registry.names(),
  }));

  // ---- Health --------------------------------------------------------------
  router.get('/health', ({ env }) => ({
    status: 'healthy',
    ...env.kernel.info(),
    checkedAt: new Date().toISOString(),
  }));

  router.get('/api/v1/system/info', ({ env }) => env.kernel.info());

  router.get('/api/v1/system/metrics', ({ env }) => env.kernel.metrics());

  // ---- Capabilities --------------------------------------------------------
  router.get('/api/v1/capabilities', ({ env }) => ({
    count: env.kernel.registry.size,
    capabilities: env.kernel.registry.list(),
  }));

  router.get('/api/v1/capabilities/:name', ({ env, params }) => {
    const name = params.name as string;
    const capability = env.kernel.registry.get(name);
    return {
      name: capability.name,
      version: capability.version,
      description: capability.description,
      permission: capability.permission,
      timeoutMs: capability.timeoutMs,
      input: capability.input,
    };
  });

  // ---- Syscalls ------------------------------------------------------------
  router.post('/api/v1/syscall', async ({ request, env }) => {
    const body = validateObject(SYSCALL_SCHEMA, await parseJsonBody(request));
    const priority = body.priority;
    if (!isPriority(priority)) {
      throw KernelError.badRequest('priority must be one of low, normal, high', { priority });
    }
    const record = await env.kernel.syscall(
      {
        capability: body.capability as string,
        input: body.input as Record<string, unknown>,
        priority: priority as Priority,
        maxAttempts: body.maxAttempts as number,
        metadata: body.metadata as Record<string, unknown>,
      },
      env.principal,
    );
    if (record.state === 'failed' && record.error) {
      throw new KernelError('E_SYSCALL_FAILED', `Capability "${record.capability}" failed`, {
        details: { processId: record.id, cause: record.error },
      });
    }
    return record;
  });

  /** Convenience alias: invoke a capability directly by name. */
  router.post('/api/v1/capabilities/:name/invoke', async ({ request, env, params }) => {
    const name = params.name as string;
    const record = await env.kernel.syscall(
      { capability: name, input: (await parseJsonBody(request)) as Record<string, unknown> },
      env.principal,
    );
    if (record.state === 'failed' && record.error) {
      throw new KernelError('E_SYSCALL_FAILED', `Capability "${name}" failed`, {
        details: { processId: record.id, cause: record.error },
      });
    }
    return record;
  });

  // ---- Processes -----------------------------------------------------------
  router.get('/api/v1/processes', async ({ env, url }) => {
    const limit = intParam(url, 'limit', 50, 200);
    const state = url.searchParams.get('state') ?? undefined;
    if (state && !VALID_STATES.includes(state)) {
      throw KernelError.badRequest(`state must be one of: ${VALID_STATES.join(', ')}`, { state });
    }
    const owner = url.searchParams.get('owner') ?? undefined;
    const processes = await env.kernel.listProcesses({ limit, state, owner });
    return { count: processes.length, limit, processes };
  });

  router.get('/api/v1/processes/:id', ({ env, params }) => env.kernel.getProcess(params.id as string));

  router.post('/api/v1/processes/:id/cancel', ({ env, params }) => {
    requirePrivileged(env.principal);
    return env.kernel.cancelProcess(params.id as string, env.principal);
  });

  router.delete('/api/v1/processes/:id', async ({ env, params }) => {
    requirePrivileged(env.principal);
    await env.kernel.deleteProcess(params.id as string, env.principal);
    return { deleted: true, processId: params.id };
  });

  // ---- Audit ---------------------------------------------------------------
  router.get('/api/v1/events', async ({ env, url }) => {
    const limit = intParam(url, 'limit', 50, 200);
    const events = await env.kernel.events.list(limit);
    return { count: events.length, limit, events };
  });

  // ---- Memory (Phase 3) ----------------------------------------------------
  router.post('/api/v1/memory', async ({ request, env }) => {
    requirePrivileged(env.principal);
    const body = validateObject(MEMORY_PUT_SCHEMA, await parseJsonBody(request));
    const entry = await env.kernel.memory.put({
      namespace: body.namespace as string,
      key: body.key as string,
      value: body.value as Record<string, unknown>,
      tags: body.tags as string[],
      ttlMs: body.ttlMs as number | undefined,
      owner: env.principal.id,
    });
    return { stored: true, entry };
  });

  router.get('/api/v1/memory/:namespace', async ({ env, params, url }) => {
    const limit = intParam(url, 'limit', 50, 100);
    const entries = await env.kernel.memory.list(params.namespace as string, limit);
    return { count: entries.length, limit, entries };
  });

  // Literal "search" segment registered before ":key" so the literal wins.
  router.get('/api/v1/memory/:namespace/search', async ({ env, params, url }) => {
    const limit = intParam(url, 'limit', 25, 100);
    const tagsParam = url.searchParams.get('tags');
    const results = await env.kernel.memory.search({
      namespace: params.namespace as string,
      query: url.searchParams.get('q') ?? undefined,
      tags: tagsParam
        ? tagsParam
            .split(',')
            .map((tag) => tag.trim())
            .filter((tag) => tag.length > 0)
        : undefined,
      limit,
    });
    return { count: results.length, limit, results };
  });

  router.get('/api/v1/memory/:namespace/:key', async ({ env, params }) => {
    const namespace = params.namespace as string;
    const key = params.key as string;
    const entry = await env.kernel.memory.get(namespace, key);
    if (!entry) {
      throw KernelError.notFound(`No memory "${key}" in namespace "${namespace}"`, { namespace, key });
    }
    return entry;
  });

  router.delete('/api/v1/memory/:namespace/:key', async ({ env, params }) => {
    requirePrivileged(env.principal);
    const namespace = params.namespace as string;
    const key = params.key as string;
    const deleted = await env.kernel.memory.forget(namespace, key, env.principal.id);
    if (!deleted) {
      throw KernelError.notFound(`No memory "${key}" in namespace "${namespace}"`, { namespace, key });
    }
    return { deleted: true, namespace, key };
  });

  // ---- Pipelines (Phase 3) -------------------------------------------------
  router.post('/api/v1/pipelines', async ({ request, env }) => {
    const body = validateObject(PIPELINE_RUN_SCHEMA, await parseJsonBody(request));
    return env.kernel.pipelines.run(
      {
        name: body.name as string | undefined,
        input: body.input as Record<string, unknown>,
        steps: body.steps as unknown as PipelineStepSpec[],
      },
      env.principal,
    );
  });

  router.get('/api/v1/pipelines', async ({ env, url }) => {
    const limit = intParam(url, 'limit', 50, 100);
    const pipelines = await env.kernel.pipelines.listRecords(limit);
    return { count: pipelines.length, limit, pipelines };
  });

  router.get('/api/v1/pipelines/:id', ({ env, params }) =>
    env.kernel.pipelines.getRecord(params.id as string),
  );

  // ---- Agents (Phase 3) ----------------------------------------------------
  router.post('/api/v1/agents', async ({ request, env }) => {
    requirePrivileged(env.principal);
    const body = validateObject(AGENT_SPAWN_SCHEMA, await parseJsonBody(request));
    return env.kernel.agents.spawn(
      {
        goal: body.goal as string,
        name: body.name as string | undefined,
        steps: body.steps as unknown as PipelineStepSpec[],
        input: body.input as Record<string, unknown>,
        maxIterations: body.maxIterations as number | undefined,
      },
      env.principal,
    );
  });

  router.get('/api/v1/agents', async ({ env, url }) => {
    const limit = intParam(url, 'limit', 50, 100);
    const agents = await env.kernel.agents.list(limit);
    return { count: agents.length, limit, agents };
  });

  router.get('/api/v1/agents/:id', ({ env, params }) => env.kernel.agents.get(params.id as string));

  router.post('/api/v1/agents/:id/send', async ({ request, env, params }) => {
    requirePrivileged(env.principal);
    const body = validateObject(AGENT_SEND_SCHEMA, await parseJsonBody(request));
    const message = await env.kernel.agents.sendMessage(params.id as string, {
      from: body.from as string,
      content: body.content as string,
    });
    return { delivered: true, message };
  });

  router.post('/api/v1/agents/:id/stop', async ({ env, params }) => {
    requirePrivileged(env.principal);
    const record = await env.kernel.agents.stop(params.id as string, env.principal);
    return { stopped: true, agent: record };
  });

  return router;
}
