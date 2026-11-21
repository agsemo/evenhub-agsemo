import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { openDatabase, runMigrations, transaction } from '../db.ts';
import { reserveDemoWrites, pruneDemoWrites } from './write-quota.ts';

function fixture() {
  const db = openDatabase(':memory:');
  runMigrations(db, { now: () => new Date('2026-11-21T00:00:00Z'), nowMs: () => Date.parse('2026-11-21T00:00:00Z') });
  db.prepare("INSERT INTO principals (id, workspace_id, telegram_user_id, timezone, created_at, updated_at) VALUES ('p1','w1','123','UTC','x','x')").run();
  return db;
}

test('step quotas atomically enforce per-principal and global caps; failed reservation rolls back both', () => {
  const db = fixture();
  const input = { ownerId: 'p1', count: 2, day: '2026-11-21', now: '2026-11-21T00:00:00.000Z', limits: { dailyLimit: 3, principalDailyLimit: 10 } };
  reserveDemoWrites(db, input);
  assert.throws(() => transaction(db, () => {
    reserveDemoWrites(db, { ...input, count: 1 });
    throw new Error('force rollback');
  }), /force rollback/);
  assert.equal((db.prepare("SELECT writes FROM demo_write_usage WHERE owner_id='p1'").get() as { writes: number }).writes, 2);
  assert.equal((db.prepare("SELECT writes FROM demo_write_global_usage").get() as { writes: number }).writes, 2);
  assert.throws(() => reserveDemoWrites(db, { ...input, count: 2 }), (e: unknown) => e instanceof ApiError && e.code === 'RATE_LIMITED');
  assert.equal((db.prepare("SELECT writes FROM demo_write_usage WHERE owner_id='p1'").get() as { writes: number }).writes, 2);
  assert.equal((db.prepare("SELECT writes FROM demo_write_global_usage").get() as { writes: number }).writes, 2);
  db.close();
});

test('an empty day cannot reserve more steps than either enabled cap', () => {
  const db = fixture();
  assert.throws(() => reserveDemoWrites(db, {
    ownerId: 'p1', count: 2, day: '2026-11-21', now: 'x', limits: { dailyLimit: 10, principalDailyLimit: 1 },
  }), (e: unknown) => e instanceof ApiError && e.code === 'RATE_LIMITED');
  assert.throws(() => reserveDemoWrites(db, {
    ownerId: 'p1', count: 2, day: '2026-11-21', now: 'x', limits: { dailyLimit: 1, principalDailyLimit: 10 },
  }), (e: unknown) => e instanceof ApiError && e.code === 'RATE_LIMITED');
  assert.equal((db.prepare('SELECT count(*) AS n FROM demo_write_usage').get() as { n: number }).n, 0);
  assert.equal((db.prepare('SELECT count(*) AS n FROM demo_write_global_usage').get() as { n: number }).n, 0);
  db.close();
});

test('usage rolls over by injected UTC day and seven-day pruning removes only old rows', () => {
  const db = fixture();
  const base = { ownerId: 'p1', count: 1, now: 'x', limits: { dailyLimit: 2, principalDailyLimit: 1 } };
  reserveDemoWrites(db, { ...base, day: '2026-11-21' });
  reserveDemoWrites(db, { ...base, day: '2026-11-22' });
  assert.equal((db.prepare('SELECT SUM(writes) AS n FROM demo_write_usage').get() as { n: number }).n, 2);
  pruneDemoWrites(db, '2026-11-22');
  assert.equal((db.prepare('SELECT day FROM demo_write_global_usage').get() as { day: string }).day, '2026-11-22');
  db.close();
});
