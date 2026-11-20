import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRouter } from './router.ts';
import type { Route } from './router.ts';

const handler = () => ({});
const routes: Route[] = [
  { method: 'GET', path: '/healthz', auth: 'none', handler },
  { method: 'GET', path: '/v1/proposals/:id', auth: 'session', handler },
  { method: 'POST', path: '/v1/proposals/:id/confirm', auth: 'session', handler },
  { method: 'DELETE', path: '/v1/profile', auth: 'session', handler },
];

test('matches static and parameterized paths and decodes params', () => {
  const router = createRouter(routes);
  const found = router.match('POST', '/v1/proposals/prop_1/confirm');
  assert.equal(found.kind, 'found');
  if (found.kind === 'found') assert.deepEqual(found.params, { id: 'prop_1' });
  const encoded = router.match('GET', '/v1/proposals/a%20b');
  assert.ok(encoded.kind === 'found' && encoded.params.id === 'a b');
  assert.equal(router.match('GET', '/healthz/').kind, 'found');
});

test('distinguishes unknown paths from wrong methods', () => {
  const router = createRouter(routes);
  assert.equal(router.match('GET', '/v1/unknown').kind, 'not_found');
  assert.equal(router.match('GET', '/v1/proposals//confirm').kind, 'not_found');
  assert.equal(router.match('GET', '/v1/proposals/a%ZZ').kind, 'not_found');
  const wrong = router.match('POST', '/v1/proposals/prop_1');
  assert.deepEqual(wrong, { kind: 'method_not_allowed', allowed: ['GET'] });
});

test('duplicate routes are rejected at startup', () => {
  assert.throws(() => createRouter([routes[0]!, routes[0]!]), /duplicate route/);
});
