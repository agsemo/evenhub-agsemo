// Helpers for worker and receipt tests: seed confirmed proposals straight into SQLite and fake
// provider adapters with controllable outcomes.

import { randomUUID } from 'node:crypto';
import type { ProposalState } from '../../../../contracts/agsemo.types.ts';
import { createTestClock } from '../../../../src/agsemo/core/clock.ts';
import type { TestClock } from '../../../../src/agsemo/core/clock.ts';
import { serializeOutboxPayload } from '../../../../src/agsemo/core/outbox-payload.ts';
import type {
  AdapterResult,
  NotionCreateTaskRequest,
  NotionTasks,
  TelegramReplier,
  TelegramReplyRequest,
} from '../../../../src/agsemo/core/ports.ts';
import { openDatabase, runMigrations } from '../db.ts';
import type { Db } from '../db.ts';
import { silentLogger } from '../log.ts';
import type { BaseDeps } from '../services/index.ts';
import { testConfig } from '../testing.ts';

export interface Harness {
  db: Db;
  clock: TestClock;
  deps: BaseDeps;
}

export function createHarness(db: Db = openDatabase(':memory:')): Harness {
  const clock = createTestClock();
  runMigrations(db, clock);
  return { db, clock, deps: { db, clock, logger: silentLogger, config: testConfig() } };
}

export function seedPrincipal(db: Db, clock: TestClock, telegramUserId = '1001'): string {
  const id = randomUUID();
  const at = clock.now().toISOString();
  db.prepare(
    `INSERT INTO principals (id, workspace_id, telegram_user_id, display_name, timezone, created_at, updated_at)
     VALUES (?, 'ws-1', ?, NULL, 'UTC', ?, ?)`,
  ).run(id, telegramUserId, at, at);
  return id;
}

export interface SeededProposal {
  proposalId: string;
  notionStepId: string;
  telegramStepId: string;
  /** Row ids of the two outbox steps. */
  notionRowId: string;
  telegramRowId: string;
}

export interface SeedOptions {
  ownerId: string;
  state?: ProposalState;
  /** Offset in ms added to the clock for confirmed_at, to control pickup order between proposals. */
  confirmedOffsetMs?: number;
  notionPayload?: string | null;
  telegramPayload?: string | null;
}

export const NOTION_REQUEST: NotionCreateTaskRequest = {
  title: 'Send the revised budget',
  due: { at: '2026-11-26T09:00:00.000Z', timezone: 'Europe/Berlin' },
  project: 'Launch',
  sourceUrl: 'https://t.me/c/1234567/42',
  requestId: 'req-00000001',
};

export const TELEGRAM_REQUEST: TelegramReplyRequest = {
  chatId: '-1001234567890',
  threadId: null,
  replyToMessageId: '42',
  text: 'Done, the task is in Notion.',
};

/** A CONFIRMED proposal with its two outbox steps, as proposal confirmation leaves them. */
export function seedConfirmedProposal(db: Db, clock: TestClock, options: SeedOptions): SeededProposal {
  const at = clock.now().toISOString();
  const confirmedAt = new Date(clock.nowMs() + (options.confirmedOffsetMs ?? 0)).toISOString();
  const workItemId = randomUUID();
  const proposalId = randomUUID();
  db.prepare(
    `INSERT INTO work_items (id, owner_id, workspace_id, source, source_external_id, author_id, chat_id, created_at, updated_at, expires_at)
     VALUES (?, ?, 'ws-1', 'telegram', ?, '2002', '-1001234567890', ?, ?, ?)`,
  ).run(workItemId, options.ownerId, `-1001234567890:${workItemId.slice(0, 8)}`, at, at, at);
  db.prepare(
    `INSERT INTO proposals (id, owner_id, workspace_id, work_item_id, revision, state, policy_version, canonical_hash, nonce,
       created_at, expires_at, confirmed_at, updated_at)
     VALUES (?, ?, 'ws-1', ?, 1, ?, 'test-policy', ?, 'nonce', ?, ?, ?, ?)`,
  ).run(proposalId, options.ownerId, workItemId, options.state ?? 'CONFIRMED', 'a'.repeat(64), at, at, confirmedAt, at);

  const notionStepId = `${proposalId}-notion`;
  const telegramStepId = `${proposalId}-telegram`;
  const notionRowId = randomUUID();
  const telegramRowId = randomUUID();
  const insert = db.prepare(
    `INSERT INTO outbox_steps (id, proposal_id, step_id, step_type, ordinal, payload_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const notionPayload =
    options.notionPayload === undefined
      ? serializeOutboxPayload({ stepType: 'notion.create_task', request: NOTION_REQUEST })
      : options.notionPayload;
  const telegramPayload =
    options.telegramPayload === undefined
      ? serializeOutboxPayload({ stepType: 'telegram.reply', request: TELEGRAM_REQUEST })
      : options.telegramPayload;
  insert.run(notionRowId, proposalId, notionStepId, 'notion.create_task', 0, notionPayload, at, at);
  insert.run(telegramRowId, proposalId, telegramStepId, 'telegram.reply', 1, telegramPayload, at, at);
  return { proposalId, notionStepId, telegramStepId, notionRowId, telegramRowId };
}

export function stepStatus(db: Db, rowId: string): string {
  return (db.prepare('SELECT status FROM outbox_steps WHERE id = ?').get(rowId) as unknown as { status: string }).status;
}

export function proposalState(db: Db, proposalId: string): string {
  return (db.prepare('SELECT state FROM proposals WHERE id = ?').get(proposalId) as unknown as { state: string }).state;
}

// ---------------------------------------------------------------------------
// Fake adapters
// ---------------------------------------------------------------------------

export type Behavior =
  | AdapterResult
  /** Never settles, like a provider that does not answer. */
  | 'HANG'
  /** Throws, like a transport error after the request may have been written. */
  | 'THROW'
  | (() => Promise<AdapterResult> | AdapterResult);

export const OK_NOTION: AdapterResult = { status: 'SUCCEEDED', providerRef: 'notion-page-1', errorCode: null };
export const OK_TELEGRAM: AdapterResult = { status: 'SUCCEEDED', providerRef: '777', errorCode: null };
export const REJECTED: AdapterResult = { status: 'FAILED', providerRef: null, errorCode: 'TELEGRAM_FORBIDDEN' };
export const TIMED_OUT: AdapterResult = { status: 'UNKNOWN', providerRef: null, errorCode: 'TIMEOUT' };

async function run(behavior: Behavior): Promise<AdapterResult> {
  if (behavior === 'HANG') return new Promise<AdapterResult>(() => {});
  if (behavior === 'THROW') throw new Error('socket hang up');
  if (typeof behavior === 'function') return behavior();
  return behavior;
}

export interface FakeProvider<R> {
  calls: R[];
  /** Used for every call once the queue is empty. */
  fallback: Behavior;
  /** Queue of behaviors for the next calls. */
  next(...behaviors: Behavior[]): void;
}

function provider<R>(fallback: Behavior): FakeProvider<R> & { take(): Behavior } {
  const queue: Behavior[] = [];
  return {
    calls: [],
    fallback,
    next(...behaviors) {
      queue.push(...behaviors);
    },
    take() {
      return queue.shift() ?? this.fallback;
    },
  };
}

export interface FakeAdapters {
  notion: NotionTasks;
  telegram: TelegramReplier;
  notionCalls: FakeProvider<NotionCreateTaskRequest>;
  telegramCalls: FakeProvider<TelegramReplyRequest>;
  /** Every call in the order it started, across both providers. */
  order: ('notion' | 'telegram')[];
}

export function createFakeAdapters(): FakeAdapters {
  const notionCalls = provider<NotionCreateTaskRequest>(OK_NOTION);
  const telegramCalls = provider<TelegramReplyRequest>(OK_TELEGRAM);
  const order: ('notion' | 'telegram')[] = [];
  return {
    notionCalls,
    telegramCalls,
    order,
    notion: {
      createTask(request) {
        notionCalls.calls.push(request);
        order.push('notion');
        return run(notionCalls.take());
      },
    },
    telegram: {
      sendReply(request) {
        telegramCalls.calls.push(request);
        order.push('telegram');
        return run(telegramCalls.take());
      },
    },
  };
}
