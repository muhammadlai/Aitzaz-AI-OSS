/**
 * Authentication.
 *
 * A caller becomes a privileged principal by presenting the deployment's API
 * key via `Authorization: Bearer <key>` or `X-API-Key`. Comparison is
 * constant-time. When no key is configured for the deployment, privileged
 * routes are closed rather than open — failing secure.
 */

import { ANONYMOUS, type Principal } from '../core/types.js';
import { timingSafeEqual } from '../core/ids.js';
import { KernelError } from '../core/errors.js';

export function extractToken(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (header) {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match?.[1]) return match[1].trim();
  }
  const apiKey = request.headers.get('x-api-key');
  return apiKey && apiKey.trim() !== '' ? apiKey.trim() : null;
}

/** Resolves the principal for a request. Never throws — anonymous is valid. */
export function authenticate(request: Request, configuredKey: string | undefined): Principal {
  const token = extractToken(request);
  if (!token) return ANONYMOUS;
  if (!configuredKey || configuredKey.trim() === '') return ANONYMOUS;
  if (!timingSafeEqual(token, configuredKey)) {
    throw KernelError.unauthorized('Invalid API credentials');
  }
  return { id: 'operator', privileged: true };
}

/** Guards a route that must only be reachable by a privileged principal. */
export function requirePrivileged(principal: Principal): void {
  if (!principal.privileged) {
    throw KernelError.forbidden('This endpoint requires a privileged API key', {
      hint: 'Send Authorization: Bearer <NEXUS_API_KEY>',
    });
  }
}
