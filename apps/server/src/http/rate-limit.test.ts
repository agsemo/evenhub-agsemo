import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createTestClock } from '../../../../src/agsemo/core/clock.ts';
import { silentLogger } from '../log.ts';
import { clientAddress, createRateLimiter } from './rate-limit.ts';
import { createRequestHandler, applyServerTimeouts, SERVER_TIMEOUTS } from './server.ts';
import type { Route } from './router.ts';

const LIMIT = { max: 3, windowMs: 1000 };

test('fixed window: allows max requests, then blocks until the window ends', () => {
  const clock = createTestClock();
  const limiter = createRateLimiter(clock);
  for (let i = 0; i < 3; i += 1) assert.equal(limiter.check('a', LIMIT).allowed, true);
  const blocked = limiter.check('a', LIMIT);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 1);
  assert.equal(limiter.check('b', LIMIT).allowed, true, 'another key has its own window');
  clock.advance(1000);
  assert.equal(limiter.check('a', LIMIT).allowed, true);
});

test('the key table stays bounded', () => {
  const clock = createTestClock();
  const limiter = createRateLimiter(clock, 50);
  for (let i = 0; i < 500; i += 1) limiter.check(`k${i}`, { max: 1, windowMs: 60_000 });
  // The oldest keys were evicted, so the first key starts a fresh window instead of being blocked.
  assert.equal(limiter.check('k0', { max: 1, windowMs: 60_000 }).allowed, true);
});

test('client address uses the socket peer unless one proxy is trusted', () => {
  const req = { headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.7' }, socket: { remoteAddress: '127.0.0.1' } } as never;
  assert.equal(clientAddress(req, false), '127.0.0.1');
  assert.equal(clientAddress(req, true), '198.51.100.7', 'the entry the proxy appended, not a spoofable first one');
  assert.equal(clientAddress({ headers: {}, socket: { remoteAddress: '127.0.0.1' } } as never, true), '127.0.0.1');
});

test('a route with rateLimit answers 429 RATE_LIMITED with Retry-After before reading the body', async () => {
  const clock = createTestClock();
  const route: Route = { method: 'POST', path: '/limited', auth: 'none', rateLimit: LIMIT, handler: () => ({ body: { ok: true } }) };
  const open: Route = { method: 'GET', path: '/open', auth: 'none', handler: () => ({ body: { ok: true } }) };
  const handler = createRequestHandler({
    routes: [route, open],
    allowedOrigins: [],
    authenticate: () => null,
    defaultBodyLimit: 1024,
    clock,
    logger: silentLogger,
  });
  const server = createServer(handler);
  applyServerTimeouts(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const post = () => fetch(`${base}/limited`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    for (let i = 0; i < 3; i += 1) assert.equal((await post()).status, 200);
    const limited = await post();
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '1');
    assert.equal(((await limited.json()) as { error: { code: string } }).error.code, 'RATE_LIMITED');
    assert.equal((await fetch(`${base}/open`)).status, 200, 'routes without a limit are unaffected');
    clock.advance(1000);
    assert.equal((await post()).status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('the server applies short request timeouts', () => {
  const server = createServer();
  applyServerTimeouts(server);
  assert.equal(server.headersTimeout, SERVER_TIMEOUTS.headersTimeoutMs);
  assert.equal(server.requestTimeout, SERVER_TIMEOUTS.requestTimeoutMs);
  assert.equal(server.keepAliveTimeout, SERVER_TIMEOUTS.keepAliveTimeoutMs);
  assert.ok(server.headersTimeout <= server.requestTimeout);
  server.close();
});

test('the unauthenticated pairing and webhook routes declare a rate limit', async () => {
  const { pairingRoutes } = await import('../routes/pairing.ts');
  const { webhookRoutes } = await import('../routes/webhooks.ts');
  const { createApp } = await import('../app.ts');
  const { testConfig } = await import('../testing.ts');
  const app = createApp({ config: testConfig(), clock: createTestClock(), logger: silentLogger });
  try {
    const routes = [...pairingRoutes(app.deps), ...webhookRoutes(app.deps)];
    assert.equal(routes.length, 3);
    for (const route of routes) assert.ok(route.rateLimit !== undefined, `${route.method} ${route.path}`);
  } finally {
    await app.close();
  }
});
