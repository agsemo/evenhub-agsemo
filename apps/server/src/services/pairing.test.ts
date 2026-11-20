import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAIRING_CODE_ALPHABET } from './pairing.ts';
import { countRows, createKit, pairUser } from './identity-test-support.ts';

const GROUP = '-1001234567890';
const ENV = { TELEGRAM_ALLOWED_CHAT_ID: GROUP };
const MIN = 60_000;

test('#9 AC1 the code has 8 characters from an unambiguous alphabet and expires after 5 minutes', () => {
  const kit = createKit();
  try {
    for (let i = 0; i < 200; i += 1) {
      const created = kit.pairing.createSession();
      assert.match(created.code, /^[A-Z2-9]{8}$/);
      for (const ch of created.code) assert.ok(PAIRING_CODE_ALPHABET.includes(ch));
      assert.ok(!/[01ILO]/.test(created.code));
      assert.equal(created.expiresAt, new Date(kit.clock.nowMs() + 5 * MIN).toISOString());
    }
    assert.ok(!/[01ILO]/.test(PAIRING_CODE_ALPHABET));
  } finally {
    kit.close();
  }
});

test('#9 the poll secret has at least 128 bits and codes, secrets and tokens are stored only as hashes', () => {
  const kit = createKit();
  try {
    const created = kit.pairing.createSession();
    assert.ok(Buffer.from(created.pollSecret, 'base64url').length >= 16);
    const dump = JSON.stringify(kit.db.prepare('SELECT * FROM pairing_sessions').all());
    assert.ok(!dump.includes(created.code));
    assert.ok(!dump.includes(created.pollSecret));
    const row = kit.db.prepare('SELECT code_hash, poll_secret_hash FROM pairing_sessions').get() as { code_hash: string; poll_secret_hash: string };
    assert.match(row.code_hash, /^[0-9a-f]{64}$/);
    assert.match(row.poll_secret_hash, /^[0-9a-f]{64}$/);
  } finally {
    kit.close();
  }
});

test('#9 pairing hands out the token exactly once and binds the allowed chat', () => {
  const kit = createKit({ env: ENV });
  try {
    kit.consent.grant('2001');
    const created = kit.pairing.createSession();
    assert.deepEqual(kit.pairing.poll(created.sessionId, created.pollSecret), { status: 'PENDING', token: null, tokenExpiresAt: null });

    const lower = ` ${created.code.slice(0, 4).toLowerCase()}-${created.code.slice(4).toLowerCase()} `;
    const confirmed = kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: 'Ada', code: lower });
    assert.ok(confirmed.ok);

    const first = kit.pairing.poll(created.sessionId, created.pollSecret);
    assert.equal(first.status, 'READY');
    assert.ok(first.token);
    assert.ok(first.tokenExpiresAt);
    assert.equal(kit.sessions.authenticate(first.token)?.principal.id, confirmed.principalId);

    const second = kit.pairing.poll(created.sessionId, created.pollSecret);
    assert.deepEqual(second, { status: 'CLAIMED', token: null, tokenExpiresAt: null });
    assert.equal(countRows(kit, 'sessions'), 1);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), confirmed.principalId);
  } finally {
    kit.close();
  }
});

test('P0-02 #9 AC2 without consent no principal, binding or token is created', () => {
  const kit = createKit({ env: ENV });
  try {
    const created = kit.pairing.createSession();
    const result = kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: 'Ada', code: created.code });
    assert.deepEqual(result, { ok: false, reason: 'NO_CONSENT' });
    const wrong = kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: 'ZZZZZZZZ' });
    assert.deepEqual(wrong, { ok: false, reason: 'NO_CONSENT' });
    assert.equal(countRows(kit, 'principals'), 0);
    assert.equal(countRows(kit, 'source_bindings'), 0);
    assert.equal(kit.pairing.poll(created.sessionId, created.pollSecret).status, 'PENDING');
    assert.equal(countRows(kit, 'sessions'), 0);
    kit.consent.revoke('2001');
    assert.equal(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }).ok, false);
  } finally {
    kit.close();
  }
});

test('#9 AC5 an expired code yields no binding and no token (shifted clock)', () => {
  const kit = createKit({ env: ENV });
  try {
    kit.consent.grant('2001');
    const created = kit.pairing.createSession();
    kit.clock.advance(5 * MIN - 1);
    const stillValid = kit.pairing.createSession();
    kit.clock.advance(1);
    const result = kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code });
    assert.deepEqual(result, { ok: false, reason: 'CODE_EXPIRED' });
    assert.equal(countRows(kit, 'principals'), 0);
    assert.equal(countRows(kit, 'source_bindings'), 0);
    assert.deepEqual(kit.pairing.poll(created.sessionId, created.pollSecret), { status: 'EXPIRED', token: null, tokenExpiresAt: null });
    assert.equal(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: stillValid.code }).ok, true);
  } finally {
    kit.close();
  }
});

test('#9 AC5 a code that was confirmed but not claimed in time yields no token', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    const created = kit.pairing.createSession();
    assert.ok(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }).ok);
    kit.clock.advance(5 * MIN);
    assert.equal(kit.pairing.poll(created.sessionId, created.pollSecret).token, null);
    assert.equal(countRows(kit, 'sessions'), 0);
  } finally {
    kit.close();
  }
});

test('#9 AC1 AC5 failed attempts per user are limited and a locked user gets nothing, even with a valid code', () => {
  const kit = createKit({ env: ENV });
  try {
    kit.consent.grant('2001');
    const created = kit.pairing.createSession();
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: 'AAAAAAA' + 'B' }), {
        ok: false,
        reason: 'CODE_INVALID',
      });
    }
    assert.deepEqual(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }), {
      ok: false,
      reason: 'RATE_LIMITED',
    });
    assert.equal(countRows(kit, 'principals'), 0);
    assert.equal(countRows(kit, 'source_bindings'), 0);
    assert.equal(kit.pairing.poll(created.sessionId, created.pollSecret).status, 'PENDING');

    kit.clock.advance(16 * MIN);
    const fresh = kit.pairing.createSession();
    assert.equal(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: fresh.code }).ok, true);
  } finally {
    kit.close();
  }
});

test('#9 AC5 the global guard stops brute force spread over many accounts', () => {
  const kit = createKit({ env: ENV });
  try {
    const created = kit.pairing.createSession();
    for (let user = 0; user < 13; user += 1) {
      const id = String(3000 + user);
      kit.consent.grant(id);
      for (let i = 0; i < 4; i += 1) kit.pairing.confirmFromBot({ telegramUserId: id, displayName: null, code: 'CCCCCCCC' });
    }
    kit.consent.grant('2001');
    assert.deepEqual(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }), {
      ok: false,
      reason: 'RATE_LIMITED',
    });
    assert.equal(countRows(kit, 'principals'), 0);
    kit.clock.advance(11 * MIN);
    const fresh = kit.pairing.createSession();
    assert.equal(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: fresh.code }).ok, true);
  } finally {
    kit.close();
  }
});

test('#9 failed attempts store who and when, never the code that was typed', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: 'QWERTYUP' });
    const dump = JSON.stringify(kit.db.prepare('SELECT * FROM pairing_failures').all());
    assert.ok(!dump.includes('QWERTYUP'));
    assert.equal(countRows(kit, 'pairing_failures'), 1);
  } finally {
    kit.close();
  }
});

test('#9 a code works once, and malformed input is just an invalid code', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    kit.consent.grant('2002');
    const created = kit.pairing.createSession();
    assert.ok(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }).ok);
    assert.deepEqual(kit.pairing.confirmFromBot({ telegramUserId: '2002', displayName: null, code: created.code }), {
      ok: false,
      reason: 'CODE_INVALID',
    });
    for (const bad of ['', 'short', 'ILO01ILO', 'x'.repeat(500)]) {
      assert.deepEqual(kit.pairing.confirmFromBot({ telegramUserId: '2002', displayName: null, code: bad }), {
        ok: false,
        reason: 'CODE_INVALID',
      });
    }
    assert.deepEqual(kit.pairing.confirmFromBot({ telegramUserId: 'abc', displayName: null, code: created.code }), {
      ok: false,
      reason: 'CODE_INVALID',
    });
    assert.equal(countRows(kit, 'principals'), 1);
  } finally {
    kit.close();
  }
});

test('#9 polling with a wrong secret or an unknown session is UNAUTHORIZED and yields no token', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    const created = kit.pairing.createSession();
    assert.ok(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }).ok);
    assert.throws(() => kit.pairing.poll(created.sessionId, 'wrong'), { code: 'UNAUTHORIZED' });
    assert.throws(() => kit.pairing.poll(created.sessionId, created.code), { code: 'UNAUTHORIZED' });
    assert.throws(() => kit.pairing.poll('pair_unknown', created.pollSecret), { code: 'UNAUTHORIZED' });
    assert.equal(countRows(kit, 'sessions'), 0);
    assert.equal(kit.pairing.poll(created.sessionId, created.pollSecret).status, 'READY');
  } finally {
    kit.close();
  }
});

test('#9 AC5 repeated wrong poll secrets burn the session', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    const created = kit.pairing.createSession();
    for (let i = 0; i < 5; i += 1) assert.throws(() => kit.pairing.poll(created.sessionId, `guess${i}`), { code: 'UNAUTHORIZED' });
    assert.deepEqual(kit.pairing.poll(created.sessionId, created.pollSecret), { status: 'EXPIRED', token: null, tokenExpiresAt: null });
    assert.deepEqual(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }), {
      ok: false,
      reason: 'CODE_INVALID',
    });
    assert.equal(countRows(kit, 'principals'), 0);
  } finally {
    kit.close();
  }
});

test('#9 a second pairing of the same user reuses the principal, and a later user cannot take over the bound chat', () => {
  const kit = createKit({ env: ENV });
  try {
    const a = pairUser(kit, '2001', 'Ada');
    const again = pairUser(kit, '2001', 'Ada L.');
    assert.equal(again.principalId, a.principalId);
    assert.equal(countRows(kit, 'principals'), 1);
    assert.equal(kit.directory.get(a.principalId)?.displayName, 'Ada L.');
    assert.ok(kit.sessions.authenticate(a.token));

    const b = pairUser(kit, '2002', 'Bob');
    assert.notEqual(b.principalId, a.principalId);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), a.principalId);
    assert.equal(kit.sessions.authenticate(a.token)?.principal.id, a.principalId);
    assert.equal(kit.sessions.authenticate(b.token)?.principal.id, b.principalId);
  } finally {
    kit.close();
  }
});

test('#9 the configured topic is bound, without a configured chat nothing is bound', () => {
  const topic = createKit({ env: { ...ENV, TELEGRAM_ALLOWED_THREAD_ID: '7' } });
  try {
    const { principalId } = pairUser(topic, '2001');
    assert.equal(topic.directory.resolveOwner({ chatId: GROUP, threadId: '7' }), principalId);
    assert.equal(topic.directory.resolveOwner({ chatId: GROUP, threadId: '8' }), null);
  } finally {
    topic.close();
  }
  const none = createKit();
  try {
    pairUser(none, '2001');
    assert.equal(countRows(none, 'source_bindings'), 0);
  } finally {
    none.close();
  }
});

test('the number of open pairing sessions is bounded', () => {
  const kit = createKit();
  try {
    for (let i = 0; i < 1000; i += 1) kit.pairing.createSession();
    assert.throws(() => kit.pairing.createSession(), { code: 'RATE_LIMITED' });
    kit.clock.advance(6 * MIN);
    assert.ok(kit.pairing.createSession());
  } finally {
    kit.close();
  }
});

test('#9 only a listed owner can take the allowed chat binding, and a stranger who pairs first cannot claim it', () => {
  const kit = createKit({ env: { ...ENV, TELEGRAM_OWNER_USER_IDS: '111, 112' } });
  try {
    const stranger = pairUser(kit, '999', 'Stranger');
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), null);
    assert.equal(countRows(kit, 'source_bindings'), 0);
    // The stranger still gets a device, which sees only the stranger's own (empty) data.
    assert.equal(kit.sessions.authenticate(stranger.token)?.principal.id, stranger.principalId);

    kit.consent.grant('111');
    const created = kit.pairing.createSession();
    const owner = kit.pairing.confirmFromBot({ telegramUserId: '111', displayName: 'Owner', code: created.code });
    assert.ok(owner.ok);
    assert.equal(owner.chatBound, true);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), owner.principalId);

    const late = kit.pairing.createSession();
    kit.consent.grant('999');
    const refused = kit.pairing.confirmFromBot({ telegramUserId: '999', displayName: null, code: late.code });
    assert.ok(refused.ok);
    assert.equal(refused.chatBound, false);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), owner.principalId);
  } finally {
    kit.close();
  }
});

test('#9 pairing reports whether the allowed chat was bound', () => {
  const open = createKit({ env: ENV });
  try {
    open.consent.grant('2001');
    open.consent.grant('2002');
    const first = open.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: open.pairing.createSession().code });
    const second = open.pairing.confirmFromBot({ telegramUserId: '2002', displayName: null, code: open.pairing.createSession().code });
    assert.ok(first.ok && second.ok);
    assert.equal(first.chatBound, true);
    assert.equal(second.chatBound, false);
  } finally {
    open.close();
  }
  const none = createKit();
  try {
    none.consent.grant('2001');
    const result = none.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: none.pairing.createSession().code });
    assert.ok(result.ok);
    assert.equal('chatBound' in result, false);
  } finally {
    none.close();
  }
});

test('#9 AC5 a confirmed code can still be collected after the code TTL, within its own claim window', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    const created = kit.pairing.createSession();
    kit.clock.advance(5 * MIN - 1000);
    const confirmed = kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code });
    assert.ok(confirmed.ok);
    kit.clock.advance(2000);
    const polled = kit.pairing.poll(created.sessionId, created.pollSecret);
    assert.equal(polled.status, 'READY');
    assert.ok(polled.token);
    assert.equal(kit.sessions.authenticate(polled.token)?.principal.id, confirmed.principalId);

    // A confirmed code nobody collects lapses after the window and then yields no token.
    kit.consent.grant('2002');
    const other = kit.pairing.createSession();
    assert.ok(kit.pairing.confirmFromBot({ telegramUserId: '2002', displayName: null, code: other.code }).ok);
    kit.clock.advance(5 * MIN);
    assert.deepEqual(kit.pairing.poll(other.sessionId, other.pollSecret), { status: 'EXPIRED', token: null, tokenExpiresAt: null });
  } finally {
    kit.close();
  }
});

test('#9 a swept session still answers EXPIRED for a short while, so the device can tell it from a bad secret', () => {
  const kit = createKit();
  try {
    const created = kit.pairing.createSession();
    kit.clock.advance(5 * MIN + 1000);
    kit.privacy.runRetention();
    assert.deepEqual(kit.pairing.poll(created.sessionId, created.pollSecret), { status: 'EXPIRED', token: null, tokenExpiresAt: null });
    kit.clock.advance(11 * MIN);
    kit.privacy.runRetention();
    assert.throws(() => kit.pairing.poll(created.sessionId, created.pollSecret), { code: 'UNAUTHORIZED' });

    // A confirmed session is kept for its claim window, plus the same grace.
    kit.consent.grant('2001');
    const ready = kit.pairing.createSession();
    assert.ok(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: ready.code }).ok);
    kit.clock.advance(5 * MIN + 5 * MIN);
    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'pairing_sessions'), 1);
    kit.clock.advance(6 * MIN);
    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'pairing_sessions'), 0);
  } finally {
    kit.close();
  }
});

test('TELEGRAM_OWNER_USER_IDS accepts decimal ids and rejects anything else', () => {
  const kit = createKit({ env: { TELEGRAM_OWNER_USER_IDS: '111,222,111' } });
  try {
    assert.deepEqual(kit.config.telegram.ownerUserIds, ['111', '222']);
  } finally {
    kit.close();
  }
  assert.throws(() => createKit({ env: { TELEGRAM_OWNER_USER_IDS: '111,abc' } }), /TELEGRAM_OWNER_USER_IDS/);
  assert.throws(() => createKit({ env: { TELEGRAM_OWNER_USER_IDS: '0123' } }), /TELEGRAM_OWNER_USER_IDS/);
});
