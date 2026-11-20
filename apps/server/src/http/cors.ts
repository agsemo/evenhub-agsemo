import type { IncomingMessage, ServerResponse } from 'node:http';

const ALLOWED_METHODS = 'GET, POST, DELETE, OPTIONS';
const ALLOWED_HEADERS = 'Authorization, Content-Type, If-None-Match';
const EXPOSED_HEADERS = 'ETag, X-Request-Id';
const MAX_AGE_SECONDS = '600';

export interface Cors {
  /** True for an OPTIONS request that carries Origin and Access-Control-Request-Method. */
  isPreflight(req: IncomingMessage): boolean;
  /** Adds CORS headers to a normal response when the origin is on the exact allowlist. */
  apply(req: IncomingMessage, res: ServerResponse): void;
  /** Answers a preflight. Returns false and sends nothing when the origin is not allowed. */
  preflight(req: IncomingMessage, res: ServerResponse): boolean;
}

/**
 * Exact-match allowlist. The Origin header is never reflected unless it is listed verbatim.
 * CORS only tells browsers what they may read, it does not authorize anything.
 */
export function createCors(allowedOrigins: readonly string[]): Cors {
  const allowed = new Set(allowedOrigins);
  const originOf = (req: IncomingMessage): string | null => {
    const origin = req.headers.origin;
    return typeof origin === 'string' && allowed.has(origin) ? origin : null;
  };

  return {
    isPreflight(req) {
      return (
        req.method === 'OPTIONS' &&
        typeof req.headers.origin === 'string' &&
        typeof req.headers['access-control-request-method'] === 'string'
      );
    },
    apply(req, res) {
      res.setHeader('Vary', 'Origin');
      const origin = originOf(req);
      if (origin === null) return;
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
    },
    preflight(req, res) {
      const origin = originOf(req);
      res.setHeader('Vary', 'Origin');
      if (origin === null) return false;
      res.writeHead(204, {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': ALLOWED_METHODS,
        'Access-Control-Allow-Headers': ALLOWED_HEADERS,
        'Access-Control-Max-Age': MAX_AGE_SECONDS,
        Vary: 'Origin',
      });
      res.end();
      return true;
    },
  };
}
