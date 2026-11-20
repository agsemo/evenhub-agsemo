import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countRows, createKit, pairUser } from './identity-test-support.ts';

const GROUP = '-1001234567890';

test('#9 principals are found by Telegram id and by principal id, ids stay decimal strings', () => {
  const kit = createKit();
  try {
    const big = '9007199254740993';
    const { principalId } = pairUser(kit, big, '  Ada  ');
    const found = kit.directory.findByTelegramUserId(big);
    assert.ok(found);
    assert.equal(found.id, principalId);
    assert.equal(found.telegramUserId, big);
    assert.equal(found.displayName, 'Ada');
    assert.equal(found.timezone, 'UTC');
    assert.deepEqual(kit.directory.get(principalId), found);
    assert.equal(kit.directory.findByTelegramUserId('9007199254740992'), null);
    assert.equal(kit.directory.get('prn_unknown'), null);
  } finally {
    kit.close();
  }
});

test('#9 resolveOwner follows the binding, a chat-wide binding covers every topic', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), null);
    kit.directory.bindSource({ principalId, chatId: GROUP, threadId: null });
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), principalId);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: '42' }), principalId);
    assert.equal(kit.directory.resolveOwner({ chatId: '-1009999999999', threadId: null }), null);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP.slice(1), threadId: null }), null);
  } finally {
    kit.close();
  }
});

test('#9 a topic binding covers only that topic, and an exact topic wins over a chat-wide binding', () => {
  const kit = createKit();
  try {
    const a = pairUser(kit, '2001');
    const b = pairUser(kit, '2002');
    kit.directory.bindSource({ principalId: a.principalId, chatId: GROUP, threadId: '7' });
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: '7' }), a.principalId);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: '8' }), null);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), null);
    kit.directory.bindSource({ principalId: b.principalId, chatId: GROUP, threadId: null });
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: '7' }), a.principalId);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: '8' }), b.principalId);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), b.principalId);
  } finally {
    kit.close();
  }
});

test('#9 bindSource is idempotent and replaces another principal for the same scope', () => {
  const kit = createKit();
  try {
    const a = pairUser(kit, '2001');
    const b = pairUser(kit, '2002');
    kit.directory.bindSource({ principalId: a.principalId, chatId: GROUP, threadId: null });
    kit.directory.bindSource({ principalId: a.principalId, chatId: GROUP, threadId: null });
    assert.equal(countRows(kit, 'source_bindings', 'revoked_at IS NULL'), 1);
    kit.directory.bindSource({ principalId: b.principalId, chatId: GROUP, threadId: null });
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), b.principalId);
    assert.equal(countRows(kit, 'source_bindings', 'revoked_at IS NULL'), 1);
    assert.equal(countRows(kit, 'source_bindings'), 2);
    kit.directory.bindSource({ principalId: a.principalId, chatId: GROUP, threadId: null });
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), a.principalId);
  } finally {
    kit.close();
  }
});

test('bindSource rejects malformed ids and unknown principals', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    assert.throws(() => kit.directory.bindSource({ principalId, chatId: '12abc', threadId: null }), { code: 'BAD_REQUEST' });
    assert.throws(() => kit.directory.bindSource({ principalId, chatId: GROUP, threadId: '0' }), { code: 'BAD_REQUEST' });
    assert.throws(() => kit.directory.bindSource({ principalId, chatId: GROUP, threadId: '-3' }), { code: 'BAD_REQUEST' });
    assert.throws(() => kit.directory.bindSource({ principalId: 'prn_missing', chatId: GROUP, threadId: null }), { code: 'NOT_FOUND' });
    assert.equal(kit.directory.resolveOwner({ chatId: "1' OR '1'='1", threadId: null }), null);
  } finally {
    kit.close();
  }
});

test('P0-02 an owner whose consent is revoked no longer receives handoffs', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    kit.directory.bindSource({ principalId, chatId: GROUP, threadId: null });
    kit.consent.revoke('2001');
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), null);
    kit.consent.grant('2001');
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), principalId);
  } finally {
    kit.close();
  }
});
