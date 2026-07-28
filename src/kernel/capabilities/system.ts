/**
 * System capabilities — introspection and integrity primitives that the OS
 * exposes to processes. These mirror the "system calls" of a conventional
 * kernel: they answer questions about the machine itself.
 */

import type { Capability } from '../capability.js';
import { KernelError } from '../../core/errors.js';

const encoder = new TextEncoder();

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** WebCrypto digest over a UTF-8 string. */
export async function digest(algorithm: 'SHA-256' | 'SHA-384' | 'SHA-512', value: string): Promise<string> {
  const hashed = await crypto.subtle.digest(algorithm, encoder.encode(value));
  return toHex(hashed);
}

/** Deep, order-insensitive structural diff between two JSON values. */
export function diffJson(a: unknown, b: unknown, path = '$'): { path: string; from: unknown; to: unknown }[] {
  if (Object.is(a, b)) return [];
  const aIsObj = typeof a === 'object' && a !== null && !Array.isArray(a);
  const bIsObj = typeof b === 'object' && b !== null && !Array.isArray(b);

  if (aIsObj && bIsObj) {
    const keys = new Set([...Object.keys(a as object), ...Object.keys(b as object)]);
    const out: { path: string; from: unknown; to: unknown }[] = [];
    for (const key of [...keys].sort()) {
      out.push(
        ...diffJson(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
          `${path}.${key}`,
        ),
      );
    }
    return out;
  }

  if (Array.isArray(a) && Array.isArray(b)) {
    const out: { path: string; from: unknown; to: unknown }[] = [];
    const length = Math.max(a.length, b.length);
    for (let i = 0; i < length; i++) {
      out.push(...diffJson(a[i], b[i], `${path}[${i}]`));
    }
    return out;
  }

  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  return [{ path, from: a, to: b }];
}

export const systemCapabilities: Capability[] = [
  {
    name: 'system.echo',
    version: '1.0.0',
    description: 'Returns the supplied payload with kernel execution metadata. Used for liveness probes.',
    permission: 'public',
    timeoutMs: 2_000,
    input: {
      payload: { type: 'object', default: {}, description: 'Arbitrary JSON object echoed back.' },
    },
    handler: async (input, ctx) => ({
      payload: input.payload,
      processId: ctx.processId,
      owner: ctx.owner,
      echoedAt: new Date().toISOString(),
    }),
  },
  {
    name: 'system.hash',
    version: '1.0.0',
    description: 'Computes a cryptographic digest of the supplied value using WebCrypto.',
    permission: 'public',
    timeoutMs: 3_000,
    input: {
      value: { type: 'string', required: true, minLength: 1, maxLength: 1_000_000, description: 'Value to hash.' },
      algorithm: {
        type: 'string',
        enum: ['SHA-256', 'SHA-384', 'SHA-512'],
        default: 'SHA-256',
        description: 'Digest algorithm.',
      },
    },
    handler: async (input) => {
      const algorithm = input.algorithm as 'SHA-256' | 'SHA-384' | 'SHA-512';
      const value = input.value as string;
      return { algorithm, digest: await digest(algorithm, value), length: value.length };
    },
  },
  {
    name: 'system.diff',
    version: '1.0.0',
    description: 'Structural diff between two JSON documents, reported as JSON-path changes.',
    permission: 'public',
    timeoutMs: 5_000,
    input: {
      from: { type: 'object', required: true, description: 'Baseline document.' },
      to: { type: 'object', required: true, description: 'Comparison document.' },
    },
    handler: async (input) => {
      const changes = diffJson(input.from, input.to);
      return { changed: changes.length > 0, changeCount: changes.length, changes };
    },
  },
  {
    name: 'system.sleep',
    version: '1.0.0',
    description: 'Yields for a bounded interval. Exercises scheduler deadlines and cancellation.',
    permission: 'privileged',
    timeoutMs: 30_000,
    input: {
      durationMs: { type: 'integer', min: 1, max: 10_000, default: 100, description: 'Milliseconds to sleep.' },
    },
    handler: async (input, ctx) => {
      const durationMs = input.durationMs as number;
      const startedAt = Date.now();
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          ctx.signal.removeEventListener('abort', onAbort);
          resolve();
        }, durationMs);
        function onAbort(): void {
          clearTimeout(timer);
          reject(new KernelError('E_TIMEOUT', 'Sleep aborted before completion'));
        }
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      });
      return { requestedMs: durationMs, actualMs: Date.now() - startedAt };
    },
  },
];
