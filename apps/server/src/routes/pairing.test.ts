import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKit, pairUser, startRouteServer } from '../services/identity-test-support.ts';
import type { Kit } from '../services/identity-test-support.ts';

async function withServer(fn: (base: string, kit: Kit) => Promise<void>, env: Record<string, string> = {}): Promise<void> {
  const kit = createKit({ env });
  const server = await startRouteServer(kit);
  try {
    await fn(server.baseUrl, kit);
  } finally {
    await server.close();
    kit.close();
  }
}

async function create(base: string): Promise<{ sessionId: string; code: string; pollSecret: string; expiresAt: string; pollIntervalMs: number }> {
  const res = await fetch(`${base}/v1/pairing/sessions`, { method: 'POST' });
  assert.equal(res.status, 201);
  return (await res.json()) as never;
}

test('#9 POST /v1/pairing/sessions returns code, session id, poll secret and expiry', async () => {
  await withServer(async (base, kit) => {
    const body = await create(base);
    assert.match(body.code, /^[A-Z2-9]{8}$/);
    assert.ok(body.sessionId);
    assert.ok(Buffer.from(body.pollSecret, 'base64url').length >= 16);
    assert.equal(body.expiresAt, new Date(kit.clock.nowMs() + 300_000).toISOString());
    assert.ok(body.pollIntervalMs > 0);
    const labelled = await fetch(`${base}/v1/pairing/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceLabel: 'G2 simulator' }),
    });
    assert.equal(labelled.status, 201);
    const bad = await fetch(`${base}/v1/pairing/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceLabel: 42 }),
    });
    assert.equal(bad.status, 422);
  });
});

test('#9 AC4 the poll secret is read only from the Authorization header and the token comes back once', async () => {
  await withServer(async (base, kit) => {
    const created = await create(base);
    const url = `${base}/v1/pairing/sessions/${created.sessionId}`;
    const auth = { Authorization: `Bearer ${created.pollSecret}` };

    const pending = await fetch(url, { headers: auth });
    assert.equal(pending.status, 200);
    assert.deepEqual(await pending.json(), { status: 'PENDING', token: null, tokenExpiresAt: null });

    kit.consent.grant('2001');
    assert.ok(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }).ok);

    const viaQuery = await fetch(`${url}?secret=${created.pollSecret}&token=${created.pollSecret}`);
    assert.equal(viaQuery.status, 401);
    assert.equal(((await viaQuery.json()) as { error: { code: string } }).error.code, 'UNAUTHORIZED');
    const wrong = await fetch(url, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);

    const ready = (await (await fetch(url, { headers: auth })).json()) as { status: string; token: string; tokenExpiresAt: string };
    assert.equal(ready.status, 'READY');
    assert.ok(ready.token);
    assert.equal(ready.tokenExpiresAt, new Date(kit.clock.nowMs() + 86_400_000).toISOString());

    const again = (await (await fetch(url, { headers: auth })).json()) as { status: string; token: string | null };
    assert.deepEqual(again, { status: 'CLAIMED', token: null, tokenExpiresAt: null });
    assert.ok(kit.sessions.authenticate(ready.token));
  });
});

test('#9 AC5 an unknown session and an expired code give no token over HTTP', async () => {
  await withServer(async (base, kit) => {
    const unknown = await fetch(`${base}/v1/pairing/sessions/pair_unknown`, { headers: { Authorization: 'Bearer abc' } });
    assert.equal(unknown.status, 401);
    const created = await create(base);
    kit.consent.grant('2001');
    kit.clock.advance(300_000);
    assert.deepEqual(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }), {
      ok: false,
      reason: 'CODE_EXPIRED',
    });
    const res = await fetch(`${base}/v1/pairing/sessions/${created.sessionId}`, { headers: { Authorization: `Bearer ${created.pollSecret}` } });
    assert.deepEqual(await res.json(), { status: 'EXPIRED', token: null, tokenExpiresAt: null });
  });
});

test('#9 creating pairing sessions is rate limited per client', async () => {
  await withServer(async (base) => {
    for (let i = 0; i < 10; i += 1) assert.equal((await fetch(`${base}/v1/pairing/sessions`, { method: 'POST' })).status, 201);
    const limited = await fetch(`${base}/v1/pairing/sessions`, { method: 'POST' });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));
  });
});

test('#9 AC4 DELETE /v1/profile revokes the token and removes the profile', async () => {
  await withServer(async (base, kit) => {
    const { token, principalId } = pairUser(kit, '2001', 'Ada');
    const other = pairUser(kit, '2002');

    assert.equal((await fetch(`${base}/v1/profile`, { method: 'DELETE' })).status, 401);
    assert.equal((await fetch(`${base}/v1/profile`, { method: 'DELETE', headers: { Authorization: 'Bearer wrong' } })).status, 401);

    const res = await fetch(`${base}/v1/profile`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { deleted: true });
    assert.equal(kit.directory.get(principalId), null);
    assert.equal(kit.consent.hasConsent('2001'), false);

    const after = await fetch(`${base}/v1/profile`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(after.status, 401);
    assert.ok(kit.sessions.authenticate(other.token));
  });
});

test('DELETE /v1/profile needs the profile:delete scope', async () => {
  await withServer(async (base, kit) => {
    const { token, principalId } = pairUser(kit, '2001');
    kit.db.prepare("UPDATE principals SET scopes = '[\"inbox:read\"]' WHERE id = ?").run(principalId);
    const res = await fetch(`${base}/v1/profile`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 403);
    assert.ok(kit.directory.get(principalId));
  });
});
