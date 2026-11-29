import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countRows, createKit, pairUser, seedItem, SEED_TEXT, stepStatus } from './identity-test-support.ts';
import { reserveDemoWrites } from './write-quota.ts';

const GROUP = '-1001234567890';
const HOUR = 3_600_000;
const DAY = 86_400_000;

test('forget removes personal demo usage even for a tombstone and preserves the anonymous global reservation', () => {
  const kit = createKit();
  try {
    const owner = pairUser(kit, '2001');
    seedItem(kit, owner.principalId, [{ steps: [{ type: 'telegram.reply', status: 'SUCCEEDED' }], state: 'SUCCEEDED' }]);
    reserveDemoWrites(kit.db, {
      ownerId: owner.principalId, count: 1, day: kit.clock.now().toISOString().slice(0, 10),
      now: kit.clock.now().toISOString(), limits: { dailyLimit: 4, principalDailyLimit: 2 },
    });
    kit.privacy.forget('2001');
    assert.equal(countRows(kit, 'principals', 'id = ?', owner.principalId), 1, 'receipt references keep a tombstone');
    assert.equal(countRows(kit, 'demo_write_usage'), 0);
    assert.equal(value(kit, 'SELECT writes FROM demo_write_global_usage'), 1);
  } finally {
    kit.close();
  }
});

test('retention bounds both demo counters to seven UTC dates', () => {
  const kit = createKit();
  try {
    const owner = pairUser(kit, '2001');
    reserveDemoWrites(kit.db, {
      ownerId: owner.principalId, count: 1, day: kit.clock.now().toISOString().slice(0, 10),
      now: kit.clock.now().toISOString(), limits: { dailyLimit: 4, principalDailyLimit: 2 },
    });
    kit.clock.advance(6 * DAY);
    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'demo_write_usage'), 1);
    assert.equal(countRows(kit, 'demo_write_global_usage'), 1);
    kit.clock.advance(DAY);
    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'demo_write_usage'), 0);
    assert.equal(countRows(kit, 'demo_write_global_usage'), 0);
  } finally {
    kit.close();
  }
});

test('retention prunes old AI usage on UTC date boundaries for active principals', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    const insert = kit.db.prepare('INSERT INTO ai_turn_usage (owner_id, day, turns, updated_at) VALUES (?, ?, ?, ?)');
    kit.clock.set('2026-11-29T00:00:01.000Z');
    const now = kit.clock.now();
    const prior = '2026-11-21';
    const cutoff = '2026-11-22';
    const current = '2026-11-29';
    insert.run(principalId, prior, 4, now.toISOString());
    insert.run(principalId, cutoff, 5, now.toISOString());
    insert.run(principalId, current, 30, now.toISOString());

    // The injected clock is a fixed UTC timestamp; date-only quota keys are UTC calendar dates.
    const rows = () => (kit.db.prepare('SELECT day, turns FROM ai_turn_usage WHERE owner_id = ? ORDER BY day').all(principalId) as { day: string; turns: number }[])
      .map(({ day, turns }) => ({ day, turns }));
    assert.deepEqual(rows().map((row) => row.day), [prior, cutoff, current]);

    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'principals', 'id = ? AND deleted_at IS NULL', principalId), 1, 'the profile remains active');
    assert.deepEqual(rows(), [{ day: cutoff, turns: 5 }, { day: current, turns: 30 }], 'cutoff day and full current quota remain');

    kit.clock.set('2026-11-30T00:00:01.000Z');
    kit.privacy.runRetention();
    assert.deepEqual(rows(), [{ day: current, turns: 30 }], 'the prior cutoff date expires after UTC midnight');
    kit.privacy.runRetention();
    assert.deepEqual(rows(), [{ day: current, turns: 30 }], 'a repeated sweep is idempotent');
  } finally {
    kit.close();
  }
});

function value(kit: ReturnType<typeof createKit>, sql: string, ...params: string[]): unknown {
  const row = kit.db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  return row === undefined ? undefined : Object.values(row)[0];
}

test('#9 AC4 #12 AC3 /forget revokes tokens and consent, removes the principal and its binding', () => {
  const kit = createKit({ env: { TELEGRAM_ALLOWED_CHAT_ID: GROUP } });
  try {
    const a = pairUser(kit, '2001', 'Ada');
    const other = pairUser(kit, '2002');
    seedItem(kit, a.principalId);
    kit.sessions.issue(a.principalId);

    const result = kit.privacy.forget('2001');
    assert.deepEqual(result, { principalDeleted: true, sessionsRevoked: 2, stepsStopped: 0 });
    assert.equal(kit.sessions.authenticate(a.token), null);
    assert.equal(kit.consent.hasConsent('2001'), false);
    assert.equal(kit.directory.findByTelegramUserId('2001'), null);
    assert.equal(kit.directory.get(a.principalId), null);
    assert.equal(kit.directory.resolveOwner({ chatId: GROUP, threadId: null }), null);
    assert.equal(countRows(kit, 'principals', 'id = ?', a.principalId), 0);
    assert.equal(countRows(kit, 'work_items', 'owner_id = ?', a.principalId), 0);
    assert.equal(value(kit, 'SELECT text FROM inbox_updates'), null);
    assert.ok(kit.sessions.authenticate(other.token));

    // Pairing again needs fresh consent.
    const created = kit.pairing.createSession();
    assert.deepEqual(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: created.code }), {
      ok: false,
      reason: 'NO_CONSENT',
    });
  } finally {
    kit.close();
  }
});

test('#9 AC4 the token is invalid after DELETE /v1/profile semantics (deleteProfile) too', () => {
  const kit = createKit();
  try {
    const a = pairUser(kit, '2001');
    const result = kit.privacy.deleteProfile(a.principalId);
    assert.equal(result.principalDeleted, true);
    assert.equal(result.sessionsRevoked, 1);
    assert.equal(kit.sessions.authenticate(a.token), null);
    assert.equal(kit.consent.hasConsent('2001'), false);
    assert.equal(kit.directory.get(a.principalId), null);
    assert.deepEqual(kit.privacy.deleteProfile(a.principalId), { principalDeleted: false, sessionsRevoked: 0, stepsStopped: 0 });
  } finally {
    kit.close();
  }
});

test('#12 AC3 forget stops only steps that have not started and leaves sending and finished steps alone', () => {
  const kit = createKit();
  try {
    const a = pairUser(kit, '2001');
    const b = pairUser(kit, '2002');
    const mine = seedItem(kit, a.principalId, [
      { steps: [{ type: 'notion.create_task', status: 'PENDING' }, { type: 'telegram.reply', status: 'PENDING' }], state: 'CONFIRMED' },
      { steps: [{ type: 'notion.create_task', status: 'SUCCEEDED' }, { type: 'telegram.reply', status: 'PENDING' }], withReceipts: true },
      { steps: [{ type: 'notion.create_task', status: 'SENDING' }, { type: 'telegram.reply', status: 'PENDING' }] },
      { steps: [{ type: 'notion.create_task', status: 'UNKNOWN' }, { type: 'telegram.reply', status: 'SKIPPED' }], withReceipts: true },
    ]);
    const theirs = seedItem(kit, b.principalId, [
      { steps: [{ type: 'notion.create_task', status: 'PENDING' }, { type: 'telegram.reply', status: 'PENDING' }], state: 'CONFIRMED' },
    ], '2002');
    const s = mine.stepIds;

    const result = kit.privacy.forget('2001');
    assert.equal(result.stepsStopped, 4);
    assert.equal(result.principalDeleted, true);

    assert.deepEqual(
      s.map((id) => stepStatus(kit, id)),
      ['SKIPPED', 'SKIPPED', 'SUCCEEDED', 'SKIPPED', 'SENDING', 'SKIPPED', 'UNKNOWN', 'SKIPPED'],
    );
    // The worker reads a payload once when it claims the step, so the sending step loses its text too.
    assert.equal(value(kit, 'SELECT payload_json FROM outbox_steps WHERE id = ?', s[4]!), null);
    assert.equal(value(kit, 'SELECT payload_json FROM outbox_steps WHERE id = ?', s[2]!), null);
    assert.equal(value(kit, 'SELECT payload_json FROM outbox_steps WHERE id = ?', s[0]!), null);
    assert.equal(countRows(kit, 'receipts', 'proposal_id IN (?, ?)', mine.proposalIds[1]!, mine.proposalIds[3]!), 2);

    // Content is gone, the rows that carry sending and finished steps stay as content-free shells.
    assert.equal(value(kit, 'SELECT snapshot_json FROM proposals WHERE id = ?', mine.proposalIds[2]!), null);
    assert.equal(value(kit, 'SELECT summary FROM work_items WHERE id = ?', mine.itemId), null);
    assert.equal(value(kit, 'SELECT evidence_json FROM work_items WHERE id = ?', mine.itemId), null);
    assert.equal(value(kit, 'SELECT targets_json FROM work_items WHERE id = ?', mine.itemId), null);
    assert.equal(value(kit, 'SELECT text FROM inbox_updates WHERE id = ?', mine.inboxUpdateId), null);
    assert.equal(value(kit, 'SELECT state FROM proposals WHERE id = ?', mine.proposalIds[0]!), 'CANCELLED');

    // The owner is gone for every purpose, even though a row remains for the foreign keys.
    assert.equal(kit.directory.get(a.principalId), null);
    assert.equal(kit.directory.findByTelegramUserId('2001'), null);
    const tomb = kit.db.prepare('SELECT telegram_user_id, display_name, scopes, deleted_at FROM principals WHERE id = ?').get(a.principalId) as Record<string, string | null>;
    assert.notEqual(tomb.telegram_user_id, '2001');
    assert.equal(tomb.display_name, null);
    assert.equal(tomb.scopes, '[]');
    assert.ok(tomb.deleted_at);
    assert.equal(kit.sessions.authenticate(a.token), null);

    // Another principal is untouched.
    assert.deepEqual(theirs.stepIds.map((id) => stepStatus(kit, id)), ['PENDING', 'PENDING']);
    assert.notEqual(value(kit, 'SELECT summary FROM work_items WHERE id = ?', theirs.itemId), null);
    assert.ok(kit.sessions.authenticate(b.token));

    // The user can start over: a new principal, not the old rows.
    kit.consent.grant('2001');
    const again = pairUser(kit, '2001');
    assert.notEqual(again.principalId, a.principalId);
  } finally {
    kit.close();
  }
});

test('#12 forgetting a user without a profile only revokes consent and drops stored text', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    const bystander = pairUser(kit, '2002');
    seedItem(kit, bystander.principalId); // inbox text authored by Telegram user 2001
    const result = kit.privacy.forget('2001');
    assert.deepEqual(result, { principalDeleted: false, sessionsRevoked: 0, stepsStopped: 0 });
    assert.equal(kit.consent.hasConsent('2001'), false);
    assert.equal(value(kit, 'SELECT text FROM inbox_updates'), null);
    assert.ok(kit.sessions.authenticate(bystander.token));
    assert.deepEqual(kit.privacy.forget('not-an-id'), { principalDeleted: false, sessionsRevoked: 0, stepsStopped: 0 });
  } finally {
    kit.close();
  }
});

test('#12 AC2 retention removes raw audio after at most one hour (shifted clock)', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    const insert = kit.db.prepare('INSERT INTO audio_buffers (id, owner_id, mime_type, data, created_at) VALUES (?, ?, ?, ?, ?)');
    insert.run('aud_1', principalId, 'audio/wav', new Uint8Array([1, 2, 3]), kit.clock.now().toISOString());
    // Sweeps run every 5 minutes, so the cut is made one sweep early to keep every deletion within the hour.
    kit.clock.advance(54 * 60_000);
    assert.equal(kit.privacy.runRetention().audioPurged, 0);
    assert.equal(countRows(kit, 'audio_buffers'), 1);
    kit.clock.advance(2 * 60_000);
    assert.equal(kit.privacy.runRetention().audioPurged, 1);
    assert.equal(countRows(kit, 'audio_buffers'), 0);
    assert.equal(kit.privacy.runRetention().audioPurged, 0);
  } finally {
    kit.close();
  }
});

test('#12 AC2 retention removes texts after 24 hours but keeps steps that still have to run (shifted clock)', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    const seeded = seedItem(kit, principalId, [
      { steps: [{ type: 'notion.create_task', status: 'SUCCEEDED' }, { type: 'telegram.reply', status: 'PENDING' }], state: 'EXECUTING' },
    ]);
    kit.clock.advance(23 * HOUR);
    assert.equal(kit.privacy.runRetention().textPurged, 0);
    assert.equal(value(kit, 'SELECT text FROM inbox_updates'), SEED_TEXT);
    assert.equal(value(kit, 'SELECT summary FROM work_items'), SEED_TEXT);

    kit.clock.advance(2 * HOUR);
    const result = kit.privacy.runRetention();
    assert.equal(result.textPurged, 4);
    assert.equal(value(kit, 'SELECT text FROM inbox_updates'), null);
    assert.equal(value(kit, 'SELECT summary FROM work_items'), null);
    assert.equal(value(kit, 'SELECT evidence_json FROM work_items'), null);
    assert.equal(value(kit, 'SELECT status FROM work_items'), 'EXPIRED');
    assert.equal(value(kit, 'SELECT snapshot_json FROM proposals'), null);
    assert.equal(value(kit, 'SELECT payload_json FROM outbox_steps WHERE id = ?', seeded.stepIds[0]!), null);
    assert.notEqual(value(kit, 'SELECT payload_json FROM outbox_steps WHERE id = ?', seeded.stepIds[1]!), null);
    assert.equal(stepStatus(kit, seeded.stepIds[1]!), 'PENDING');
    assert.equal(kit.privacy.runRetention().textPurged, 0);
  } finally {
    kit.close();
  }
});

test('#12 AC2 retention removes content-free receipts after 7 days and then the empty shells (shifted clock)', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    seedItem(kit, principalId, [
      { steps: [{ type: 'notion.create_task', status: 'SUCCEEDED' }, { type: 'telegram.reply', status: 'FAILED' }], state: 'PARTIAL', withReceipts: true },
    ]);
    kit.clock.advance(6 * DAY);
    assert.equal(kit.privacy.runRetention().receiptsDeleted, 0);
    assert.equal(countRows(kit, 'receipts'), 2);
    kit.clock.advance(2 * DAY);
    const result = kit.privacy.runRetention();
    assert.equal(result.receiptsDeleted, 2);
    assert.equal(countRows(kit, 'receipts'), 0);
    assert.equal(countRows(kit, 'proposals'), 0);
    assert.equal(countRows(kit, 'outbox_steps'), 0);
    assert.equal(countRows(kit, 'work_items'), 0);
    assert.equal(countRows(kit, 'inbox_updates'), 0);
    assert.equal(kit.privacy.runRetention().receiptsDeleted, 0);
  } finally {
    kit.close();
  }
});

test('#12 AC2 retention removes expired pairing sessions and old failed attempts (shifted clock)', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    kit.pairing.createSession();
    kit.pairing.createSession();
    kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: null, code: 'BBBBBBBB' });
    kit.clock.advance(14 * 60_000);
    assert.equal(kit.privacy.runRetention().pairingExpired, 0);
    kit.clock.advance(2 * 60_000);
    assert.equal(kit.privacy.runRetention().pairingExpired, 2);
    assert.equal(countRows(kit, 'pairing_sessions'), 0);
    assert.equal(countRows(kit, 'pairing_failures'), 1);
    kit.clock.advance(DAY);
    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'pairing_failures'), 0);
  } finally {
    kit.close();
  }
});

test('#12 retention deletes a forgotten principal row once nothing refers to it any more', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    seedItem(kit, principalId, [{ steps: [{ type: 'notion.create_task', status: 'SUCCEEDED' }, { type: 'telegram.reply', status: 'PENDING' }], withReceipts: true, state: 'EXECUTING' }]);
    kit.privacy.forget('2001');
    assert.equal(countRows(kit, 'principals', 'id = ?', principalId), 1);
    kit.clock.advance(8 * DAY);
    kit.privacy.runRetention();
    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'principals', 'id = ?', principalId), 0);
  } finally {
    kit.close();
  }
});

test('#12 retention windows follow the configuration', () => {
  const kit = createKit({ env: { RETENTION_AUDIO_MINUTES: '5', RETENTION_TEXT_HOURS: '2' } });
  try {
    const { principalId } = pairUser(kit, '2001');
    kit.db.prepare("INSERT INTO audio_buffers (id, owner_id, mime_type, data, created_at) VALUES ('a', ?, 'audio/wav', x'00', ?)").run(principalId, kit.clock.now().toISOString());
    seedItem(kit, principalId);
    kit.clock.advance(6 * 60_000);
    assert.equal(kit.privacy.runRetention().audioPurged, 1);
    assert.equal(value(kit, 'SELECT text FROM inbox_updates'), SEED_TEXT);
    kit.clock.advance(2 * HOUR);
    assert.ok(kit.privacy.runRetention().textPurged > 0);
  } finally {
    kit.close();
  }
});

test('#12 AC3 forgetting an author scrubs the text in items owned by someone else, their drafts and unstarted steps', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    const owner = pairUser(kit, '2002');
    const wrote = seedItem(
      kit,
      owner.principalId,
      [
        { steps: [{ type: 'notion.create_task', status: 'PENDING' }, { type: 'telegram.reply', status: 'PENDING' }], state: 'CONFIRMED' },
        { steps: [{ type: 'notion.create_task', status: 'SENDING' }, { type: 'telegram.reply', status: 'PENDING' }] },
        { steps: [{ type: 'notion.create_task', status: 'SUCCEEDED' }, { type: 'telegram.reply', status: 'FAILED' }], withReceipts: true },
        { steps: [], state: 'AWAITING_CONFIRMATION' },
      ],
      '2001',
    );
    const other = seedItem(
      kit,
      owner.principalId,
      [{ steps: [{ type: 'notion.create_task', status: 'PENDING' }, { type: 'telegram.reply', status: 'PENDING' }], state: 'CONFIRMED' }],
      '2003',
    );

    const result = kit.privacy.forget('2001');
    assert.deepEqual(result, { principalDeleted: false, sessionsRevoked: 0, stepsStopped: 3 });

    const w = wrote.stepIds;
    assert.deepEqual(
      w.map((id) => stepStatus(kit, id)),
      ['SKIPPED', 'SKIPPED', 'SENDING', 'SKIPPED', 'SUCCEEDED', 'FAILED'],
    );
    for (const id of w) assert.equal(value(kit, 'SELECT payload_json FROM outbox_steps WHERE id = ?', id), null);
    for (const column of ['summary', 'evidence_json', 'targets_json', 'notion_context_json', 'due_at']) {
      assert.equal(value(kit, `SELECT ${column} FROM work_items WHERE id = ?`, wrote.itemId), null, column);
    }
    assert.equal(value(kit, 'SELECT status FROM work_items WHERE id = ?', wrote.itemId), 'REVOKED');
    assert.equal(value(kit, 'SELECT text FROM inbox_updates WHERE id = ?', wrote.inboxUpdateId), null);
    for (const id of wrote.proposalIds) {
      assert.equal(value(kit, 'SELECT snapshot_json FROM proposals WHERE id = ?', id), null);
    }
    assert.equal(value(kit, 'SELECT state FROM proposals WHERE id = ?', wrote.proposalIds[0]!), 'CANCELLED');
    assert.equal(value(kit, 'SELECT state FROM proposals WHERE id = ?', wrote.proposalIds[3]!), 'CANCELLED');
    assert.equal(countRows(kit, 'receipts', 'proposal_id = ?', wrote.proposalIds[2]!), 2);

    // The owner and what another author wrote are untouched.
    assert.ok(kit.sessions.authenticate(owner.token));
    assert.equal(value(kit, 'SELECT summary FROM work_items WHERE id = ?', other.itemId), SEED_TEXT);
    assert.equal(value(kit, 'SELECT text FROM inbox_updates WHERE id = ?', other.inboxUpdateId), SEED_TEXT);
    assert.notEqual(value(kit, 'SELECT snapshot_json FROM proposals WHERE id = ?', other.proposalIds[0]!), null);
    assert.deepEqual(other.stepIds.map((id) => stepStatus(kit, id)), ['PENDING', 'PENDING']);
  } finally {
    kit.close();
  }
});

test('#12 AC3 forgetting an owner also scrubs the inbox text of items other people wrote', () => {
  const kit = createKit();
  try {
    const a = pairUser(kit, '2001');
    const b = pairUser(kit, '2002');
    const mine = seedItem(kit, a.principalId, [], '2003');
    const theirs = seedItem(kit, b.principalId, [], '2004');
    kit.privacy.forget('2001');
    assert.equal(value(kit, 'SELECT text FROM inbox_updates WHERE id = ?', mine.inboxUpdateId), null);
    assert.equal(value(kit, 'SELECT text FROM inbox_updates WHERE id = ?', theirs.inboxUpdateId), SEED_TEXT);
  } finally {
    kit.close();
  }
});

test('#12 AC3 forget deletes the raw audio of the principal and an unclaimed confirmed pairing session', () => {
  const kit = createKit();
  try {
    const a = pairUser(kit, '2001');
    const b = pairUser(kit, '2002');
    const insert = kit.db.prepare('INSERT INTO audio_buffers (id, owner_id, mime_type, data, created_at) VALUES (?, ?, ?, ?, ?)');
    const now = kit.clock.now().toISOString();
    insert.run('aud_a', a.principalId, 'audio/wav', new Uint8Array([1]), now);
    insert.run('aud_b', b.principalId, 'audio/wav', new Uint8Array([2]), now);

    // 2001 pairs a second device that never polls, 2002 does the same.
    for (const id of ['2001', '2002']) {
      const created = kit.pairing.createSession();
      assert.ok(kit.pairing.confirmFromBot({ telegramUserId: id, displayName: null, code: created.code }).ok);
    }
    assert.equal(countRows(kit, 'pairing_sessions', "status = 'READY'"), 2);

    kit.privacy.forget('2001');
    assert.equal(countRows(kit, 'audio_buffers', 'owner_id = ?', a.principalId), 0);
    assert.equal(countRows(kit, 'audio_buffers', 'owner_id = ?', b.principalId), 1);
    assert.equal(countRows(kit, 'pairing_sessions', "status = 'READY'"), 1);
    assert.equal(countRows(kit, 'pairing_sessions', 'telegram_user_id = ?', '2001'), 0);
  } finally {
    kit.close();
  }
});

test('#12 AC2 retention removes the text of a step that is sending, and old device sessions (shifted clock)', () => {
  const kit = createKit();
  try {
    const { principalId } = pairUser(kit, '2001');
    const seeded = seedItem(kit, principalId, [
      { steps: [{ type: 'notion.create_task', status: 'SENDING' }, { type: 'telegram.reply', status: 'PENDING' }], state: 'EXECUTING' },
    ]);
    assert.equal(countRows(kit, 'sessions'), 1);
    kit.clock.advance(25 * HOUR);
    kit.privacy.runRetention();
    assert.equal(value(kit, 'SELECT payload_json FROM outbox_steps WHERE id = ?', seeded.stepIds[0]!), null);
    assert.equal(stepStatus(kit, seeded.stepIds[0]!), 'SENDING');

    // The device session expired a day ago but is kept until the receipts' window is over.
    assert.equal(countRows(kit, 'sessions'), 1);
    kit.clock.advance(7 * DAY);
    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'sessions'), 0);
  } finally {
    kit.close();
  }
});

test('#12 AC2 raw audio never outlives one hour, whatever the sweep interval or configuration', () => {
  assert.throws(() => createKit({ env: { RETENTION_AUDIO_MINUTES: '120' } }), /RETENTION_AUDIO_MINUTES/);
  const kit = createKit({ env: { RETENTION_INTERVAL_MS: String(10 * 60_000) } });
  try {
    const { principalId } = pairUser(kit, '2001');
    kit.db.prepare("INSERT INTO audio_buffers (id, owner_id, mime_type, data, created_at) VALUES ('a', ?, 'audio/wav', x'00', ?)").run(principalId, kit.clock.now().toISOString());
    // A sweep at 49 minutes would be followed by the next at 59, so the cut is made at 50.
    kit.clock.advance(49 * 60_000);
    assert.equal(kit.privacy.runRetention().audioPurged, 0);
    kit.clock.advance(2 * 60_000);
    assert.equal(kit.privacy.runRetention().audioPurged, 1);
  } finally {
    kit.close();
  }
});

test('#12 a revoked consent row is deleted by retention after the receipt window, an active one never', () => {
  const kit = createKit();
  try {
    kit.consent.grant('2001');
    kit.consent.grant('2002');
    kit.privacy.forget('2001');
    assert.equal(countRows(kit, 'consents'), 2, 'the revocation is recorded at first');
    kit.clock.advance(6 * DAY);
    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'consents'), 2);
    kit.clock.advance(2 * DAY);
    kit.privacy.runRetention();
    assert.equal(countRows(kit, 'consents'), 1);
    assert.equal(kit.consent.hasConsent('2002'), true);
    assert.equal(kit.consent.hasConsent('2001'), false);
  } finally {
    kit.close();
  }
});
