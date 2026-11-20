import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../../../src/agsemo/core/ports.ts';

export type Db = DatabaseSync;

export const MIGRATIONS_DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

/**
 * Opens SQLite with WAL, foreign keys and a busy timeout. Use ':memory:' for throwaway databases.
 * The directory is created 0700 and the file 0600, whatever the umask of the process: the file holds
 * message text and token hashes.
 *
 * synchronous = FULL syncs the WAL on every commit. The outbox marks a step SENDING and commits before
 * the provider call, and that mark has to survive a power loss, or the step would be sent twice.
 *
 * Nothing else may write to the file while the server runs (see acquireInstanceLock): the driver is
 * synchronous, so a writer in another process stalls the whole event loop until the busy timeout.
 */
export function openDatabase(path: string): Db {
  if (path === ':memory:') return configure(new DatabaseSync(path));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const previousMask = process.umask(0o077);
  try {
    const db = configure(new DatabaseSync(path));
    chmodSync(path, 0o600);
    return db;
  } finally {
    process.umask(previousMask);
  }
}

function configure(db: Db): Db {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 1000');
  db.exec('PRAGMA synchronous = FULL');
  return db;
}

const MIGRATION_NAME = /^\d{3}_[a-z0-9_]+\.sql$/;

export interface MigrationResult {
  applied: string[];
}

/**
 * Applies every `*.sql` file in the directory in lexical order, each exactly once, each in its own
 * transaction. Applied names are tracked in `schema_migrations`, so running again is a no-op.
 */
export function runMigrations(db: Db, clock: Clock, dir: string = MIGRATIONS_DIR): MigrationResult {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT`);

  const files = readdirSync(dir).filter((name) => name.endsWith('.sql')).sort();
  for (const name of files) {
    if (!MIGRATION_NAME.test(name)) throw new Error(`migration file name must look like 001_name.sql: ${name}`);
  }

  const applied = new Map(
    (db.prepare('SELECT name, checksum FROM schema_migrations').all() as { name: string; checksum: string }[]).map(
      (row) => [row.name, row.checksum],
    ),
  );
  const record = db.prepare('INSERT INTO schema_migrations (name, checksum, applied_at) VALUES (?, ?, ?)');
  const result: MigrationResult = { applied: [] };

  for (const name of files) {
    const sql = readFileSync(`${dir}/${name}`, 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const previous = applied.get(name);
    if (previous !== undefined) {
      if (previous !== checksum) throw new Error(`migration ${name} was modified after it was applied`);
      continue;
    }
    transaction(db, () => {
      db.exec(sql);
      record.run(name, checksum, clock.now().toISOString());
    });
    result.applied.push(name);
  }
  return result;
}

const depths = new WeakMap<Db, number>();

/**
 * Runs fn atomically. The outermost call is BEGIN IMMEDIATE ... COMMIT. A call made while another is
 * open becomes a SAVEPOINT, so services can call each other inside one transaction: if the inner fn
 * throws only its own changes are undone, and the error still propagates to the caller.
 */
export function transaction<T>(db: Db, fn: () => T): T {
  const depth = depths.get(db) ?? 0;
  const savepoint = `agsemo_sp_${depth}`;
  db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
  depths.set(db, depth + 1);
  try {
    const result = fn();
    depths.set(db, depth);
    db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${savepoint}`);
    return result;
  } catch (error) {
    depths.set(db, depth);
    // SQLite rolls a transaction back by itself on some failures (disk full, I/O error). Rolling back
    // again would throw and hide the error that caused it, so only an open transaction is rolled back.
    if (db.isTransaction) {
      try {
        if (depth === 0) {
          db.exec('ROLLBACK');
        } else {
          db.exec(`ROLLBACK TO ${savepoint}`);
          db.exec(`RELEASE ${savepoint}`);
        }
      } catch {
        // The original error is the one worth reporting.
      }
    }
    throw error;
  }
}
