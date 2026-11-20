import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startTestServer, TEST_ORIGIN } from '../testing.ts';

const FOREIGN = 'https://evil.example.test';

test('#8 AC1 GET /healthz returns 200 without secrets', async () => {
  const secrets = {
    TELEGRAM_WEBHOOK_SECRET: 'whsecret-AAAA1111',
    PLANNER_PROVIDER: 'anthropic',
    PLANNER_API_KEY: 'planner-key-BBBB2222',
    STT_API_KEY: 'stt-key-CCCC3333',
  };
  const server = await startTestServer({ env: secrets });
  try {
    const res = await fetch(`${server.baseUrl}/healthz`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { status: 'ok', time: '2026-11-25T10:00:00.000Z' });
    for (const secret of Object.values(secrets)) assert.ok(!text.includes(secret));
    assert.ok(res.headers.get('x-request-id'));
  } finally {
    await server.close();
  }
});

test('#8 AC2 CORS answers the OPTIONS preflight for JSON plus Authorization from an allowed origin', async () => {
  const server = await startTestServer();
  try {
    const res = await fetch(`${server.baseUrl}/v1/turns`, {
      method: 'OPTIONS',
      headers: {
        Origin: TEST_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type',
      },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), TEST_ORIGIN);
    const headers = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase();
    assert.ok(headers.includes('authorization') && headers.includes('content-type'));
    assert.ok((res.headers.get('access-control-allow-methods') ?? '').includes('POST'));
    assert.match(res.headers.get('vary') ?? '', /Origin/);
    assert.equal(res.headers.get('access-control-allow-credentials'), null);
  } finally {
    await server.close();
  }
});

test('#8 AC3 CORS allows an allowlisted origin on real requests and never reflects a foreign one', async () => {
  const server = await startTestServer();
  try {
    const allowed = await fetch(`${server.baseUrl}/healthz`, { headers: { Origin: TEST_ORIGIN } });
    assert.equal(allowed.headers.get('access-control-allow-origin'), TEST_ORIGIN);

    const foreign = await fetch(`${server.baseUrl}/healthz`, { headers: { Origin: FOREIGN } });
    assert.equal(foreign.headers.get('access-control-allow-origin'), null);

    const similar = await fetch(`${server.baseUrl}/healthz`, { headers: { Origin: `${TEST_ORIGIN}.evil.example` } });
    assert.equal(similar.headers.get('access-control-allow-origin'), null);

    const preflight = await fetch(`${server.baseUrl}/v1/turns`, {
      method: 'OPTIONS',
      headers: { Origin: FOREIGN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type' },
    });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    assert.equal(preflight.headers.get('access-control-allow-headers'), null);
    assert.equal(((await preflight.json()) as { error: { code: string } }).error.code, 'FORBIDDEN_ORIGIN');
  } finally {
    await server.close();
  }
});

test('an empty allowlist allows no browser origin', async () => {
  const server = await startTestServer({ env: { ALLOWLISTED_ORIGINS: '' } });
  try {
    const res = await fetch(`${server.baseUrl}/healthz`, { headers: { Origin: TEST_ORIGIN } });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  } finally {
    await server.close();
  }
});

test('error responses use the stable error shape and still carry CORS headers', async () => {
  const server = await startTestServer();
  try {
    const missing = await fetch(`${server.baseUrl}/nope`, { headers: { Origin: TEST_ORIGIN } });
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('access-control-allow-origin'), TEST_ORIGIN);
    assert.deepEqual(await missing.json(), { error: { code: 'NOT_FOUND', message: 'route not found' } });

    const wrongMethod = await fetch(`${server.baseUrl}/healthz`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'GET');
    assert.equal(((await wrongMethod.json()) as { error: { code: string } }).error.code, 'METHOD_NOT_ALLOWED');
  } finally {
    await server.close();
  }
});

test('unimplemented routes answer 501 NOT_IMPLEMENTED', async () => {
  const server = await startTestServer();
  try {
    const res = await fetch(`${server.baseUrl}/v1/pairing/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 501);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'NOT_IMPLEMENTED');

    const webhook = await fetch(`${server.baseUrl}/v1/webhooks/telegram`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(webhook.status, 501);
  } finally {
    await server.close();
  }
});

test('session routes need a bearer token and resolve it to a principal', async () => {
  const principal = { id: 'prn_1', workspaceId: 'ws_1', scopes: ['inbox:read' as const] };
  const server = await startTestServer({
    services: {
      sessions: {
        issue: () => {
          throw new Error('unused');
        },
        revokeAll: () => 0,
        authenticate: (token) => (token === 'good-token' ? { principal, sessionId: 'ses_1', expiresAt: '2026-11-26T10:00:00.000Z' } : null),
      },
    },
  });
  try {
    const url = `${server.baseUrl}/v1/inbox`;
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer bad-token' } })).status, 401);
    assert.equal((await fetch(url, { headers: { Authorization: 'Basic good-token' } })).status, 401);
    // A valid token passes auth and reaches the (still unimplemented) handler.
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer good-token' } })).status, 501);
    // Tokens in the URL are never accepted.
    assert.equal((await fetch(`${url}?token=good-token`)).status, 401);
  } finally {
    await server.close();
  }
});

test('request bodies are limited and must be JSON', async () => {
  const server = await startTestServer({ env: { BODY_LIMIT_BYTES: '1024' } });
  try {
    const post = (body: string, contentType = 'application/json') =>
      fetch(`${server.baseUrl}/v1/pairing/sessions`, { method: 'POST', headers: { 'Content-Type': contentType }, body });

    const tooLarge = await post(JSON.stringify({ pad: 'x'.repeat(2000) }));
    assert.equal(tooLarge.status, 413);
    assert.equal(((await tooLarge.json()) as { error: { code: string } }).error.code, 'PAYLOAD_TOO_LARGE');

    const invalid = await post('{not json');
    assert.equal(invalid.status, 400);
    assert.equal(((await invalid.json()) as { error: { code: string } }).error.code, 'BAD_REQUEST');

    const wrongType = await post('hello', 'text/plain');
    assert.equal(wrongType.status, 415);

    const ok = await post('{}');
    assert.equal(ok.status, 501);
  } finally {
    await server.close();
  }
});

test('the app applies migrations on startup against an empty database', async () => {
  const server = await startTestServer();
  try {
    const row = server.app.deps.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'proposals'").get() as { n: number };
    assert.equal(row.n, 1);
  } finally {
    await server.close();
  }
});
