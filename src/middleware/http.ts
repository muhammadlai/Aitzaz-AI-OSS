/**
 * HTTP transport helpers: consistent JSON envelopes, CORS, security headers and
 * request identity. Every response the Worker emits passes through here, so the
 * contract stays uniform across success and failure paths.
 */

import { KernelError, toKernelError } from '../core/errors.js';

export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
};

export const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type,authorization,x-api-key',
  'access-control-max-age': '86400',
};

export interface ResponseMeta {
  requestId: string;
  startedAt: number;
}

function baseHeaders(meta: ResponseMeta): Record<string, string> {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-request-id': meta.requestId,
    'x-response-time': `${Date.now() - meta.startedAt}ms`,
    ...SECURITY_HEADERS,
    ...CORS_HEADERS,
  };
}

/** Successful JSON envelope: `{ ok: true, data, meta }`. */
export function json(data: unknown, meta: ResponseMeta, status = 200): Response {
  return new Response(
    JSON.stringify(
      {
        ok: true,
        data,
        meta: { requestId: meta.requestId, durationMs: Date.now() - meta.startedAt },
      },
      null,
      2,
    ),
    { status, headers: baseHeaders(meta) },
  );
}

/** Failure envelope: `{ ok: false, error, meta }`. */
export function jsonError(err: unknown, meta: ResponseMeta): Response {
  const kernelError = toKernelError(err);
  return new Response(
    JSON.stringify(
      {
        ok: false,
        error: kernelError.toJSON(),
        meta: { requestId: meta.requestId, durationMs: Date.now() - meta.startedAt },
      },
      null,
      2,
    ),
    { status: kernelError.status, headers: baseHeaders(meta) },
  );
}

export function preflight(meta: ResponseMeta): Response {
  return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'x-request-id': meta.requestId } });
}

export function notFound(path: string, meta: ResponseMeta, routes: readonly string[]): Response {
  return jsonError(
    new KernelError('E_NOT_FOUND', `No route matches ${path}`, { details: { path, routes } }),
    meta,
  );
}

/** Reads a bounded positive integer query parameter. */
export function intParam(url: URL, name: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw KernelError.badRequest(`Query parameter "${name}" must be a positive integer`, { [name]: raw });
  }
  return Math.min(value, max);
}
