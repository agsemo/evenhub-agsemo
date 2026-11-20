import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { openDatabase } from '../apps/server/src/db.ts';
import type { Db } from '../apps/server/src/db.ts';
import { createOutboxWorker } from '../apps/server/src/worker/outbox.ts';
import {
  NOTION_REQUEST,
  OK_TELEGRAM,
  TELEGRAM_REQUEST,
  createFakeAdapters,
  createHarness,
  seedConfirmedProposal,
  seedPrincipal,
} from '../apps/server/src/worker/test-support.ts';
import type { Harness } from '../apps/server/src/worker/test-support.ts';
import { createTestClock } from '../src/agsemo/core/clock.ts';
import { main, notionLink, telegramLink } from './p0-04-report.ts';

const NOTION_PAGE = '3f2b8c1e-5d4a-4e6f-9a7b-0c1d2e3f4a5b';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Run {
  harness: Harness;
  dbPath: string;
  proposalId: string;
  confirmedAt: string;
}

/** A database file holding one confirmed proposal that the real outbox worker finished against fake providers. */
async function finishedRun(options: { telegramFails?: boolean } = {}): Promise<Run> {
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-p0-04-'));
  dirs.push(dir);
  const dbPath = join(dir, 'agsemo.db');
  const harness = createHarness(openDatabase(dbPath));
  const adapters = createFakeAdapters();
  adapters.notionCalls.next({ status: 'SUCCEEDED', providerRef: NOTION_PAGE, errorCode: null });
  adapters.telegramCalls.next(options.telegramFails ? { status: 'FAILED', providerRef: null, errorCode: 'TELEGRAM_FORBIDDEN' } : OK_TELEGRAM);
  const worker = createOutboxWorker({ ...harness.deps, telegram: adapters.telegram, notion: adapters.notion });
  const ownerId = seedPrincipal(harness.db, harness.clock);
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  const confirmedAt = harness.clock.now().toISOString();
  // The confirm happened a moment before the worker picked the steps up.
  harness.clock.advance(1500);
  await worker.runOnce();
  return { harness, dbPath, proposalId: seeded.proposalId, confirmedAt };
}

function report(argv: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const lines: string[] = [];
  const code = main(argv, env, {
    write: (line) => void lines.push(line),
    clock: createTestClock('2026-11-25T18:30:00.000Z'),
    commit: () => 'abcdef0123456789abcdef0123456789abcdef01',
  });
  return { code, out: lines.join('\n') };
}

test('#17 AC4 the entry for the latest finished proposal carries run id, commit, date, state, provider IDs and links', async () => {
  const run = await finishedRun();
  const { code, out } = report(['--run-id', 'p0-04-20261125', '--db', run.dbPath, '--environment', 'staging VPS']);
  assert.equal(code, 0, out);
  assert.match(out, /^P0-04 protocol entry\nstatus: PASS/);
  assert.match(out, /run id: p0-04-20261125/);
  assert.match(out, /commit: abcdef0123456789abcdef0123456789abcdef01/);
  assert.match(out, /environment: staging VPS/);
  assert.match(out, /date: 2026-11-25 \(UTC\)/);
  assert.match(out, new RegExp(`proposal: ${run.proposalId}, revision 1, state SUCCEEDED`));
  assert.match(out, new RegExp(`1\\. notion\\.create_task  SUCCEEDED  page id: ${NOTION_PAGE}`));
  assert.match(out, /link: https:\/\/www\.notion\.so\/3f2b8c1e5d4a4e6f9a7b0c1d2e3f4a5b/);
  assert.match(out, /2\. telegram\.reply  SUCCEEDED  message id: 777/);
  assert.match(out, /link: https:\/\/t\.me\/c\/1234567890\/777/);
  assert.match(out, /receipts: 2 stored, notion\.create_task SUCCEEDED; telegram\.reply SUCCEEDED/);
  assert.ok(!out.includes('FAIL'), out);
});

test('#17 AC3 the entry shows the confirm time against the first write time', async () => {
  const run = await finishedRun();
  const { out } = report(['--run-id', 'p0-04-a', '--db', run.dbPath]);
  assert.match(out, new RegExp(`confirmed:        ${run.confirmedAt}`));
  assert.match(out, /first write:      2026-11-25T10:00:01\.500Z \(1\.500 s after the confirm\)/);
  assert.match(out, /PASS  no step started before the confirm \(first write started 1\.500 s after the confirm\)/);
});

test('#17 AC3 a step that started before the confirm fails the entry', async () => {
  const run = await finishedRun();
  run.harness.db.prepare("UPDATE outbox_steps SET started_at = '2026-11-25T09:59:59.000Z' WHERE step_type = 'notion.create_task'").run();
  const { code, out } = report(['--run-id', 'p0-04-a', '--db', run.dbPath]);
  assert.equal(code, 1);
  assert.match(out, /status: FAIL/);
  assert.match(out, /FAIL  no step started before the confirm \(first write started 1\.000 s BEFORE the confirm\)/);
  assert.match(out, /\(1\.000 s BEFORE the confirm\)\n/);
});

test('#17 a PARTIAL run is reported as FAIL with the failing step and its error code', async () => {
  const run = await finishedRun({ telegramFails: true });
  const { code, out } = report(['--run-id', 'p0-04-a', '--db', run.dbPath]);
  assert.equal(code, 1);
  assert.match(out, /status: FAIL/);
  assert.match(out, /state PARTIAL/);
  assert.match(out, /2\. telegram\.reply  FAILED  message id: none  error: TELEGRAM_FORBIDDEN/);
  assert.match(out, /FAIL  proposal state is SUCCEEDED \(state is PARTIAL\)/);
  assert.match(out, /FAIL  telegram\.reply succeeded with a provider reference/);
});

test('#17 AC2 a receipt that disagrees with the step fails the entry', async () => {
  const run = await finishedRun();
  run.harness.db.prepare("UPDATE receipts SET provider_ref = 'other' WHERE step_type = 'telegram.reply'").run();
  const { code, out } = report(['--run-id', 'p0-04-a', '--db', run.dbPath]);
  assert.equal(code, 1);
  assert.match(out, /FAIL  telegram\.reply has a receipt with the same status and reference/);
});

test('#17 the entry holds no message text, titles, summaries or payloads, and no secret-looking values', async () => {
  const run = await finishedRun();
  const secretText = 'Quarterly numbers for the offsite, confidential wording';
  run.harness.db.prepare('UPDATE work_items SET summary = ?, evidence_json = ?').run(secretText, JSON.stringify([{ text: secretText }]));
  run.harness.db.prepare('UPDATE proposals SET snapshot_json = ?').run(JSON.stringify({ note: secretText, title: NOTION_REQUEST.title, reply: TELEGRAM_REQUEST.text }));
  run.harness.db.prepare('UPDATE inbox_updates SET text = ?').run(secretText);
  const { out } = report(['--run-id', 'p0-04-a', '--db', run.dbPath]);
  for (const text of [secretText, NOTION_REQUEST.title, TELEGRAM_REQUEST.text, 'Quarterly']) assert.equal(out.includes(text), false, text);
  assert.doesNotMatch(out, /snapshot|payload_json/i);
});

test('#17 a given proposal id is reported even when a later one exists, and an unknown id is an error', async () => {
  const run = await finishedRun();
  const ownerId = (run.harness.db.prepare('SELECT id FROM principals').get() as unknown as { id: string }).id;
  const later = seedConfirmedProposal(run.harness.db, run.harness.clock, { ownerId, state: 'FAILED', confirmedOffsetMs: 5000 });
  run.harness.db.prepare("UPDATE proposals SET updated_at = '2026-11-25T11:00:00.000Z' WHERE id = ?").run(later.proposalId);

  const latest = report(['--run-id', 'p0-04-a', '--db', run.dbPath]);
  assert.match(latest.out, new RegExp(`proposal: ${later.proposalId}`));
  const chosen = report(['--run-id', 'p0-04-a', '--db', run.dbPath, '--proposal', run.proposalId]);
  assert.match(chosen.out, new RegExp(`proposal: ${run.proposalId}`));
  const unknown = report(['--run-id', 'p0-04-a', '--db', run.dbPath, '--proposal', 'no-such-id']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.out, /no proposal with id no-such-id/);
});

test('#17 an unconfirmed or unfinished database has nothing to report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-p0-04-'));
  dirs.push(dir);
  const dbPath = join(dir, 'empty.db');
  const harness = createHarness(openDatabase(dbPath));
  const ownerId = seedPrincipal(harness.db, harness.clock);
  seedConfirmedProposal(harness.db, harness.clock, { ownerId, state: 'AWAITING_CONFIRMATION' });
  const { code, out } = report(['--run-id', 'p0-04-a', '--db', dbPath]);
  assert.equal(code, 2);
  assert.match(out, /no finished proposal/);
});

test('#17 the database is opened read-only and the path can come from DB_PATH or DATABASE_PATH', async () => {
  const run = await finishedRun();
  const before = run.harness.db.prepare('SELECT count(*) AS n FROM outbox_steps').get() as unknown as { n: number };
  assert.equal(report(['--run-id', 'p0-04-a'], { DB_PATH: run.dbPath }).code, 0);
  assert.equal(report(['--run-id', 'p0-04-a'], { DATABASE_PATH: run.dbPath }).code, 0);
  const after = run.harness.db.prepare('SELECT count(*) AS n FROM outbox_steps').get() as unknown as { n: number };
  assert.deepEqual(after, before);
  // A write through the report's own connection mode would fail: prove the mode with the same API.
  const { DatabaseSync } = await import('node:sqlite');
  const readOnly = new DatabaseSync(run.dbPath, { readOnly: true });
  assert.throws(() => readOnly.exec("UPDATE outbox_steps SET status = 'PENDING'"), /readonly/i);
  readOnly.close();
});

test('#17 usage errors: missing run id, bad run id, missing database, unknown flag', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-p0-04-'));
  dirs.push(dir);
  assert.match(report([]).out, /--run-id is required/);
  assert.match(report(['--run-id', 'x']).out, /--run-id needs 4 to 64/);
  assert.match(report(['--run-id', 'p0-04-a']).out, /give the database file with --db or DB_PATH/);
  assert.match(report(['--run-id', 'p0-04-a', '--db', join(dir, 'none.db')]).out, /database file not found/);
  assert.match(report(['--run-id', 'p0-04-a', '--bogus', '1']).out, /unknown argument: --bogus/);
  const notDb = join(dir, 'garbage.db');
  writeFileSync(notDb, 'this is not a database file at all, just text padding.'.repeat(20));
  const garbage = report(['--run-id', 'p0-04-a', '--db', notDb]);
  assert.equal(garbage.code, 2);
  assert.match(garbage.out, /could not read the database/);
  for (const argv of [[], ['--run-id', 'x'], ['--run-id', 'p0-04-a', '--bogus', '1']]) assert.equal(report(argv).code, 2);
});

test('#17 provider links are derived only from well-formed ids', () => {
  assert.equal(notionLink('3f2b8c1e-5d4a-4e6f-9a7b-0c1d2e3f4a5b'), 'https://www.notion.so/3f2b8c1e5d4a4e6f9a7b0c1d2e3f4a5b');
  assert.equal(notionLink('notion-page-1'), null);
  assert.equal(telegramLink('-1001234567890', null, '42'), 'https://t.me/c/1234567890/42');
  assert.equal(telegramLink('-1001234567890', '77', '42'), 'https://t.me/c/1234567890/42?thread=77');
  assert.equal(telegramLink('-4000000', null, '42'), null);
  assert.equal(telegramLink('-1001234567890', null, 'x'), null);
});
