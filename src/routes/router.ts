/**
 * A minimal, allocation-light router.
 *
 * The kernel deliberately avoids a web framework: the Worker bundle stays tiny
 * (fast cold starts) and routing behaviour is fully owned by this project. The
 * router supports exact segments and `:param` captures, and it distinguishes
 * "no such path" (404) from "wrong method" (405) so clients get accurate errors.
 */

import { KernelError } from '../core/errors.js';

export type Method = 'GET' | 'POST' | 'DELETE' | 'PUT' | 'PATCH' | 'OPTIONS';

export interface RouteContext<TEnv> {
  request: Request;
  url: URL;
  params: Record<string, string>;
  env: TEnv;
}

export type RouteHandler<TEnv> = (ctx: RouteContext<TEnv>) => Promise<unknown> | unknown;

interface Route<TEnv> {
  method: Method;
  pattern: string;
  segments: string[];
  handler: RouteHandler<TEnv>;
}

function splitPath(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

export class Router<TEnv> {
  private readonly routes: Route<TEnv>[] = [];

  add(method: Method, pattern: string, handler: RouteHandler<TEnv>): this {
    this.routes.push({ method, pattern, segments: splitPath(pattern), handler });
    return this;
  }

  get(pattern: string, handler: RouteHandler<TEnv>): this {
    return this.add('GET', pattern, handler);
  }

  post(pattern: string, handler: RouteHandler<TEnv>): this {
    return this.add('POST', pattern, handler);
  }

  delete(pattern: string, handler: RouteHandler<TEnv>): this {
    return this.add('DELETE', pattern, handler);
  }

  /** All registered routes, for discovery endpoints and 404 payloads. */
  list(): string[] {
    return this.routes.map((r) => `${r.method} ${r.pattern}`);
  }

  private matchSegments(route: Route<TEnv>, segments: string[]): Record<string, string> | null {
    if (route.segments.length !== segments.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < route.segments.length; i++) {
      const routeSegment = route.segments[i] as string;
      const actual = segments[i] as string;
      if (routeSegment.startsWith(':')) {
        params[routeSegment.slice(1)] = decodeURIComponent(actual);
        continue;
      }
      if (routeSegment !== actual) return null;
    }
    return params;
  }

  /**
   * Resolves a request to a handler. Returns `null` when no path matches;
   * throws `E_BAD_REQUEST` (405) when the path exists under another method.
   */
  resolve(method: string, pathname: string): { handler: RouteHandler<TEnv>; params: Record<string, string> } | null {
    const segments = splitPath(pathname);
    let pathExists = false;

    for (const route of this.routes) {
      const params = this.matchSegments(route, segments);
      if (params === null) continue;
      pathExists = true;
      if (route.method === method) return { handler: route.handler, params };
    }

    if (pathExists) {
      const allowed = this.routes
        .filter((r) => this.matchSegments(r, segments) !== null)
        .map((r) => r.method);
      throw new KernelError('E_BAD_REQUEST', `Method ${method} is not allowed for ${pathname}`, {
        status: 405,
        details: { path: pathname, allowed },
      });
    }
    return null;
  }
}
