import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKit, pairUser } from './identity-test-support.ts';

const DAY = 86_400_000;

test('#9 a device token authenticates its principal and expires after 24 hours', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    const issued = kit.sessions.issue(principalId);
    assert.equal(issued.expiresAt, new Date(kit.clock.nowMs() + DAY).toISOString());

    const auth = kit.sessions.authenticate(issued.token);
    assert.ok(auth);
    assert.equal(auth.principal.id, principalId);
    assert.equal(auth.sessionId, issued.sessionId);
    assert.equal(auth.expiresAt, issued.expiresAt);
    assert.ok(auth.principal.scopes.includes('proposal:confirm'));

    kit.clock.advance(DAY - 1);
    assert.ok(kit.sessions.authenticate(issued.token));
    kit.clock.advance(1);
    assert.equal(kit.sessions.authenticate(issued.token), null);
  } finally {
    kit.close();
  }
});

test('#9 tokens are stored only as SHA-256 hashes and are never reused', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    const a = kit.sessions.issue(principalId);
    const b = kit.sessions.issue(principalId);
    assert.notEqual(a.token, b.token);
    assert.ok(a.token.length >= 43);
    const rows = kit.db.prepare('SELECT token_hash FROM sessions').all() as { token_hash: string }[];
    for (const row of rows) assert.match(row.token_hash, /^[0-9a-f]{64}$/);
    const dump = JSON.stringify(kit.db.prepare('SELECT * FROM sessions').all());
    assert.ok(!dump.includes(a.token) && !dump.includes(b.token));
  } finally {
    kit.close();
  }
});

test('#9 unknown, empty, oversized and altered tokens are rejected', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    const { token } = kit.sessions.issue(principalId);
    assert.equal(kit.sessions.authenticate(''), null);
    assert.equal(kit.sessions.authenticate('nope'), null);
    assert.equal(kit.sessions.authenticate('x'.repeat(5000)), null);
    assert.equal(kit.sessions.authenticate(`${token}x`), null);
    assert.equal(kit.sessions.authenticate(token.slice(1)), null);
    assert.ok(kit.sessions.authenticate(token));
  } finally {
    kit.close();
  }
});

test('#9 revokeAll invalidates every live session and counts them', () => {
  const kit = createKit();
  try {
    const first = pairUser(kit, '2001');
    const second = pairUser(kit, '2002');
    const extra = kit.sessions.issue(first.principalId);
    assert.equal(kit.sessions.revokeAll(first.principalId), 2);
    assert.equal(kit.sessions.authenticate(first.token), null);
    assert.equal(kit.sessions.authenticate(extra.token), null);
    assert.ok(kit.sessions.authenticate(second.token));
    assert.equal(kit.sessions.revokeAll(first.principalId), 0);
  } finally {
    kit.close();
  }
});

test('authenticate touches last_seen_at', () => {
  const kit = createKit();
  try {
    const { token } = pairUser(kit, '2001');
    const before = kit.db.prepare('SELECT last_seen_at FROM sessions').get() as { last_seen_at: string | null };
    assert.equal(before.last_seen_at, null);
    kit.clock.advance(5000);
    kit.sessions.authenticate(token);
    const after = kit.db.prepare('SELECT last_seen_at FROM sessions').get() as { last_seen_at: string | null };
    assert.equal(after.last_seen_at, kit.clock.now().toISOString());
  } finally {
    kit.close();
  }
});

test('#9 a revoked consent stops a live token from authenticating', () => {
  const kit = createKit();
  try {
    const { token } = pairUser(kit, '2001');
    assert.ok(kit.sessions.authenticate(token));
    kit.consent.revoke('2001');
    assert.equal(kit.sessions.authenticate(token), null);
    kit.consent.grant('2001');
    assert.ok(kit.sessions.authenticate(token));
  } finally {
    kit.close();
  }
});

test('issue refuses an unknown principal', () => {
  const kit = createKit();
  try {
    assert.throws(() => kit.sessions.issue('prn_missing'), { code: 'NOT_FOUND' });
  } finally {
    kit.close();
  }
});

test('P0-01 #9 AC3 a device token reaches only its own principal, and nothing of another principal is reachable through it', () => {
  const kit = createKit({ env: { TELEGRAM_ALLOWED_CHAT_ID: '-1001234567890' } });
  try {
    const a = pairUser(kit, '2001', 'Ada');
    const b = pairUser(kit, '2002', 'Bob');
    assert.notEqual(a.principalId, b.principalId);
    assert.notEqual(a.token, b.token);

    const authA = kit.sessions.authenticate(a.token);
    const authB = kit.sessions.authenticate(b.token);
    assert.equal(authA?.principal.id, a.principalId);
    assert.equal(authB?.principal.id, b.principalId);
    assert.equal(authA?.principal.workspaceId === authB?.principal.workspaceId, false);

    // The directory answers for the principal the token names and the chat belongs to the first owner only.
    assert.equal(kit.directory.get(authA!.principal.id)?.telegramUserId, '2001');
    assert.equal(kit.directory.get(authB!.principal.id)?.telegramUserId, '2002');
    assert.equal(kit.directory.resolveOwner({ chatId: '-1001234567890', threadId: null }), a.principalId);

    // Revoking one principal's devices leaves the other's working.
    kit.sessions.revokeAll(a.principalId);
    assert.equal(kit.sessions.authenticate(a.token), null);
    assert.equal(kit.sessions.authenticate(b.token)?.principal.id, b.principalId);
  } finally {
    kit.close();
  }
});
