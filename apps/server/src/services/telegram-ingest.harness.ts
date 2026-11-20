// Test harness for the Telegram ingest service and webhook route: in-memory stand-ins for the services
// owned by other modules, wired to a real migrated database so the stored rows can be inspected.

import type { SourceEvent, WorkItem } from '../../../../contracts/agsemo.types.ts';
import type { InboxItemDto } from '../../../../contracts/api.types.ts';
import { createTestClock } from '../../../../src/agsemo/core/clock.ts';
import type { TestClock } from '../../../../src/agsemo/core/clock.ts';
import { newId } from '../../../../src/agsemo/core/ids.ts';
import type { AdapterResult, Logger, TelegramPrivateMessage, TelegramReplier } from '../../../../src/agsemo/core/ports.ts';
import { loadConfig } from '../config.ts';
import type { Config } from '../config.ts';
import { openDatabase, runMigrations } from '../db.ts';
import type { Db } from '../db.ts';
import { silentLogger } from '../log.ts';
import type {
  ConsentService,
  CreateWorkItemInput,
  PairConfirmResult,
  PairingService,
  PrincipalDirectory,
  PrincipalRecord,
  PrivacyService,
  TelegramIngestService,
  WorkItemService,
} from './index.ts';
import { createTelegramIngestService } from './telegram-ingest.ts';
import type { TelegramIngest } from './telegram-ingest.ts';

export const BOT_ID = '7000000001';
export const BOT_TOKEN = `${BOT_ID}:abcdefghijklmnopqrstuvwxyz012345`;
export const BOT_USERNAME = 'agsemo_test_bot';
export const WEBHOOK_SECRET = 'whsec_test_value-123';

export const OWNER_TELEGRAM_ID = '5000000001';
export const GROUP_CHAT_ID = '-1001234567890';

export interface FakeServices {
  consent: ConsentService & { granted: Set<string>; grants: string[]; revokes: string[] };
  directory: PrincipalDirectory & { addPrincipal(telegramUserId: string, displayName?: string): PrincipalRecord; paired: Map<string, PrincipalRecord> };
  pairing: PairingService & { calls: { telegramUserId: string; displayName: string | null; code: string }[]; result: PairConfirmResult };
  privacy: PrivacyService & { forgotten: string[] };
  workItems: WorkItemService & {
    created: CreateWorkItemInput[];
    invalidations: { source: 'telegram'; externalId: string; revision: number | null }[];
    inbox: InboxItemDto[];
    failWith: Error | null;
    invalidated: number;
  };
}

export interface RecordingReplier extends TelegramReplier {
  privateMessages: TelegramPrivateMessage[];
  answers: { callbackQueryId: string; text?: string }[];
  groupReplies: unknown[];
}

function ok(ref: string): AdapterResult {
  return { status: 'SUCCEEDED', providerRef: ref, errorCode: null };
}

export function createRecordingReplier(): RecordingReplier {
  const replier: RecordingReplier = {
    privateMessages: [],
    answers: [],
    groupReplies: [],
    async sendReply(request) {
      replier.groupReplies.push(request);
      return ok('1');
    },
    async sendPrivateMessage(message) {
      replier.privateMessages.push(message);
      return ok(String(replier.privateMessages.length));
    },
    async answerCallbackQuery(request) {
      replier.answers.push(request);
      return ok(request.callbackQueryId);
    },
  };
  return replier;
}

export function createFakeServices(db: Db, clock: TestClock): FakeServices {
  const noticeText = 'Synthetic consent notice.';
  const consent: FakeServices['consent'] = {
    granted: new Set(),
    grants: [],
    revokes: [],
    notice: () => ({ policyVersion: 'test-v1', text: noticeText }),
    grant(id) {
      consent.granted.add(id);
      consent.grants.push(id);
    },
    revoke(id) {
      consent.granted.delete(id);
      consent.revokes.push(id);
    },
    hasConsent: (id) => consent.granted.has(id),
  };

  const bindings: { principalId: string; chatId: string; threadId: string | null }[] = [];
  const paired = new Map<string, PrincipalRecord>();
  const directory: FakeServices['directory'] = {
    paired,
    addPrincipal(telegramUserId, displayName) {
      const record: PrincipalRecord = {
        id: newId('prn'),
        workspaceId: newId('wsp'),
        telegramUserId,
        displayName: displayName ?? null,
        timezone: 'UTC',
      };
      const now = clock.now().toISOString();
      db.prepare(
        'INSERT INTO principals (id, workspace_id, telegram_user_id, display_name, timezone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(record.id, record.workspaceId, telegramUserId, record.displayName, record.timezone, now, now);
      paired.set(telegramUserId, record);
      return record;
    },
    findByTelegramUserId: (id) => paired.get(id) ?? null,
    get: (principalId) => [...paired.values()].find((record) => record.id === principalId) ?? null,
    resolveOwner(scope) {
      const hit = bindings.find(
        (binding) => binding.chatId === scope.chatId && (binding.threadId === null || binding.threadId === scope.threadId),
      );
      return hit?.principalId ?? null;
    },
    bindSource(input) {
      bindings.push(input);
    },
  };

  const pairing: FakeServices['pairing'] = {
    calls: [],
    result: { ok: true, principalId: 'prn_synthetic' },
    createSession: () => {
      throw new Error('not used');
    },
    poll: () => {
      throw new Error('not used');
    },
    confirmFromBot(input) {
      pairing.calls.push(input);
      return pairing.result;
    },
  };

  const privacy: FakeServices['privacy'] = {
    forgotten: [],
    forget(id) {
      privacy.forgotten.push(id);
      return { principalDeleted: true, sessionsRevoked: 0, stepsStopped: 0 };
    },
    deleteProfile: () => ({ principalDeleted: true, sessionsRevoked: 0, stepsStopped: 0 }),
    runRetention: () => ({ audioPurged: 0, textPurged: 0, receiptsDeleted: 0, pairingExpired: 0 }),
  };

  const workItems: FakeServices['workItems'] = {
    created: [],
    invalidations: [],
    inbox: [],
    failWith: null,
    invalidated: 0,
    createFromSource(input) {
      if (workItems.failWith !== null) throw workItems.failWith;
      const existing = db
        .prepare('SELECT id, created_at FROM work_items WHERE owner_id = ? AND source = ? AND source_external_id = ?')
        .get(input.ownerId, input.event.source, input.event.externalId) as { id: string; created_at: string } | undefined;
      if (existing !== undefined) return toItem(existing.id, input.ownerId, input.event, existing.created_at);
      workItems.created.push(input);
      const id = newId('itm');
      const now = clock.now().toISOString();
      const owner = directory.get(input.ownerId);
      db.prepare(
        `INSERT INTO work_items (id, owner_id, workspace_id, inbox_update_id, source, source_external_id, source_revision,
           author_id, chat_id, thread_id, summary, targets_json, status, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, 'telegram', ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`,
      ).run(
        id,
        input.ownerId,
        owner?.workspaceId ?? 'wsp_unknown',
        input.inboxUpdateId,
        input.event.externalId,
        input.event.revision,
        input.event.authorId,
        input.event.allowedScope.chatId,
        input.event.allowedScope.threadId,
        input.event.text.slice(0, 200),
        JSON.stringify(input.targets),
        now,
        now,
        new Date(clock.nowMs() + 86_400_000).toISOString(),
      );
      return toItem(id, input.ownerId, input.event, now);
    },
    invalidateSource(input) {
      workItems.invalidations.push(input);
      if (input.revision !== null) {
        db.prepare('UPDATE work_items SET source_revision = ? WHERE source_external_id = ? AND source_revision < ?').run(
          input.revision,
          input.externalId,
          input.revision,
        );
      }
      return workItems.invalidated;
    },
    listInbox: () => ({ version: 'v1', items: workItems.inbox }),
    getItem: () => {
      throw new Error('not used');
    },
  };

  return { consent, directory, pairing, privacy, workItems };
}

function toItem(id: string, ownerId: string, event: SourceEvent, createdAt: string): WorkItem {
  return {
    id,
    ownerId,
    sourceRefs: [{ source: 'telegram', externalId: event.externalId, revision: event.revision }],
    summary: event.text.slice(0, 200),
    dueAt: null,
    status: 'OPEN',
    createdAt,
  };
}

/** A webhook-mode configuration on an in-memory database. */
export function harnessConfig(env: Record<string, string> = {}): Config {
  return loadConfig({
    DATABASE_PATH: ':memory:',
    TELEGRAM_MODE: 'webhook',
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_BOT_USERNAME: BOT_USERNAME,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_OWNER_USER_IDS: OWNER_TELEGRAM_ID,
    ...env,
  });
}

export interface IngestHarness {
  db: Db;
  clock: TestClock;
  services: FakeServices;
  replier: RecordingReplier;
  /** Awaits the bot replies of an update before it resolves, so tests can assert on them right away. */
  ingest: TelegramIngestService;
  /** The service itself: replies run in the background and are awaited with `flush`. */
  raw: TelegramIngest;
  /** The owner principal, bound to the allowed group. */
  owner: PrincipalRecord;
  rows(): InboxRow[];
  workItemCount(): number;
}

export interface InboxRow {
  id: string;
  bot_id: string;
  update_id: string;
  update_type: string;
  status: string;
  chat_id: string | null;
  thread_id: string | null;
  message_id: string | null;
  author_id: string | null;
  text: string | null;
}

export interface HarnessOptions {
  env?: Record<string, string>;
  /** Bind the owner to this chat and topic. Default: the allowed group, no topic. Use null for no binding. */
  binding?: { chatId: string; threadId: string | null } | null;
  /** The author of group handoffs gives consent. Default true. */
  authorConsents?: boolean;
  /** Receives the service log. Default: silent. */
  logger?: Logger;
}

export function createIngestHarness(options: HarnessOptions = {}): IngestHarness {
  const clock = createTestClock();
  const db = openDatabase(':memory:');
  runMigrations(db, clock);
  const config = harnessConfig(options.env);
  const services = createFakeServices(db, clock);
  const owner = services.directory.addPrincipal(OWNER_TELEGRAM_ID, 'Alex');
  const binding = options.binding === undefined ? { chatId: GROUP_CHAT_ID, threadId: null } : options.binding;
  if (binding !== null) services.directory.bindSource({ principalId: owner.id, ...binding });
  if (options.authorConsents !== false) services.consent.grant(OWNER_TELEGRAM_ID);
  services.consent.grants.length = 0;
  const replier = createRecordingReplier();
  const raw = createTelegramIngestService({
    db,
    clock,
    logger: options.logger ?? silentLogger,
    config,
    consent: services.consent,
    directory: services.directory,
    pairing: services.pairing,
    privacy: services.privacy,
    workItems: services.workItems,
    telegram: replier,
  });
  return {
    db,
    clock,
    services,
    replier,
    ingest: {
      verifyWebhookSecret: (header) => raw.verifyWebhookSecret(header),
      async ingest(update) {
        const result = await raw.ingest(update);
        await raw.flush();
        return result;
      },
    },
    raw,
    owner,
    rows: () => db.prepare('SELECT * FROM inbox_updates ORDER BY received_at, rowid').all() as unknown as InboxRow[],
    workItemCount: () => (db.prepare('SELECT COUNT(*) AS n FROM work_items').get() as { n: number }).n,
  };
}
