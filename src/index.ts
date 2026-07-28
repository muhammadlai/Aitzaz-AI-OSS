/**
 * Cloudflare Worker entrypoint for Nexus AI OS.
 *
 * Boots (or reuses) the kernel for the isolate, authenticates the caller,
 * dispatches through the router and normalises every outcome into the standard
 * JSON envelope.
 */

import { newRequestId } from './core/ids.js';
import type { Env } from './core/types.js';
import { AgentRuntime } from './kernel/agents.js';
import { CapabilityRegistry } from './kernel/capability.js';
import { agentCapabilities } from './kernel/capabilities/agents.js';
import { memoryCapabilities } from './kernel/capabilities/memory.js';
import { pipelineCapabilities } from './kernel/capabilities/pipeline.js';
import { systemCapabilities } from './kernel/capabilities/system.js';
import { textCapabilities } from './kernel/capabilities/text.js';
import { Kernel } from './kernel/kernel.js';
import { createMemoryEngine } from './kernel/memory.js';
import { PipelineEngine } from './kernel/pipeline.js';
import { authenticate } from './middleware/auth.js';
import { json, jsonError, notFound, preflight, type ResponseMeta } from './middleware/http.js';
import { buildRouter, type ApiEnv } from './routes/api.js';
import { createStore } from './storage/store.js';

/** Registry factory — exported so tests can boot an identical kernel. */
export function createRegistry(): CapabilityRegistry {
  return new CapabilityRegistry().registerAll([...systemCapabilities, ...textCapabilities]);
}

export function createKernel(env: Env): Kernel {
  const kernel = new Kernel({
    store: createStore(env.NEXUS_KV),
    registry: createRegistry(),
    release: env.RELEASE ?? '0.1.0',
    environment: env.ENVIRONMENT ?? 'development',
  });
  // Phase 3 data plane: memory engine + its syscalls, composed after the
  // kernel exists so the capabilities close over the live engine.
  const memory = createMemoryEngine(env.NEXUS_KV, kernel.events);
  kernel.attachMemory(memory);
  kernel.registry.registerAll(memoryCapabilities(memory));
  // Phase 3 orchestration: pipelines chain capabilities as first-class
  // processes and persist their run records through the memory engine.
  const pipelines = new PipelineEngine(kernel, memory);
  kernel.attachPipelines(pipelines);
  kernel.registry.registerAll(pipelineCapabilities(pipelines));
  // Phase 3 multi-agent runtime: goal-driven agents iterate their plan
  // through the pipeline engine under a hard iteration budget.
  const agents = new AgentRuntime(kernel, pipelines, memory);
  kernel.attachAgents(agents);
  kernel.registry.registerAll(agentCapabilities(agents));
  return kernel;
}

/**
 * Kernels are cached per isolate so scheduler state and metrics survive across
 * requests; the cache is keyed on the binding identity to stay correct if the
 * runtime hands us a different environment.
 */
let cachedKernel: Kernel | null = null;
let cachedKey: unknown = null;

function getKernel(env: Env): Kernel {
  const key = env.NEXUS_KV ?? env.ENVIRONMENT ?? 'default';
  if (!cachedKernel || cachedKey !== key) {
    cachedKernel = createKernel(env);
    cachedKey = key;
  }
  return cachedKernel;
}

const router = buildRouter();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const meta: ResponseMeta = { requestId: newRequestId(), startedAt: Date.now() };

    if (request.method === 'OPTIONS') return preflight(meta);

    try {
      const url = new URL(request.url);
      const kernel = getKernel(env);
      const principal = authenticate(request, env.NEXUS_API_KEY);
      const matched = router.resolve(request.method, url.pathname);

      if (!matched) return notFound(url.pathname, meta, router.list());

      const apiEnv: ApiEnv = { kernel, principal };
      const data = await matched.handler({ request, url, params: matched.params, env: apiEnv });
      const status = request.method === 'POST' && url.pathname.endsWith('/syscall') ? 201 : 200;
      return json(data, meta, status);
    } catch (err) {
      return jsonError(err, meta);
    }
  },
} satisfies ExportedHandler<Env>;
