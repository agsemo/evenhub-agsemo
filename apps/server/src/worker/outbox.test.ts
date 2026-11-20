import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openDatabase } from '../db.ts';
import { createReceiptService } from '../services/receipts.ts';
import type { AuthContext } from '../services/index.ts';
import { DEFAULT_STEP_TIMEOUT_MS, createOutboxWorker } from './outbox.ts';
import {
  NOTION_REQUEST,
  OK_NOTION,
  REJECTED,
  TELEGRAM_REQUEST,
  TIMED_OUT,
  createFakeAdapters,
  createHarness,
  proposalState,
  seedConfirmedProposal,
  seedPrincipal,
  stepStatus,
} from './test-support.ts';
import type { Harness } from './test-support.ts';

function setup(options: { stepTimeoutMs?: number; db?: ReturnType<typeof openDatabase> } = {}) {
  const harness = createHarness(options.db);
  const adapters = createFakeAdapters();
  const worker = createOutboxWorker(
    { ...harness.deps, telegram: adapters.telegram, notion: adapters.notion },
    options.stepTimeoutMs === undefined ? {} : { stepTimeoutMs: options.stepTimeoutMs },
  );
  const ownerId = seedPrincipal(harness.db, harness.clock);
  return { harness, adapters, worker, ownerId };
}

function receiptRows(h: Harness, proposalId: string) {
  const rows = h.db
    .prepare('SELECT step_type, status, provider_ref, error_code FROM receipts WHERE proposal_id = ? ORDER BY step_type')
    .all(proposalId) as unknown as { step_type: string; status: string; provider_ref: string | null; error_code: string | null }[];
  return rows.map((row) => ({ ...row }));
}

function authFor(principalId: string, scopes: AuthContext['principal']['scopes'] = ['receipt:read']): AuthContext {
  return {
    principal: { id: principalId, workspaceId: 'ws-1', scopes },
    sessionId: 'session-new',
    expiresAt: '2026-12-01T00:00:00.000Z',
  };
}

test('both steps succeed in fixed order, Notion first, with the stored requests and provider refs', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  const tick = await worker.runOnce();
  assert.equal(tick.stepsFinished, 2);
  assert.deepEqual(adapters.order, ['notion', 'telegram']);
  assert.deepEqual(adapters.notionCalls.calls, [NOTION_REQUEST]);
  assert.deepEqual(adapters.telegramCalls.calls, [TELEGRAM_REQUEST]);
  assert.equal(proposalState(harness.db, seeded.proposalId), 'SUCCEEDED');
  assert.deepEqual(receiptRows(harness, seeded.proposalId), [
    { step_type: 'notion.create_task', status: 'SUCCEEDED', provider_ref: 'notion-page-1', error_code: null },
    { step_type: 'telegram.reply', status: 'SUCCEEDED', provider_ref: '777', error_code: null },
  ]);
  const row = harness.db.prepare('SELECT attempt_count, started_at, finished_at FROM outbox_steps WHERE id = ?').get(seeded.notionRowId) as unknown as {
    attempt_count: number;
    started_at: string;
    finished_at: string;
  };
  assert.equal(row.attempt_count, 1);
  assert.ok(row.started_at && row.finished_at);
});

test('P0-09 Notion success then Telegram rejection is PARTIAL and Notion is never created again', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  adapters.telegramCalls.next(REJECTED);
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  await worker.runOnce();
  assert.equal(proposalState(harness.db, seeded.proposalId), 'PARTIAL');
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'SUCCEEDED');
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'FAILED');
  for (let i = 0; i < 3; i += 1) await worker.runOnce();
  assert.equal(adapters.notionCalls.calls.length, 1);
  assert.equal(adapters.telegramCalls.calls.length, 1);
  assert.deepEqual(receiptRows(harness, seeded.proposalId), [
    { step_type: 'notion.create_task', status: 'SUCCEEDED', provider_ref: 'notion-page-1', error_code: null },
    { step_type: 'telegram.reply', status: 'FAILED', provider_ref: null, error_code: 'TELEGRAM_FORBIDDEN' },
  ]);
});

test('P0-10 a Notion timeout after a possible send is UNKNOWN, Telegram never starts, nothing is retried', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  adapters.notionCalls.next(TIMED_OUT);
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  await worker.runOnce();
  for (let i = 0; i < 3; i += 1) await worker.runOnce();
  assert.equal(proposalState(harness.db, seeded.proposalId), 'UNKNOWN');
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'UNKNOWN');
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'SKIPPED');
  assert.equal(adapters.notionCalls.calls.length, 1);
  assert.equal(adapters.telegramCalls.calls.length, 0);
  assert.deepEqual(receiptRows(harness, seeded.proposalId), [
    { step_type: 'notion.create_task', status: 'UNKNOWN', provider_ref: null, error_code: 'TIMEOUT' },
  ]);
});

test('P0-10 a Telegram timeout after Notion success is UNKNOWN and Telegram is not retried', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  adapters.telegramCalls.next(TIMED_OUT);
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  await worker.runOnce();
  await worker.runOnce();
  assert.equal(proposalState(harness.db, seeded.proposalId), 'UNKNOWN');
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'SUCCEEDED');
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'UNKNOWN');
  assert.equal(adapters.notionCalls.calls.length, 1);
  assert.equal(adapters.telegramCalls.calls.length, 1);
});

test('P0-10 a thrown adapter error and a hung adapter both end as UNKNOWN', async () => {
  const thrown = setup();
  thrown.adapters.notionCalls.next('THROW');
  const a = seedConfirmedProposal(thrown.harness.db, thrown.harness.clock, { ownerId: thrown.ownerId });
  await thrown.worker.runOnce();
  assert.equal(stepStatus(thrown.harness.db, a.notionRowId), 'UNKNOWN');
  assert.equal(proposalState(thrown.harness.db, a.proposalId), 'UNKNOWN');
  assert.equal(thrown.adapters.telegramCalls.calls.length, 0);

  const hung = setup({ stepTimeoutMs: 20 });
  hung.adapters.notionCalls.next(OK_NOTION);
  hung.adapters.telegramCalls.next('HANG');
  const b = seedConfirmedProposal(hung.harness.db, hung.harness.clock, { ownerId: hung.ownerId });
  await hung.worker.runOnce();
  assert.equal(stepStatus(hung.harness.db, b.telegramRowId), 'UNKNOWN');
  assert.equal(proposalState(hung.harness.db, b.proposalId), 'UNKNOWN');
  assert.deepEqual(receiptRows(hung.harness, b.proposalId).map((r) => [r.step_type, r.status, r.error_code]), [
    ['notion.create_task', 'SUCCEEDED', null],
    ['telegram.reply', 'UNKNOWN', 'STEP_TIMEOUT'],
  ]);
});

test('a malformed adapter result is UNKNOWN, not a success', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  adapters.notionCalls.next(() => ({ status: 'SUCCEEDED', providerRef: '', errorCode: null }));
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  await worker.runOnce();
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'UNKNOWN');
  assert.equal(adapters.telegramCalls.calls.length, 0);
});

test('a definite Notion failure skips Telegram and the proposal is FAILED', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  adapters.notionCalls.next({ status: 'FAILED', providerRef: null, errorCode: 'NOTION_VALIDATION' });
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  const tick = await worker.runOnce();
  assert.equal(tick.stepsFinished, 2);
  assert.equal(proposalState(harness.db, seeded.proposalId), 'FAILED');
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'SKIPPED');
  assert.equal(adapters.telegramCalls.calls.length, 0);
});

test('a step whose payload cannot be read fails without any network call', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId, notionPayload: null });
  await worker.runOnce();
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'FAILED');
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'SKIPPED');
  assert.equal(proposalState(harness.db, seeded.proposalId), 'FAILED');
  assert.equal(adapters.order.length, 0);
  const row = harness.db.prepare('SELECT attempt_count FROM outbox_steps WHERE id = ?').get(seeded.notionRowId) as unknown as { attempt_count: number };
  assert.equal(row.attempt_count, 0);
});

test('the step is SENDING with attempt 1 and committed before the adapter call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-outbox-'));
  const path = join(dir, 'outbox.db');
  const db = openDatabase(path);
  const observer = new DatabaseSync(path);
  try {
    const { harness, adapters, worker, ownerId } = setup({ db });
    const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
    let seen: { status: string; attempt_count: number } | undefined;
    let proposalSeen: string | undefined;
    adapters.notionCalls.next(() => {
      seen = observer.prepare('SELECT status, attempt_count FROM outbox_steps WHERE id = ?').get(seeded.notionRowId) as unknown as {
        status: string;
        attempt_count: number;
      };
      proposalSeen = (observer.prepare('SELECT state FROM proposals WHERE id = ?').get(seeded.proposalId) as unknown as { state: string }).state;
      return OK_NOTION;
    });
    await worker.runOnce();
    assert.deepEqual({ ...seen }, { status: 'SENDING', attempt_count: 1 });
    assert.equal(proposalSeen, 'EXECUTING');
    assert.equal(proposalState(db, seeded.proposalId), 'SUCCEEDED');
  } finally {
    observer.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('crash recovery: a step left in SENDING becomes UNKNOWN, is never re-sent, and the next step is blocked', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  harness.db.prepare(`UPDATE outbox_steps SET status = 'SENDING', attempt_count = 1, started_at = ? WHERE id = ?`).run(
    harness.clock.now().toISOString(),
    seeded.notionRowId,
  );
  harness.db.prepare(`UPDATE proposals SET state = 'EXECUTING' WHERE id = ?`).run(seeded.proposalId);

  // Before recovery nothing may be treated as unsent: the SENDING step blocks its proposal.
  await worker.runOnce();
  assert.equal(adapters.order.length, 0);

  assert.equal(worker.recoverAfterRestart(), 1);
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'UNKNOWN');
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'SKIPPED');
  assert.equal(proposalState(harness.db, seeded.proposalId), 'UNKNOWN');
  assert.deepEqual(receiptRows(harness, seeded.proposalId), [
    { step_type: 'notion.create_task', status: 'UNKNOWN', provider_ref: null, error_code: 'INTERRUPTED_DURING_SEND' },
  ]);
  assert.equal(worker.recoverAfterRestart(), 0);
  for (let i = 0; i < 3; i += 1) await worker.runOnce();
  assert.equal(adapters.order.length, 0);
});

test('crash recovery: a Telegram step left in SENDING after Notion success ends UNKNOWN and is not re-sent', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  const at = harness.clock.now().toISOString();
  harness.db.prepare(`UPDATE outbox_steps SET status = 'SUCCEEDED', attempt_count = 1, provider_ref = 'page-9', finished_at = ? WHERE id = ?`).run(at, seeded.notionRowId);
  harness.db.prepare(`UPDATE outbox_steps SET status = 'SENDING', attempt_count = 1, started_at = ? WHERE id = ?`).run(at, seeded.telegramRowId);
  harness.db.prepare(`UPDATE proposals SET state = 'EXECUTING' WHERE id = ?`).run(seeded.proposalId);
  assert.equal(worker.recoverAfterRestart(), 1);
  await worker.runOnce();
  assert.equal(proposalState(harness.db, seeded.proposalId), 'UNKNOWN');
  assert.equal(adapters.order.length, 0);
});

test('a PENDING step of a half-run proposal resumes after a restart without repeating the finished step', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  const at = harness.clock.now().toISOString();
  harness.db.prepare(`UPDATE outbox_steps SET status = 'SUCCEEDED', attempt_count = 1, provider_ref = 'page-9', finished_at = ? WHERE id = ?`).run(at, seeded.notionRowId);
  harness.db.prepare(`UPDATE proposals SET state = 'EXECUTING' WHERE id = ?`).run(seeded.proposalId);
  worker.recoverAfterRestart();
  await worker.runOnce();
  assert.deepEqual(adapters.order, ['telegram']);
  assert.equal(proposalState(harness.db, seeded.proposalId), 'SUCCEEDED');
});

test('steps stopped by /forget are skipped and never executed', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const skippedSteps = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  harness.db.prepare(`UPDATE outbox_steps SET status = 'SKIPPED', error_code = 'FORGOTTEN' WHERE proposal_id = ?`).run(skippedSteps.proposalId);
  const cancelled = seedConfirmedProposal(harness.db, harness.clock, { ownerId, state: 'CANCELLED' });
  const awaiting = seedConfirmedProposal(harness.db, harness.clock, { ownerId, state: 'AWAITING_CONFIRMATION' });
  await worker.runOnce();
  await worker.runOnce();
  assert.equal(adapters.order.length, 0);
  assert.equal(stepStatus(harness.db, cancelled.notionRowId), 'PENDING');
  assert.equal(stepStatus(harness.db, awaiting.notionRowId), 'PENDING');
});

test('a step cancelled while an earlier step is in flight is skipped, and Telegram does not follow', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  adapters.notionCalls.next(() => {
    harness.db.prepare(`UPDATE outbox_steps SET status = 'SKIPPED', error_code = 'FORGOTTEN' WHERE id = ?`).run(seeded.telegramRowId);
    return OK_NOTION;
  });
  await worker.runOnce();
  assert.deepEqual(adapters.order, ['notion']);
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'SKIPPED');
  assert.equal(proposalState(harness.db, seeded.proposalId), 'PARTIAL');
});

test('a profile deleted while a step is in flight does not crash the worker', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  adapters.notionCalls.next(() => {
    harness.db.prepare('DELETE FROM principals WHERE id = ?').run(ownerId);
    return OK_NOTION;
  });
  const tick = await worker.runOnce();
  assert.equal(tick.stepsFinished, 0);
  assert.equal(adapters.telegramCalls.calls.length, 0);
  assert.equal(harness.db.prepare('SELECT count(*) AS n FROM outbox_steps WHERE proposal_id = ?').get(seeded.proposalId)?.n, 0);
});

test('single dispatcher: two concurrent ticks never execute a step twice', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  adapters.notionCalls.next(async () => {
    await gate;
    return OK_NOTION;
  });
  const first = worker.runOnce();
  const second = worker.runOnce();
  const third = worker.runOnce();
  release();
  const results = await Promise.all([first, second, third]);
  assert.equal(adapters.notionCalls.calls.length, 1);
  assert.equal(adapters.telegramCalls.calls.length, 1);
  assert.equal(results.reduce((sum, tick) => sum + tick.stepsFinished, 0), 2);
  assert.equal(proposalState(harness.db, seeded.proposalId), 'SUCCEEDED');
});

test('single dispatcher: two worker instances on one database claim a step only once', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const other = createOutboxWorker({ ...harness.deps, telegram: adapters.telegram, notion: adapters.notion });
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  adapters.notionCalls.next(async () => {
    await gate;
    return OK_NOTION;
  });
  const a = worker.runOnce();
  const b = other.runOnce();
  release();
  await Promise.all([a, b]);
  await Promise.all([worker.runOnce(), other.runOnce()]);
  assert.equal(adapters.notionCalls.calls.length, 1);
  assert.equal(adapters.telegramCalls.calls.length, 1);
  assert.equal(proposalState(harness.db, seeded.proposalId), 'SUCCEEDED');
});

test('proposals run in confirmation order and each keeps Notion before Telegram', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const late = seedConfirmedProposal(harness.db, harness.clock, { ownerId, confirmedOffsetMs: 2000 });
  const early = seedConfirmedProposal(harness.db, harness.clock, { ownerId, confirmedOffsetMs: 1000 });
  const titles: string[] = [];
  adapters.notionCalls.next(
    () => {
      titles.push('early');
      return OK_NOTION;
    },
    () => {
      titles.push('late');
      return OK_NOTION;
    },
  );
  await worker.runOnce();
  assert.deepEqual(titles, ['early', 'late']);
  assert.deepEqual(adapters.order, ['notion', 'telegram', 'notion', 'telegram']);
  assert.equal(proposalState(harness.db, early.proposalId), 'SUCCEEDED');
  assert.equal(proposalState(harness.db, late.proposalId), 'SUCCEEDED');
});

test('receipt is readable later by the owner without any client, and foreign ids look unknown', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const receipts = createReceiptService(harness.deps);
  adapters.telegramCalls.next(REJECTED);
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });

  const before = receipts.get(authFor(ownerId), seeded.proposalId);
  assert.equal(before.outcome, 'PENDING');
  assert.deepEqual(before.steps.map((s) => s.status), ['PENDING', 'PENDING']);

  // No HTTP request, no WebView: the worker alone finishes the execution.
  await worker.runOnce();
  harness.clock.advance(60 * 60 * 1000);

  const later = receipts.get(authFor(ownerId), seeded.proposalId);
  assert.equal(later.id, seeded.proposalId);
  assert.equal(later.proposalId, seeded.proposalId);
  assert.equal(later.outcome, 'PARTIAL');
  assert.deepEqual(
    later.steps.map((s) => [s.type, s.status, s.providerRef, s.errorCode]),
    [
      ['notion.create_task', 'SUCCEEDED', 'notion-page-1', null],
      ['telegram.reply', 'FAILED', null, 'TELEGRAM_FORBIDDEN'],
    ],
  );
  assert.ok(later.steps.every((s) => s.finishedAt !== null));
  assert.notEqual(later.version, before.version);
  assert.equal(receipts.get(authFor(ownerId), seeded.proposalId).version, later.version);

  const stranger = seedPrincipal(harness.db, harness.clock, '1002');
  assert.throws(() => receipts.get(authFor(stranger), seeded.proposalId), { code: 'NOT_FOUND' });
  assert.throws(() => receipts.get(authFor(ownerId), 'no-such-id'), { code: 'NOT_FOUND' });
  assert.throws(() => receipts.get(authFor(ownerId, []), seeded.proposalId), { code: 'FORBIDDEN' });
});

test('a proposal that never reached confirmation has no receipt', async () => {
  const { harness, ownerId } = setup();
  const receipts = createReceiptService(harness.deps);
  const awaiting = seedConfirmedProposal(harness.db, harness.clock, { ownerId, state: 'AWAITING_CONFIRMATION' });
  assert.throws(() => receipts.get(authFor(ownerId), awaiting.proposalId), { code: 'NOT_FOUND' });
});

test('receipt TTL follows the configured retention', async () => {
  const { harness, worker, ownerId } = setup();
  seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  await worker.runOnce();
  const row = harness.db.prepare('SELECT created_at, expires_at FROM receipts LIMIT 1').get() as unknown as { created_at: string; expires_at: string };
  assert.equal(Date.parse(row.expires_at) - Date.parse(row.created_at), harness.deps.config.retention.receiptDays * 86_400_000);
});

const BLOCK_SUCCEEDED = `CREATE TRIGGER block_succeeded BEFORE UPDATE ON outbox_steps WHEN NEW.status = 'SUCCEEDED'
  BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`;

test('a result that cannot be written is kept and recorded on the next tick, without calling the adapter again', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  harness.db.exec(BLOCK_SUCCEEDED);

  const first = await worker.runOnce();
  assert.equal(first.stepsFinished, 0);
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'SENDING');
  assert.equal(adapters.notionCalls.calls.length, 1);

  harness.db.exec('DROP TRIGGER block_succeeded');
  await worker.runOnce();
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'SUCCEEDED');
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'SUCCEEDED');
  assert.equal(proposalState(harness.db, seeded.proposalId), 'SUCCEEDED');
  assert.equal(adapters.notionCalls.calls.length, 1);
  assert.equal(adapters.telegramCalls.calls.length, 1);
  assert.deepEqual(receiptRows(harness, seeded.proposalId).map((r) => [r.step_type, r.status, r.provider_ref]), [
    ['notion.create_task', 'SUCCEEDED', 'notion-page-1'],
    ['telegram.reply', 'SUCCEEDED', '777'],
  ]);
});

test('a result that keeps failing to be written ends the step as UNKNOWN in the running process, with no retry', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const receipts = createReceiptService(harness.deps);
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  harness.db.exec(BLOCK_SUCCEEDED);

  for (let i = 0; i < 3; i += 1) {
    await worker.runOnce();
    assert.equal(stepStatus(harness.db, seeded.notionRowId), 'SENDING');
    assert.equal(receipts.get(authFor(ownerId), seeded.proposalId).outcome, 'PENDING');
  }
  await worker.runOnce();
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'UNKNOWN');
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'SKIPPED');
  assert.equal(proposalState(harness.db, seeded.proposalId), 'UNKNOWN');
  assert.equal(receipts.get(authFor(ownerId), seeded.proposalId).outcome, 'UNKNOWN');
  assert.deepEqual(receiptRows(harness, seeded.proposalId), [
    { step_type: 'notion.create_task', status: 'UNKNOWN', provider_ref: null, error_code: 'RESULT_NOT_RECORDED' },
  ]);
  for (let i = 0; i < 3; i += 1) await worker.runOnce();
  assert.equal(adapters.notionCalls.calls.length, 1);
  assert.equal(adapters.telegramCalls.calls.length, 0);
});

test('while a result waits to be written, other proposals still run', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const stuck = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  harness.db.exec(BLOCK_SUCCEEDED);
  await worker.runOnce();
  harness.db.exec('DROP TRIGGER block_succeeded');
  const later = seedConfirmedProposal(harness.db, harness.clock, { ownerId, confirmedOffsetMs: 1000 });
  await worker.runOnce();
  assert.equal(proposalState(harness.db, stuck.proposalId), 'SUCCEEDED');
  assert.equal(proposalState(harness.db, later.proposalId), 'SUCCEEDED');
  assert.equal(adapters.notionCalls.calls.length, 2);
});

test('adapter codes and refs that could carry content are not stored or logged', async () => {
  const logged: string[] = [];
  const harness = createHarness();
  const adapters = createFakeAdapters();
  const capture = { ...harness.deps.logger };
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    capture[level] = (message: string, fields?: Record<string, unknown>) => {
      logged.push(JSON.stringify({ message, fields }));
    };
  }
  const worker = createOutboxWorker({ ...harness.deps, logger: capture, telegram: adapters.telegram, notion: adapters.notion });
  const ownerId = seedPrincipal(harness.db, harness.clock);
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  adapters.notionCalls.next({
    status: 'FAILED',
    providerRef: 'Send the revised budget',
    errorCode: `validation_error: title "Send the revised budget" ${'x'.repeat(5000)}`,
  });
  await worker.runOnce();
  const row = harness.db.prepare('SELECT provider_ref, error_code FROM outbox_steps WHERE id = ?').get(seeded.notionRowId) as unknown as {
    provider_ref: string | null;
    error_code: string;
  };
  assert.equal(row.provider_ref, null);
  assert.equal(row.error_code, 'ADAPTER_RESULT_INVALID');
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'FAILED');
  assert.ok(!logged.join('\n').includes('revised budget'));

  const second = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  adapters.notionCalls.next({ status: 'SUCCEEDED', providerRef: 'x'.repeat(5000), errorCode: null });
  await worker.runOnce();
  assert.equal(stepStatus(harness.db, second.notionRowId), 'UNKNOWN');
  assert.equal(adapters.telegramCalls.calls.length, 0);
});

test('the stored request is removed once a step is final, including skipped steps', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  adapters.notionCalls.next({ status: 'FAILED', providerRef: null, errorCode: 'NOTION_VALIDATION' });
  const failed = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  const ok = seedConfirmedProposal(harness.db, harness.clock, { ownerId, confirmedOffsetMs: 1000 });
  await worker.runOnce();
  const remaining = harness.db
    .prepare(`SELECT count(*) AS n FROM outbox_steps WHERE proposal_id IN (?, ?) AND payload_json IS NOT NULL`)
    .get(failed.proposalId, ok.proposalId) as unknown as { n: number };
  assert.equal(remaining.n, 0);
  assert.equal(stepStatus(harness.db, failed.telegramRowId), 'SKIPPED');
});

test('the stored request is removed when recovery turns a SENDING step into UNKNOWN', async () => {
  const { harness, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  harness.db.prepare(`UPDATE outbox_steps SET status = 'SENDING', attempt_count = 1 WHERE id = ?`).run(seeded.notionRowId);
  worker.recoverAfterRestart();
  const row = harness.db.prepare('SELECT payload_json FROM outbox_steps WHERE id = ?').get(seeded.notionRowId) as unknown as { payload_json: string | null };
  assert.equal(row.payload_json, null);
});

test('a proposal whose steps were all stopped before they started is CANCELLED, not FAILED', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  harness.db.prepare(`UPDATE outbox_steps SET status = 'SKIPPED', error_code = 'FORGOTTEN' WHERE id = ?`).run(seeded.notionRowId);
  await worker.runOnce();
  assert.equal(stepStatus(harness.db, seeded.telegramRowId), 'SKIPPED');
  assert.equal(proposalState(harness.db, seeded.proposalId), 'CANCELLED');
  assert.equal(adapters.order.length, 0);
});

test('single dispatcher: a tick that overlaps a running tick returns at once and does nothing', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  const other = seedConfirmedProposal(harness.db, harness.clock, { ownerId, confirmedOffsetMs: 1000 });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  adapters.notionCalls.next(async () => {
    await gate;
    return OK_NOTION;
  });
  const first = worker.runOnce();
  // A second proposal is claimable, so only the dispatcher guard keeps the overlapping ticks from running it.
  assert.deepEqual(await worker.runOnce(), { stepsFinished: 0 });
  assert.deepEqual(await worker.runOnce(), { stepsFinished: 0 });
  assert.equal(stepStatus(harness.db, seeded.notionRowId), 'SENDING');
  assert.equal(stepStatus(harness.db, other.notionRowId), 'PENDING');
  assert.equal(adapters.notionCalls.calls.length, 1);
  release();
  assert.equal((await first).stepsFinished, 4);
  assert.equal(proposalState(harness.db, other.proposalId), 'SUCCEEDED');
  // Once the first tick is over a new one runs again.
  seedConfirmedProposal(harness.db, harness.clock, { ownerId, confirmedOffsetMs: 2000 });
  assert.equal((await worker.runOnce()).stepsFinished, 2);
});

test('two workers on separate connections to one database file execute each step once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-outbox-two-'));
  const path = join(dir, 'outbox.db');
  const dbA = openDatabase(path);
  const dbB = openDatabase(path);
  try {
    const a = setup({ db: dbA });
    const adapters = createFakeAdapters();
    const workerB = createOutboxWorker({ ...a.harness.deps, db: dbB, telegram: adapters.telegram, notion: adapters.notion });
    const seeded = seedConfirmedProposal(dbA, a.harness.clock, { ownerId: a.ownerId });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    a.adapters.notionCalls.next(async () => {
      await gate;
      return OK_NOTION;
    });
    const first = a.worker.runOnce();
    const second = await workerB.runOnce();
    assert.equal(second.stepsFinished, 0);
    assert.equal(adapters.order.length, 0);
    release();
    await first;
    await workerB.runOnce();
    assert.equal(a.adapters.notionCalls.calls.length, 1);
    assert.equal(a.adapters.telegramCalls.calls.length + adapters.telegramCalls.calls.length, 1);
    assert.equal(proposalState(dbA, seeded.proposalId), 'SUCCEEDED');
  } finally {
    dbA.close();
    dbB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a finished receipt is no longer served once its expiry has passed, before the retention job runs', async () => {
  const { harness, worker, ownerId } = setup();
  const receipts = createReceiptService(harness.deps);
  const seeded = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  await worker.runOnce();
  const dayMs = 86_400_000;
  harness.clock.advance((harness.deps.config.retention.receiptDays - 1) * dayMs);
  assert.equal(receipts.get(authFor(ownerId), seeded.proposalId).outcome, 'SUCCEEDED');
  harness.clock.advance(2 * dayMs);
  assert.throws(() => receipts.get(authFor(ownerId), seeded.proposalId), { code: 'NOT_FOUND' });
});

test('an aborted signal lets the step in flight finish and claims nothing new', async () => {
  const { harness, adapters, worker, ownerId } = setup();
  const first = seedConfirmedProposal(harness.db, harness.clock, { ownerId });
  const second = seedConfirmedProposal(harness.db, harness.clock, { ownerId, confirmedOffsetMs: 1000 });
  const stop = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  adapters.notionCalls.next(async () => {
    await gate;
    return OK_NOTION;
  });
  const tick = worker.runOnce(stop.signal);
  stop.abort();
  release();
  await tick;
  // The first proposal's Notion step was in flight and is recorded. The rest never started.
  assert.equal(stepStatus(harness.db, first.notionRowId), 'SUCCEEDED');
  assert.equal(stepStatus(harness.db, first.telegramRowId), 'PENDING');
  assert.equal(stepStatus(harness.db, second.notionRowId), 'PENDING');
  assert.equal(adapters.notionCalls.calls.length, 1);
  assert.equal(adapters.telegramCalls.calls.length, 0);
  // A tick that starts after the abort does nothing either, and the next start picks everything up.
  assert.deepEqual(await worker.runOnce(stop.signal), { stepsFinished: 0 });
  await worker.runOnce();
  assert.equal(proposalState(harness.db, first.proposalId), 'SUCCEEDED');
  assert.equal(proposalState(harness.db, second.proposalId), 'SUCCEEDED');
  assert.equal(adapters.notionCalls.calls.length, 2);
});

test('the default step timeout is longer than three sequential 10 second Notion requests', () => {
  assert.ok(DEFAULT_STEP_TIMEOUT_MS > 30_000);
});
