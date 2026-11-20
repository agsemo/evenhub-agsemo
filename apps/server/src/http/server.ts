import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { ApiErrorBody } from '../../../../contracts/api.types.ts';
import { ApiError, isApiError } from '../../../../src/agsemo/core/errors.ts';
import { randomToken } from '../../../../src/agsemo/core/ids.ts';
import type { Clock, Logger } from '../../../../src/agsemo/core/ports.ts';
import { bearerToken } from './auth.ts';
import type { Authenticate } from './auth.ts';
import { readJsonBody } from './body.ts';
import { createCors } from './cors.ts';
import { clientAddress, createRateLimiter } from './rate-limit.ts';
import { createRouter } from './router.ts';
import type { HttpMethod, RequestContext, Route } from './router.ts';

export interface RequestHandlerOptions {
  routes: readonly Route[];
  allowedOrigins: readonly string[];
  authenticate: Authenticate;
  defaultBodyLimit: number;
  clock: Clock;
  logger: Logger;
  /** Key rate limits by X-Forwarded-For instead of the socket peer. Only behind one trusted proxy. */
  trustProxy?: boolean;
}

/** Slow clients must not hold connections for minutes: headers in 10 s, whole request in 30 s. */
export const SERVER_TIMEOUTS = { headersTimeoutMs: 10_000, requestTimeoutMs: 30_000, keepAliveTimeoutMs: 5_000 } as const;

export function applyServerTimeouts(server: Server): void {
  server.headersTimeout = SERVER_TIMEOUTS.headersTimeoutMs;
  server.requestTimeout = SERVER_TIMEOUTS.requestTimeoutMs;
  server.keepAliveTimeout = SERVER_TIMEOUTS.keepAliveTimeoutMs;
}

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function writeJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(payload);
}

function errorBody(error: ApiError): ApiErrorBody {
  return { error: { code: error.code, message: error.message } };
}

/** Builds the node:http listener: CORS, routing, body limit, bearer auth and error mapping. */
export function createRequestHandler(options: RequestHandlerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  const router = createRouter(options.routes);
  const cors = createCors(options.allowedOrigins);
  const { logger, clock } = options;
  const limiter = createRateLimiter(clock);

  async function handle(req: IncomingMessage, res: ServerResponse, requestId: string): Promise<string> {
    let routeLabel = 'unmatched';
    try {
      cors.apply(req, res);
      const refusedOrigin = cors.refusedOrigin(req);
      if (refusedOrigin !== null) {
        // The G2 WebView origin is not known in advance: this line is how the owner reads it for ALLOWLISTED_ORIGINS.
        logger.warn('http.origin_refused', { origin: refusedOrigin, preflight: cors.isPreflight(req), method: req.method ?? 'GET' });
      }
      if (cors.isPreflight(req)) {
        if (!cors.preflight(req, res)) throw new ApiError('FORBIDDEN_ORIGIN', 'origin is not allowed');
        return 'preflight';
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const match = router.match(req.method ?? 'GET', url.pathname);
      if (match.kind === 'not_found') throw new ApiError('NOT_FOUND', 'route not found');
      if (match.kind === 'method_not_allowed') {
        throw new ApiError('METHOD_NOT_ALLOWED', 'method not allowed', { Allow: match.allowed.join(', ') });
      }

      const { route, params } = match;
      routeLabel = `${route.method} ${route.path}`;

      if (route.rateLimit !== undefined) {
        const decision = limiter.check(`${routeLabel}|${clientAddress(req, options.trustProxy ?? false)}`, route.rateLimit);
        if (!decision.allowed) {
          throw new ApiError('RATE_LIMITED', 'too many requests', { 'Retry-After': String(decision.retryAfterSeconds) });
        }
      }

      let auth = null;
      if (route.auth === 'session') {
        const token = bearerToken(req.headers);
        auth = token === null ? null : options.authenticate(token);
        if (auth === null) throw new ApiError('UNAUTHORIZED', 'a valid bearer token is required');
      }

      const body = BODY_METHODS.has(route.method)
        ? await readJsonBody(req, route.maxBodyBytes ?? options.defaultBodyLimit)
        : undefined;

      const ctx: RequestContext = {
        method: route.method as HttpMethod,
        path: url.pathname,
        params,
        query: url.searchParams,
        headers: req.headers,
        body,
        auth,
        requestId,
        req,
      };
      const result = (await route.handler(ctx)) ?? {};
      const status = result.status ?? (result.body === undefined ? 204 : 200);
      writeJson(res, status, result.body, result.headers);
      return routeLabel;
    } catch (error) {
      if (isApiError(error)) {
        const headers = { ...error.headers };
        if (error.code === 'PAYLOAD_TOO_LARGE') {
          headers.Connection = 'close';
          res.once('finish', () => req.destroy());
        }
        writeJson(res, error.status, errorBody(error), headers);
      } else {
        logger.error('http.unhandled', { requestId, route: routeLabel, error });
        writeJson(res, 500, errorBody(new ApiError('INTERNAL', 'internal error')));
      }
      return routeLabel;
    }
  }

  return (req, res) => {
    const requestId = randomToken(8);
    const started = clock.nowMs();
    res.setHeader('X-Request-Id', requestId);
    handle(req, res, requestId)
      .catch((error: unknown) => {
        logger.error('http.fatal', { requestId, error });
        if (!res.headersSent) writeJson(res, 500, { error: { code: 'INTERNAL', message: 'internal error' } });
        return 'failed';
      })
      .then((route) => {
        logger.info('http.request', { requestId, route, status: res.statusCode, durationMs: clock.nowMs() - started });
      });
  };
}
