import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { callbackQuery, groupMessage, loadTelegramFixture, myChatMember, privateMessage } from '../../../../src/adapters/telegram/builders.ts';
import { startFakeBotApi } from '../../../../src/adapters/telegram/fake-server.ts';
import type { FakeBotApi } from '../../../../src/adapters/telegram/fake-server.ts';
import { createTestClock } from '../../../../src/agsemo/core/clock.ts';
import type { Planner, Transcriber } from '../../../../src/agsemo/core/ports.ts';
import { openDatabase } from '../db.ts';
import type { Db } from '../db.ts';
import {
  BOT_TOKEN,
  BOT_USERNAME,
  GROUP_CHAT_ID,
  OWNER_TELEGRAM_ID,
  WEBHOOK_SECRET,
  createFakeServices,
} from '../services/telegram-ingest.harness.ts';
import type { FakeServices } from '../services/telegram-ingest.harness.ts';
import type { TelegramIngest } from '../services/telegram-ingest.ts';
import { startTestServer } from '../testing.ts';
import type { TestServer } from '../testing.ts';
import { WEBHOOK_BODY_LIMIT_BYTES } from './webhooks.ts';

const ALEX = { id: Number(OWNER_TELEGRAM_ID), firstName: 'Alex', username: 'alex_example' };
const CHAT = Number(GROUP_CHAT_ID);

interface Rig {
  server: TestServer;
  fake: FakeBotApi;
  db: Db;
  services: FakeServices;
  aiCalls: string[];
  post(body: unknown, headers?: Record<string, string | null>): Promise<{ status: number; body: any }>;
  rows(): { update_id: string; status: string; text: string | null; update_type: string }[];
  count(table: string): number;
  /** Waits for the bot replies that updates have started in the background. */
  flush(): Promise<void>;
}

const rigs: Rig[] = [];
afterEach(async () => {
  for (const rig of rigs.splice(0)) {
    await rig.server.close();
    await rig.fake.close();
    rig.db.close();
  }
});

async function rig(env: Record<string, string> = {}, options: { consent?: boolean; bind?: boolean } = {}): Promise<Rig> {
  const db = openDatabase(':memory:');
  const services = createFakeServices(db, createTestClock());
  const fake = await startFakeBotApi({ token: BOT_TOKEN });
  const aiCalls: string[] = [];
  const planner: Planner = {
    plan: async () => {
      aiCalls.push('planner');
      return { ok: false, errorCode: 'SPY' };
    },
  };
  const transcriber: Transcriber = {
    transcribe: async () => {
      aiCalls.push('transcriber');
      return { ok: false, errorCode: 'SPY' };
    },
  };
  const server = await startTestServer({
    db,
    env: {
      TELEGRAM_MODE: 'webhook',
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_BOT_USERNAME: BOT_USERNAME,
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      TELEGRAM_API_BASE_URL: fake.baseUrl,
      ...env,
    },
    services: {
      consent: services.consent,
      directory: services.directory,
      pairing: services.pairing,
      privacy: services.privacy,
      workItems: services.workItems,
    },
    adapters: { planner, transcriber },
  });
  const owner = services.directory.addPrincipal(OWNER_TELEGRAM_ID, 'Alex');
  if (options.bind !== false) services.directory.bindSource({ principalId: owner.id, chatId: GROUP_CHAT_ID, threadId: null });
  if (options.consent !== false) services.consent.grant(OWNER_TELEGRAM_ID);

  const made: Rig = {
    server,
    fake,
    db,
    services,
    aiCalls,
    async post(body, headers = {}) {
      const finalHeaders: Record<string, string> = { 'content-type': 'application/json' };
      if (headers['x-telegram-bot-api-secret-token'] !== null) {
        finalHeaders['x-telegram-bot-api-secret-token'] = headers['x-telegram-bot-api-secret-token'] ?? WEBHOOK_SECRET;
      }
      for (const [name, value] of Object.entries(headers)) {
        if (name !== 'x-telegram-bot-api-secret-token' && value !== null) finalHeaders[name] = value;
      }
      const response = await fetch(`${server.baseUrl}/v1/webhooks/telegram`, {
        method: 'POST',
        headers: finalHeaders,
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, body: text === '' ? null : JSON.parse(text) };
    },
    rows: () => db.prepare('SELECT update_id, status, text, update_type FROM inbox_updates ORDER BY rowid').all() as never,
    flush: () => (server.app.deps.services.telegramIngest as TelegramIngest).flush(),
    count: (table) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
  };
  rigs.push(made);
  return made;
}

const handoffUpdate = (updateId: number, overrides: Record<string, unknown> = {}) =>
  groupMessage({ updateId, chatId: CHAT, messageId: 42, from: ALEX, text: `/handoff@${BOT_USERNAME} Please send the Q4 numbers`, ...overrides });

test('a wrong or missing secret header is rejected without storage', async () => {
  const r = await rig();
  const update = handoffUpdate(1);
  for (const secret of ['wrong', '', WEBHOOK_SECRET.slice(0, -1), `${WEBHOOK_SECRET}!`, null]) {
    const response = await r.post(update, { 'x-telegram-bot-api-secret-token': secret });
    assert.equal(response.status, 401, String(secret));
    assert.equal(response.body.error.code, 'UNAUTHORIZED');
  }
  assert.equal(r.count('inbox_updates'), 0);
  assert.equal(r.count('work_items'), 0);
  assert.equal(r.fake.calls.length, 0);
});

test('P0-03 a repeated update_id yields one WorkItem over HTTP', async () => {
  const r = await rig();
  const update = loadTelegramFixture('handoff-supergroup');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await r.post(update);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { ok: true });
  }
  assert.equal(r.count('work_items'), 1);
  assert.equal(r.count('inbox_updates'), 1);
  assert.equal(r.services.workItems.created.length, 1);
});

test('P0-02 a handoff from a group that is not allowed or an author without consent stores no text and calls no AI', async () => {
  const r = await rig();
  const otherGroup = await r.post(loadTelegramFixture('handoff-other-group'));
  assert.equal(otherGroup.status, 200);

  const stranger = await r.post(handoffUpdate(2, { messageId: 43, from: { id: 5000000555, firstName: 'Stranger' } }));
  assert.equal(stranger.status, 200);

  assert.equal(r.count('work_items'), 0);
  assert.equal(r.services.workItems.created.length, 0);
  assert.deepEqual(r.rows().map((row) => [row.status, row.text]), [['IGNORED', null], ['IGNORED', null]]);
  assert.deepEqual(r.aiCalls, []);
});

test('P0-02 an author who never consented is not stored even in the allowed group', async () => {
  const r = await rig({}, { consent: false });
  assert.equal((await r.post(handoffUpdate(1))).status, 200);
  assert.equal(r.count('work_items'), 0);
  assert.deepEqual(r.rows().map((row) => row.text), [null]);
  assert.deepEqual(r.aiCalls, []);
});

test('an accepted handoff is stored and acknowledged without any planner or transcriber call', async () => {
  const r = await rig();
  assert.equal((await r.post(loadTelegramFixture('handoff-supergroup'))).status, 200);
  assert.equal(r.count('work_items'), 1);
  assert.equal(r.rows()[0]!.text, 'Please send the Q4 numbers to Sam by Friday');
  assert.deepEqual(r.aiCalls, []);
});

test('an oversize payload is refused with 413 and nothing is stored', async () => {
  const r = await rig();
  const padded = { ...handoffUpdate(1), padding: 'x'.repeat(WEBHOOK_BODY_LIMIT_BYTES) };
  const response = await r.post(padded);
  assert.equal(response.status, 413);
  assert.equal(response.body.error.code, 'PAYLOAD_TOO_LARGE');
  assert.equal(r.count('inbox_updates'), 0);
});

test('a malformed body is a 400 and a foreign content type a 415', async () => {
  const r = await rig();
  assert.equal((await r.post('{not json')).status, 400);
  assert.equal((await r.post('')).status, 400);
  assert.equal((await r.post({})).status, 400);
  assert.equal((await r.post([1, 2])).status, 400);
  assert.equal((await r.post({ update_id: 'abc' })).status, 400);
  assert.equal((await r.post('update_id=1', { 'content-type': 'text/plain' })).status, 415);
  assert.equal(r.count('inbox_updates'), 0);
});

test('the route does not exist unless the webhook mode is configured', async () => {
  for (const mode of ['polling', 'off']) {
    const r = await rig({ TELEGRAM_MODE: mode, ...(mode === 'off' ? { TELEGRAM_BOT_TOKEN: '', TELEGRAM_WEBHOOK_SECRET: '' } : {}) });
    const response = await r.post(handoffUpdate(1));
    assert.equal(response.status, 404, mode);
    assert.equal(r.count('inbox_updates'), 0);
  }
});

test('unsupported update types and bot membership changes are acknowledged and stored without content', async () => {
  const r = await rig();
  assert.equal((await r.post(loadTelegramFixture('unsupported-poll'))).status, 200);
  assert.equal((await r.post({ update_id: 5, channel_post: { message_id: 1, text: 'secret news' } })).status, 200);
  assert.equal((await r.post(myChatMember({ updateId: 6, chatId: CHAT, from: ALEX }))).status, 200);
  assert.deepEqual(r.rows().map((row) => [row.update_type, row.status, row.text]), [
    ['unsupported', 'IGNORED', null],
    ['unsupported', 'IGNORED', null],
    ['my_chat_member', 'IGNORED', null],
  ]);
  assert.equal(r.count('work_items'), 0);
});

test('identifiers near 2^52 survive the HTTP body parse as exact strings', async () => {
  const r = await rig();
  // The author and message ids are stored only for a consenting author in a bound chat.
  r.services.directory.bindSource({ principalId: r.services.directory.findByTelegramUserId(OWNER_TELEGRAM_ID)!.id, chatId: '-4503599627370495', threadId: null });
  r.services.consent.grant('4503599627370495');
  const raw = '{"update_id":4503599627370495,"message":{"message_id":2147483649,"from":{"id":4503599627370495,"is_bot":false,"first_name":"Big"},"chat":{"id":-4503599627370495,"type":"group","title":"Big"},"date":1795600000,"text":"/handoff@agsemo_test_bot x","entities":[{"type":"bot_command","offset":0,"length":24}]}}';
  assert.equal((await r.post(raw)).status, 200);
  const stored = r.db.prepare('SELECT update_id, chat_id, message_id, author_id FROM inbox_updates').get() as Record<string, string>;
  assert.deepEqual({ ...stored }, {
    update_id: '4503599627370495',
    chat_id: '-4503599627370495',
    message_id: '2147483649',
    author_id: '4503599627370495',
  });
});

test('an unexpected failure answers 500 and stores nothing, so Telegram delivers the update again', async () => {
  const r = await rig();
  r.services.workItems.failWith = new Error('disk I/O error');
  const failed = await r.post(handoffUpdate(1));
  assert.equal(failed.status, 500);
  assert.equal(r.count('inbox_updates'), 0);
  r.services.workItems.failWith = null;
  assert.equal((await r.post(handoffUpdate(1))).status, 200);
  assert.equal(r.count('work_items'), 1);
});

test('/start through the webhook sends the consent notice with a button through the Bot API', async () => {
  const r = await rig({}, { consent: false });
  assert.equal((await r.post(privateMessage({ updateId: 1, from: ALEX, text: '/start' }))).status, 200);
  await r.flush();
  const [sent] = r.fake.sentMessages();
  assert.equal(sent!.chat_id, Number(OWNER_TELEGRAM_ID));
  assert.equal(sent!.text, r.services.consent.notice().text);
  assert.equal('parse_mode' in sent!, false);
  assert.deepEqual(sent!.reply_markup, { inline_keyboard: [[{ text: 'I agree', callback_data: 'consent:agree' }]] });
  assert.equal(r.services.consent.grants.length, 0);

  const press = await r.post(callbackQuery({ updateId: 2, from: ALEX, data: 'consent:agree' }));
  assert.equal(press.status, 200);
  await r.flush();
  assert.deepEqual(r.services.consent.grants, [OWNER_TELEGRAM_ID]);
  assert.equal(r.fake.callsTo('answerCallbackQuery').length, 1);
  assert.equal(r.fake.sentMessages().length, 2);
});

test('a Bot API failure while answering a command still acknowledges the update', async () => {
  const r = await rig();
  r.fake.serverErrorNext(500, 'sendMessage');
  const response = await r.post(privateMessage({ updateId: 1, from: ALEX, text: '/forget' }));
  assert.equal(response.status, 200);
  assert.deepEqual(r.services.privacy.forgotten, [OWNER_TELEGRAM_ID]);
  await r.flush();
  assert.equal(r.fake.callsTo('sendMessage').length, 1);
});

test('the acknowledgement does not wait for a Bot API that hangs', async () => {
  const r = await rig();
  r.fake.hangNext('sendMessage');
  const started = Date.now();
  const response = await r.post(privateMessage({ updateId: 1, from: ALEX, text: '/forget' }));
  assert.equal(response.status, 200);
  assert.ok(Date.now() - started < 2000, 'answered long before the Bot API client times out');
  assert.equal(r.rows()[0]!.status, 'PROCESSED');
  await waitFor(() => r.fake.callsTo('sendMessage').length === 1, 'the reply attempt');
});

test('the reply adapter built from the configuration refuses every chat except the allowed one', async () => {
  const r = await rig({ TELEGRAM_ALLOWED_CHAT_ID: GROUP_CHAT_ID, TELEGRAM_OWNER_USER_IDS: '5000000001' });
  const { telegram } = r.server.app.deps.adapters;
  const other = await telegram.sendReply({ chatId: '-1009999999999', threadId: null, replyToMessageId: null, text: 'hello' });
  assert.equal(other.errorCode, 'TELEGRAM_TARGET_NOT_ALLOWED');
  assert.equal(r.fake.calls.length, 0);
  const allowed = await telegram.sendReply({ chatId: GROUP_CHAT_ID, threadId: null, replyToMessageId: '42', text: 'hello' });
  assert.equal(allowed.status, 'SUCCEEDED');
  assert.equal(r.fake.sentMessages().length, 1);
});

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > 3000) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('polling mode feeds getUpdates into the ingest service and the webhook route stays closed', async () => {
  const r = await rig({ TELEGRAM_MODE: 'polling' }, { consent: false });
  r.server.app.startBackground();
  const { update_id: _drop, ...start } = privateMessage({ updateId: 1, from: ALEX, text: '/start' }) as Record<string, unknown>;
  r.fake.enqueueUpdate(start);
  await waitFor(() => r.fake.sentMessages().length === 1, 'the consent notice');
  assert.equal((await r.post(handoffUpdate(2))).status, 404);
  assert.equal(r.rows().length, 1);
});

test('webhook mode never polls', async () => {
  const r = await rig();
  r.server.app.startBackground();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(r.fake.callsTo('getUpdates').length, 0);
  assert.equal(r.fake.callsTo('getWebhookInfo').length, 0);
});

test('polling mode does not start while a webhook is set for the bot', async () => {
  const r = await rig({ TELEGRAM_MODE: 'polling' });
  r.fake.setWebhookUrl('https://example.test/v1/webhooks/telegram');
  r.server.app.startBackground();
  await waitFor(() => r.fake.callsTo('getWebhookInfo').length === 1, 'the webhook check');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(r.fake.callsTo('getUpdates').length, 0);
  // The process says it cannot ingest anything, instead of looking healthy.
  const health = await fetch(`${r.server.baseUrl}/healthz`);
  assert.equal(health.status, 503);
  assert.equal(((await health.json()) as { status: string }).status, 'degraded');
  assert.equal(r.server.app.deps.status.telegramPolling(), 'blocked');
});
