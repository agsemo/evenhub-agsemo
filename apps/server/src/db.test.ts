import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTestClock } from '../../../src/agsemo/core/clock.ts';
import { openDatabase, runMigrations, transaction } from './db.ts';
import type { Db } from './db.ts';

const clock = createTestClock();
const MIGRATION_FILES = readdirSync(new URL('./migrations/', import.meta.url))
  .filter((name) => name.endsWith('.sql'))
  .sort();
// The complete table set. A new table must be added here on purpose, together with its coverage by
// /forget and retention in tests/e2e/privacy-sweep.test.ts. The ten product tables come from the schema,
// pairing_failures backs the pairing brute-force limits, audio_buffers is the one-hour audio holding area
// (the server does not write to it today) and schema_migrations tracks applied files.
const TABLES = [
  'ai_turn_usage',
  'audio_buffers',
  'consents',
  'demo_write_global_usage',
  'demo_write_usage',
  'inbox_updates',
  'outbox_steps',
  'pairing_failures',
  'pairing_sessions',
  'principals',
  'proposals',
  'receipts',
  'schema_migrations',
  'sessions',
  'source_bindings',
  'work_items',
];

function tableNames(db: Db): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  return (rows as { name: string }[]).map((row) => row.name);
}

function values(db: Db): number[] {
  return (db.prepare('SELECT v FROM t ORDER BY id').all() as { v: number }[]).map((row) => row.v);
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'agsemo-db-'));
}

test('#8 AC4 migrations apply on an empty database file and are idempotent on restart', () => {
  const dir = tempDir();
  const path = join(dir, 'nested', 'agsemo.db');
  try {
    const first = openDatabase(path);
    const result = runMigrations(first, clock);
    assert.deepEqual(result.applied, MIGRATION_FILES);
    assert.equal(MIGRATION_FILES[0], '001_init.sql');
    const tables = tableNames(first);
    assert.deepEqual(tables, TABLES);
    assert.equal((first.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    assert.equal((first.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
    assert.deepEqual(runMigrations(first, clock).applied, []);
    first.close();

    const second = openDatabase(path);
    assert.deepEqual(runMigrations(second, clock).applied, []);
    assert.equal((second.prepare('SELECT count(*) AS n FROM schema_migrations').get() as { n: number }).n, MIGRATION_FILES.length);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrations run in lexical order, exactly once, each in its own transaction', () => {
  const dir = tempDir();
  const migrations = join(dir, 'm');
  mkdirSync(migrations);
  try {
    writeFileSync(join(migrations, '002_second.sql'), 'INSERT INTO t (v) VALUES (2);');
    writeFileSync(join(migrations, '001_first.sql'), 'CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER); INSERT INTO t (v) VALUES (1);');
    const db = openDatabase(':memory:');
    assert.deepEqual(runMigrations(db, clock, migrations).applied, ['001_first.sql', '002_second.sql']);
    assert.deepEqual(values(db), [1, 2]);

    writeFileSync(join(migrations, '003_broken.sql'), 'INSERT INTO t (v) VALUES (3); INSERT INTO missing (v) VALUES (4);');
    assert.throws(() => runMigrations(db, clock, migrations));
    assert.deepEqual(values(db), [1, 2], 'failed migration rolled back');
    rmSync(join(migrations, '003_broken.sql'));

    assert.deepEqual(runMigrations(db, clock, migrations).applied, []);
    writeFileSync(join(migrations, '001_first.sql'), 'CREATE TABLE t (id INTEGER PRIMARY KEY);');
    assert.throws(() => runMigrations(db, clock, migrations), /modified after it was applied/);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration file names must be NNN_name.sql', () => {
  const dir = tempDir();
  try {
    writeFileSync(join(dir, 'init.sql'), 'SELECT 1;');
    assert.throws(() => runMigrations(openDatabase(':memory:'), clock, dir), /001_name\.sql/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function migrated(): Db {
  const db = openDatabase(':memory:');
  runMigrations(db, clock);
  return db;
}

const NOW = '2026-11-25T10:00:00.000Z';

function seedOwner(db: Db): void {
  db.prepare('INSERT INTO principals (id, workspace_id, telegram_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
    'prn_1',
    'ws_1',
    '5000000000',
    NOW,
    NOW,
  );
  db.prepare(
    `INSERT INTO work_items (id, owner_id, workspace_id, source, source_external_id, author_id, chat_id, created_at, updated_at, expires_at)
     VALUES ('wi_1', 'prn_1', 'ws_1', 'telegram', 'c:1', '5000000000', '-1001234567890', ?, ?, ?)`,
  ).run(NOW, NOW, NOW);
  db.prepare(
    `INSERT INTO proposals (id, owner_id, workspace_id, work_item_id, revision, state, policy_version, canonical_hash, nonce, created_at, expires_at, updated_at)
     VALUES ('prop_1', 'prn_1', 'ws_1', 'wi_1', 1, 'AWAITING_CONFIRMATION', 'p', ?, 'n', ?, ?, ?)`,
  ).run('a'.repeat(64), NOW, NOW, NOW);
}

test('Telegram ids are stored as TEXT without 32-bit truncation and must be decimal', () => {
  const db = migrated();
  seedOwner(db);
  const row = db.prepare('SELECT telegram_user_id AS id, typeof(telegram_user_id) AS t FROM principals').get() as { id: string; t: string };
  assert.deepEqual({ ...row }, { id: '5000000000', t: 'text' });
  const insert = db.prepare('INSERT INTO consents (id, telegram_user_id, policy_version, granted_at) VALUES (?, ?, ?, ?)');
  insert.run('c1', '9007199254740993', 'v1', NOW);
  assert.throws(() => insert.run('c2', 'abc', 'v1', NOW));
  assert.throws(() => insert.run('c3', '', 'v1', NOW));
  assert.throws(() => insert.run('c4', '12;DROP', 'v1', NOW));
  db.close();
});

test('inbox_updates is unique on (bot_id, update_id)', () => {
  const db = migrated();
  const insert = db.prepare(
    "INSERT INTO inbox_updates (id, bot_id, update_id, update_type, received_at) VALUES (?, '123', ?, 'message', ?)",
  );
  insert.run('u1', '4000000001', NOW);
  assert.throws(() => insert.run('u2', '4000000001', NOW), /UNIQUE/);
  insert.run('u3', '4000000002', NOW);
  db.close();
});

test('outbox steps are unique per proposal and step, attempted at most once', () => {
  const db = migrated();
  seedOwner(db);
  const insert = db.prepare(
    `INSERT INTO outbox_steps (id, proposal_id, step_id, step_type, ordinal, created_at, updated_at)
     VALUES (?, 'prop_1', ?, ?, ?, ?, ?)`,
  );
  insert.run('o1', 's1', 'notion.create_task', 0, NOW, NOW);
  assert.throws(() => insert.run('o2', 's1', 'telegram.reply', 1, NOW, NOW), /UNIQUE/, 'same step id');
  assert.throws(() => insert.run('o3', 's2', 'notion.create_task', 1, NOW, NOW), /UNIQUE/, 'same capability twice');
  assert.throws(() => insert.run('o4', 's3', 'gmail.send', 1, NOW, NOW), /CHECK/, 'unknown capability');
  insert.run('o5', 's4', 'telegram.reply', 1, NOW, NOW);
  assert.throws(() => db.prepare("UPDATE outbox_steps SET attempt_count = 2 WHERE id = 'o1'").run(), /CHECK/);
  db.close();
});

test('proposal state and hash are constrained, receipts are unique per step', () => {
  const db = migrated();
  seedOwner(db);
  assert.throws(() => db.prepare("UPDATE proposals SET state = 'DONE' WHERE id = 'prop_1'").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE proposals SET canonical_hash = 'xyz' WHERE id = 'prop_1'").run(), /CHECK/);
  const receipt = db.prepare(
    "INSERT INTO receipts (id, proposal_id, step_id, step_type, status, created_at, expires_at) VALUES (?, 'prop_1', 's1', 'telegram.reply', ?, ?, ?)",
  );
  receipt.run('r1', 'SUCCEEDED', NOW, NOW);
  assert.throws(() => receipt.run('r2', 'FAILED', NOW, NOW), /UNIQUE/);
  assert.throws(() => db.prepare("UPDATE receipts SET status = 'PENDING' WHERE id = 'r1'").run(), /CHECK/);
  db.close();
});

test('deleting a principal cascades to every owned row', () => {
  const db = migrated();
  seedOwner(db);
  db.prepare("DELETE FROM principals WHERE id = 'prn_1'").run();
  for (const table of ['work_items', 'proposals']) {
    assert.equal((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n, 0, table);
  }
  db.close();
});

test('transaction rolls back on error and commits otherwise', () => {
  const db = migrated();
  assert.throws(() =>
    transaction(db, () => {
      db.prepare("INSERT INTO consents (id, telegram_user_id, policy_version, granted_at) VALUES ('c1', '1', 'v1', ?)").run(NOW);
      throw new Error('boom');
    }),
  );
  assert.equal((db.prepare('SELECT count(*) AS n FROM consents').get() as { n: number }).n, 0);
  transaction(db, () => {
    db.prepare("INSERT INTO consents (id, telegram_user_id, policy_version, granted_at) VALUES ('c1', '1', 'v1', ?)").run(NOW);
  });
  assert.equal((db.prepare('SELECT count(*) AS n FROM consents').get() as { n: number }).n, 1);
  db.close();
});

function consentCount(db: Db): number {
  return (db.prepare('SELECT count(*) AS n FROM consents').get() as { n: number }).n;
}

function addConsent(db: Db, id: string): void {
  db.prepare('INSERT INTO consents (id, telegram_user_id, policy_version, granted_at) VALUES (?, ?, ?, ?)').run(id, id.replace('c', '1'), 'v1', NOW);
}

test('transaction nests: services can call each other inside one transaction', () => {
  const db = migrated();
  const result = transaction(db, () => {
    addConsent(db, 'c1');
    return transaction(db, () => {
      addConsent(db, 'c2');
      return transaction(db, () => {
        addConsent(db, 'c3');
        return 'done';
      });
    });
  });
  assert.equal(result, 'done');
  assert.equal(consentCount(db), 3);
  assert.equal(db.isTransaction, false);
  db.close();
});

test('an inner failure that the caller handles undoes only the inner changes', () => {
  const db = migrated();
  transaction(db, () => {
    addConsent(db, 'c1');
    assert.throws(() =>
      transaction(db, () => {
        addConsent(db, 'c2');
        throw new Error('inner');
      }),
    /inner/);
    addConsent(db, 'c3');
  });
  const ids = (db.prepare('SELECT id FROM consents ORDER BY id').all() as { id: string }[]).map((row) => row.id);
  assert.deepEqual(ids, ['c1', 'c3']);
  db.close();
});

test('an error that escapes an inner transaction rolls back the whole outer one', () => {
  const db = migrated();
  assert.throws(() =>
    transaction(db, () => {
      addConsent(db, 'c1');
      transaction(db, () => {
        addConsent(db, 'c2');
        throw new Error('boom');
      });
    }),
  /boom/);
  assert.equal(consentCount(db), 0);
  assert.equal(db.isTransaction, false);
  // The database is usable again and a new outer transaction starts cleanly.
  transaction(db, () => addConsent(db, 'c4'));
  assert.equal(consentCount(db), 1);
  db.close();
});

test('chat and topic ids follow one convention in every table', () => {
  const db = migrated();
  seedOwner(db);
  const binding = db.prepare(
    "INSERT INTO source_bindings (id, principal_id, source, chat_id, thread_id, created_at) VALUES (?, 'prn_1', 'telegram', ?, ?, ?)",
  );
  binding.run('b_ok1', '-1001234567890', null, NOW);
  binding.run('b_ok2', '42', '77', NOW);
  for (const chat of ['1-2-3', '-', '--1', '-0', '0', '007', '', '5x', '-1-2']) {
    assert.throws(() => binding.run(`b_${chat}`, chat, null, NOW), /CHECK/, `chat ${chat}`);
  }
  for (const thread of ['', '0', '-5', '07', '1.5']) {
    assert.throws(() => binding.run(`b_t${thread}`, '-100', thread, NOW), /CHECK/, `thread ${thread}`);
  }

  const update = db.prepare(
    "INSERT INTO inbox_updates (id, bot_id, update_id, update_type, chat_id, thread_id, received_at) VALUES (?, '123', ?, 'message', ?, ?, ?)",
  );
  update.run('u1', '1', '-1001234567890', null, NOW);
  assert.throws(() => update.run('u2', '2', '1-2-3', null, NOW), /CHECK/);
  assert.throws(() => update.run('u3', '3', '-100', '', NOW), /CHECK/, 'empty string is not a topic id');

  assert.throws(
    () =>
      db
        .prepare(
          `INSERT INTO work_items (id, owner_id, workspace_id, source, source_external_id, author_id, chat_id, thread_id, created_at, updated_at, expires_at)
           VALUES ('wi_2', 'prn_1', 'ws_1', 'telegram', 'c:2', '5000000000', '-100', '', ?, ?, ?)`,
        )
        .run(NOW, NOW, NOW),
    /CHECK/,
  );
  db.close();
});

test('a binding for a chat can be replaced after it is revoked, and a live one stays unique', () => {
  const db = migrated();
  seedOwner(db);
  const binding = db.prepare(
    "INSERT INTO source_bindings (id, principal_id, source, chat_id, thread_id, created_at) VALUES (?, 'prn_1', 'telegram', ?, ?, ?)",
  );
  binding.run('b1', '-100', null, NOW);
  assert.throws(() => binding.run('b2', '-100', null, NOW), /UNIQUE/, 'no topic twice');
  binding.run('b3', '-100', '5', NOW);
  assert.throws(() => binding.run('b4', '-100', '5', NOW), /UNIQUE/, 'same topic twice');

  db.prepare("UPDATE source_bindings SET revoked_at = ? WHERE id = 'b1'").run(NOW);
  binding.run('b5', '-100', null, NOW);
  const live = db
    .prepare("SELECT id FROM source_bindings WHERE source = 'telegram' AND chat_id = ? AND thread_id IS ? AND revoked_at IS NULL")
    .get('-100', null) as { id: string };
  assert.equal(live.id, 'b5');
  db.close();
});

test('the database directory and file are private whatever the umask of the process', () => {
  const dir = tempDir();
  const path = join(dir, 'state', 'agsemo.db');
  const previous = process.umask(0o022);
  try {
    const db = openDatabase(path);
    runMigrations(db, clock);
    db.prepare("INSERT INTO consents (id, telegram_user_id, policy_version, granted_at) VALUES ('c', '1', 'v', 'now')").run();
    assert.equal(statSync(join(dir, 'state')).mode & 0o777, 0o700);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(`${path}-wal`).mode & 0o077, 0, 'the WAL file is not readable by others');
    // A committed write is synced on every commit, so a SENDING mark survives a power loss.
    assert.equal((db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous, 2);
    db.close();
  } finally {
    process.umask(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rollback after SQLite already ended the transaction keeps the original error', () => {
  const db = migrated();
  assert.throws(
    () =>
      transaction(db, () => {
        db.exec('ROLLBACK');
        throw new Error('root cause');
      }),
    /root cause/,
  );
  assert.throws(
    () =>
      transaction(db, () => {
        transaction(db, () => {
          db.exec('ROLLBACK');
          throw new Error('inner root cause');
        });
      }),
    /inner root cause/,
  );
  // The bookkeeping is intact: the next transaction works.
  assert.equal(transaction(db, () => 7), 7);
  db.close();
});
