import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApi } from './api.ts';

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function fakeFetch(respond: (call: Call) => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string>) },
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return respond(call);
  };
  return { fetch: impl as typeof fetch, calls };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const TOKEN = 'tok_live_like_secret_value';

test('the bearer token goes in the Authorization header and never in a URL', async () => {
  const { fetch: f, calls } = fakeFetch(() => json({ version: 'v1', items: [] }));
  const api = createApi({ base: 'https://api.test', fetch: f, getToken: () => TOKEN });
  await api.inbox(null);
  await api.item('item/1 x', null);
  await api.createTurn({ kind: 'TEMPLATE', itemId: 'i', templateId: 't' });
  await api.proposal('p1', null);
  await api.receipt('p1', null);
  assert.equal(calls.length, 5);
  for (const call of calls) {
    assert.equal(call.headers.Authorization, `Bearer ${TOKEN}`);
    assert.ok(!call.url.includes(TOKEN), call.url);
    assert.ok(!call.url.includes('?'), 'no query string at all');
  }
  assert.equal(calls[1]!.url, 'https://api.test/v1/items/item%2F1%20x', 'ids are encoded as path segments');
});

test('no token means no Authorization header', async () => {
  const { fetch: f, calls } = fakeFetch(() => json({ version: 'v', items: [] }));
  await createApi({ base: 'https://api.test', fetch: f, getToken: () => null }).inbox(null);
  assert.equal(calls[0]!.headers.Authorization, undefined);
});

test('pairing: creating a session sends no credentials and polling sends the poll secret as bearer', async () => {
  const { fetch: f, calls } = fakeFetch((call) =>
    call.method === 'POST'
      ? json({ sessionId: 'ps 1', code: 'ABCD2345', pollSecret: 'poll_secret_value', expiresAt: 'x', pollIntervalMs: 2000 }, 201)
      : json({ status: 'PENDING', token: null, tokenExpiresAt: null }),
  );
  const api = createApi({ base: 'https://api.test', fetch: f, getToken: () => TOKEN });
  const created = await api.createPairingSession({ deviceLabel: 'G2' });
  assert.ok(created.ok);
  assert.equal(calls[0]!.url, 'https://api.test/v1/pairing/sessions');
  assert.equal(calls[0]!.headers.Authorization, undefined, 'the device token is not sent when pairing');
  await api.pollPairing('ps 1', 'poll_secret_value');
  assert.equal(calls[1]!.url, 'https://api.test/v1/pairing/sessions/ps%201');
  assert.equal(calls[1]!.headers.Authorization, 'Bearer poll_secret_value');
  assert.ok(!calls[1]!.url.includes('poll_secret_value'));
});

test('a version is sent as If-None-Match and a 304 answer is reported as not modified', async () => {
  const { fetch: f, calls } = fakeFetch(() => new Response(null, { status: 304 }));
  const api = createApi({ base: 'https://api.test', fetch: f, getToken: () => TOKEN });
  const result = await api.inbox('v7');
  assert.equal(calls[0]!.headers['If-None-Match'], '"v7"');
  assert.deepEqual(result, { ok: true, notModified: true, status: 304 });
  await api.inbox(null);
  assert.equal(calls[1]!.headers['If-None-Match'], undefined);
});

test('confirm sends only the revision, the hash and the nonce', async () => {
  const { fetch: f, calls } = fakeFetch(() => json({ proposalId: 'p', state: 'CONFIRMED', receiptId: 'p' }));
  const api = createApi({ base: 'https://api.test', fetch: f, getToken: () => TOKEN });
  await api.confirm('p', { revision: 3, hash: 'h', nonce: 'n' });
  assert.equal(calls[0]!.url, 'https://api.test/v1/proposals/p/confirm');
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[0]!.body, { revision: 3, hash: 'h', nonce: 'n' });
});

test('contract errors are returned with their stable code', async () => {
  const { fetch: f } = fakeFetch(() => json({ error: { code: 'PROPOSAL_EXPIRED', message: 'gone' } }, 410));
  const result = await createApi({ base: 'https://api.test', fetch: f, getToken: () => TOKEN }).confirm('p', { revision: 1, hash: 'h', nonce: 'n' });
  assert.deepEqual(result, { ok: false, status: 410, code: 'PROPOSAL_EXPIRED', message: 'gone' });
});

test('an error without a contract body still yields a code, and a broken success body is refused', async () => {
  const html = fakeFetch(() => new Response('<html>bad gateway</html>', { status: 502 }));
  assert.deepEqual(
    await createApi({ base: 'https://api.test', fetch: html.fetch, getToken: () => TOKEN }).inbox(null),
    { ok: false, status: 502, code: 'HTTP_502', message: '' },
  );
  const broken = fakeFetch(() => new Response('not json', { status: 200 }));
  const result = await createApi({ base: 'https://api.test', fetch: broken.fetch, getToken: () => TOKEN }).inbox(null);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.code, 'BAD_RESPONSE');
});

test('a response whose body never ends times out instead of hanging', async () => {
  const stalled = (async (): Promise<Response> => {
    const body = new ReadableStream<Uint8Array>({ start() {} });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const result = await createApi({ base: 'https://api.test', fetch: stalled, getToken: () => TOKEN, timeoutMs: 20 }).inbox(null);
  assert.deepEqual(result, { ok: false, status: 0, code: 'TIMEOUT', message: 'request timed out' });
});

test('a network failure and a timeout are separate codes with status 0', async () => {
  const down = fakeFetch(() => Promise.reject(new TypeError('fetch failed')));
  const a = await createApi({ base: 'https://api.test', fetch: down.fetch, getToken: () => TOKEN }).inbox(null);
  assert.deepEqual(a, { ok: false, status: 0, code: 'NETWORK', message: 'server not reachable' });

  const hang = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })) as typeof fetch;
  const b = await createApi({ base: 'https://api.test', fetch: hang, getToken: () => TOKEN, timeoutMs: 20 }).inbox(null);
  assert.deepEqual(b, { ok: false, status: 0, code: 'TIMEOUT', message: 'request timed out' });
});

test('requests carry no cookies and are not cached', async () => {
  let seen: RequestInit | undefined;
  const f = (async (_input: string | URL | Request, init?: RequestInit) => {
    seen = init;
    return json({ version: 'v', items: [] });
  }) as typeof fetch;
  await createApi({ base: 'https://api.test', fetch: f, getToken: () => TOKEN }).inbox(null);
  assert.equal(seen?.credentials, 'omit');
  assert.equal(seen?.cache, 'no-store');
});

test('#25 a drafted turn waits longer than a template turn: a model is behind it', async () => {
  const { mock } = await import('node:test');
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const signals: AbortSignal[] = [];
    const slow = (async (_input: string | URL | Request, init?: RequestInit) => {
      signals.push(init!.signal as AbortSignal);
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;
    const api = createApi({ base: 'https://api.test', fetch: slow, getToken: () => TOKEN });
    void api.createTurn({ kind: 'TEMPLATE', itemId: 'item_1', templateId: 'received' });
    void api.createTurn({ kind: 'AI_DRAFT', itemId: 'item_1' });
    mock.timers.tick(10_001);
    assert.equal(signals[0]!.aborted, true, 'a template turn gives up after 10 s');
    assert.equal(signals[1]!.aborted, false, 'an AI draft keeps waiting');
    mock.timers.tick(25_000);
    assert.equal(signals[1]!.aborted, true, 'and gives up after 35 s');
  } finally {
    mock.timers.reset();
  }
});

test('#25 the AI draft request carries the item id and no text', async () => {
  let sent: unknown;
  const fake = (async (_input: string | URL | Request, init?: RequestInit) => {
    sent = JSON.parse(String(init!.body));
    return new Response(JSON.stringify({ status: 'DRAFT_FAILED', reason: 'UNAVAILABLE', message: 'x', fallback: 'TEMPLATES' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const result = await createApi({ base: 'https://api.test', fetch: fake, getToken: () => TOKEN }).createTurn({ kind: 'AI_DRAFT', itemId: 'item_1' });
  assert.deepEqual(sent, { kind: 'AI_DRAFT', itemId: 'item_1' });
  assert.equal(result.ok && !result.notModified && (result.data as { status: string }).status, 'DRAFT_FAILED');
});
