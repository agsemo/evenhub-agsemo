import { notImplemented } from '../../../../src/agsemo/core/errors.ts';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { AuthContext } from './auth.ts';
import type { RateLimit } from './rate-limit.ts';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RequestContext {
  method: HttpMethod;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  /** Parsed JSON body, or undefined when the request has none. */
  body: unknown;
  /** Set for routes declared with auth: 'session'. */
  auth: AuthContext | null;
  requestId: string;
  req: IncomingMessage;
}

export interface RouteResult {
  /** Defaults to 200, or 204 when there is no body. */
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface Route {
  method: HttpMethod;
  /** Path with `:param` segments, for example `/v1/proposals/:id/confirm`. */
  path: string;
  /** 'session' requires `Authorization: Bearer <device token>`. 'none' routes do their own checks. */
  auth: 'none' | 'session';
  /** Overrides the default JSON body limit. */
  maxBodyBytes?: number;
  /**
   * Fixed-window limit per client address and route, checked before auth and before the body is
   * read. Answers 429 RATE_LIMITED with Retry-After. Declare it on every unauthenticated route.
   */
  rateLimit?: RateLimit;
  handler: (ctx: RequestContext) => Promise<RouteResult | void> | RouteResult | void;
}

export type RouteMatch =
  | { kind: 'found'; route: Route; params: Record<string, string> }
  | { kind: 'method_not_allowed'; allowed: string[] }
  | { kind: 'not_found' };

export interface Router {
  match(method: string, path: string): RouteMatch;
}

function segments(path: string): string[] {
  const trimmed = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return trimmed.split('/').slice(1);
}

export function createRouter(routes: readonly Route[]): Router {
  const compiled = routes.map((route) => ({ route, parts: segments(route.path) }));
  const seen = new Set<string>();
  for (const { route } of compiled) {
    const key = `${route.method} ${route.path}`;
    if (seen.has(key)) throw new Error(`duplicate route ${key}`);
    seen.add(key);
  }

  return {
    match(method, path) {
      const parts = segments(path);
      const allowed = new Set<string>();
      for (const entry of compiled) {
        if (entry.parts.length !== parts.length) continue;
        const params: Record<string, string> = {};
        let ok = true;
        for (const [index, expected] of entry.parts.entries()) {
          const actual = parts[index]!;
          if (expected.startsWith(':')) {
            if (actual === '') {
              ok = false;
              break;
            }
            try {
              params[expected.slice(1)] = decodeURIComponent(actual);
            } catch {
              ok = false;
              break;
            }
          } else if (expected !== actual) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        if (entry.route.method === method) return { kind: 'found', route: entry.route, params };
        allowed.add(entry.route.method);
      }
      return allowed.size > 0 ? { kind: 'method_not_allowed', allowed: [...allowed] } : { kind: 'not_found' };
    },
  };
}

/** Handler for a route whose module has not been written yet. Answers 501 NOT_IMPLEMENTED. */
export function unimplemented(label: string): Route['handler'] {
  return () => {
    throw notImplemented(label);
  };
}
