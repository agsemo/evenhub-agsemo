import type { IncomingMessage, ServerResponse } from 'node:http';

const ALLOWED_METHODS = 'GET, POST, DELETE, OPTIONS';
const ALLOWED_HEADERS = 'Authorization, Content-Type, If-None-Match';
const EXPOSED_HEADERS = 'ETag, X-Request-Id';
const MAX_AGE_SECONDS = '600';
/** Longest origin value that is logged. A real origin is far shorter; the cap bounds what a hostile client can write. */
export const MAX_LOGGED_ORIGIN_LENGTH = 120;

export interface Cors {
  /** True for an OPTIONS request that carries Origin and Access-Control-Request-Method. */
  isPreflight(req: IncomingMessage): boolean;
  /** Adds CORS headers to a normal response when the origin is on the exact allowlist. */
  apply(req: IncomingMessage, res: ServerResponse): void;
  /** Answers a preflight. Returns false and sends nothing when the origin is not allowed. */
  preflight(req: IncomingMessage, res: ServerResponse): boolean;
  /**
   * The Origin header of a request that carries one that is not on the allowlist, capped in length and cleaned of
   * control characters so it is safe to log. Null when there is no Origin header or the origin is allowed.
   * An origin is not a secret: the owner reads it from the log to fill ALLOWLISTED_ORIGINS.
   */
  refusedOrigin(req: IncomingMessage): string | null;
}

function loggableOrigin(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?');
  return cleaned.length > MAX_LOGGED_ORIGIN_LENGTH ? `${cleaned.slice(0, MAX_LOGGED_ORIGIN_LENGTH)}...` : cleaned;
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
    refusedOrigin(req) {
      const origin = req.headers.origin;
      if (typeof origin !== 'string' || allowed.has(origin)) return null;
      return loggableOrigin(origin);
    },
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
