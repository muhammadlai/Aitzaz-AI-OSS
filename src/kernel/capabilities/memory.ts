/**
 * Memory capabilities — the data-plane syscalls of the OS. They expose the
 * kernel memory engine to processes: writes are privileged (they mutate the
 * principal-visible world), reads and search are public, mirroring the policy
 * of the process catalogue.
 */

import { KernelError } from '../../core/errors.js';
import type { Capability } from '../capability.js';
import type { MemoryEngine } from '../memory.js';

const NAMESPACE = {
  type: 'string' as const,
  required: true,
  minLength: 1,
  maxLength: 63,
  description: 'Memory namespace; lowercase letters, digits and dashes.',
};

const KEY = {
  type: 'string' as const,
  required: true,
  minLength: 1,
  maxLength: 127,
  description: 'Entry key within the namespace.',
};

export function memoryCapabilities(memory: MemoryEngine): Capability[] {
  return [
    {
      name: 'memory.put',
      version: '1.0.0',
      description: 'Stores a JSON object under a namespaced key with optional tags and TTL.',
      permission: 'privileged',
      timeoutMs: 5_000,
      input: {
        namespace: NAMESPACE,
        key: KEY,
        value: { type: 'object', required: true, description: 'JSON object to remember.' },
        tags: { type: 'array', maxItems: 8, default: [], description: 'Lowercase search tags.' },
        ttlMs: {
          type: 'integer',
          min: 1,
          max: 2_592_000_000,
          description: 'Optional time to live in milliseconds (max 30 days).',
        },
      },
      handler: async (input, ctx) => {
        const entry = await memory.put({
          namespace: input.namespace as string,
          key: input.key as string,
          value: input.value as Record<string, unknown>,
          tags: input.tags as string[],
          ttlMs: input.ttlMs as number | undefined,
          owner: ctx.owner,
        });
        ctx.log('memory stored', { namespace: entry.namespace, key: entry.key });
        return { stored: true, entry };
      },
    },
    {
      name: 'memory.get',
      version: '1.0.0',
      description: 'Reads a single memory entry by namespace and key.',
      permission: 'public',
      timeoutMs: 3_000,
      input: { namespace: NAMESPACE, key: KEY },
      handler: async (input) => {
        const namespace = input.namespace as string;
        const key = input.key as string;
        const entry = await memory.get(namespace, key);
        if (!entry) {
          throw KernelError.notFound(`No memory "${key}" in namespace "${namespace}"`, { namespace, key });
        }
        return { entry };
      },
    },
    {
      name: 'memory.search',
      version: '1.0.0',
      description: 'Lexical search across a namespace: query tokens match key, tags and value content.',
      permission: 'public',
      timeoutMs: 5_000,
      input: {
        namespace: NAMESPACE,
        query: { type: 'string', maxLength: 200, description: 'Free-text query; omit to list all.' },
        tags: { type: 'array', maxItems: 8, description: 'Only entries carrying all of these tags.' },
        limit: { type: 'integer', min: 1, max: 100, default: 25, description: 'Maximum hits.' },
      },
      handler: async (input) => {
        const results = await memory.search({
          namespace: input.namespace as string,
          query: input.query as string | undefined,
          tags: input.tags as string[] | undefined,
          limit: input.limit as number,
        });
        return { count: results.length, results };
      },
    },
    {
      name: 'memory.forget',
      version: '1.0.0',
      description: 'Deletes a memory entry by namespace and key.',
      permission: 'privileged',
      timeoutMs: 3_000,
      input: { namespace: NAMESPACE, key: KEY },
      handler: async (input, ctx) => {
        const namespace = input.namespace as string;
        const key = input.key as string;
        const removed = await memory.forget(namespace, key, ctx.owner);
        if (!removed) {
          throw KernelError.notFound(`No memory "${key}" in namespace "${namespace}"`, { namespace, key });
        }
        return { deleted: true, namespace, key };
      },
    },
  ];
}
