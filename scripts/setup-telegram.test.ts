import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { callbackQuery, groupMessage, myChatMember, privateMessage } from '../src/adapters/telegram/builders.ts';
import { startFakeBotApi } from '../src/adapters/telegram/fake-server.ts';
import type { FakeBotApi } from '../src/adapters/telegram/fake-server.ts';
import { ALLOWED_UPDATES } from '../src/adapters/telegram/poller.ts';
import { webhookRoutes } from '../apps/server/src/routes/webhooks.ts';
import { COMMANDS, SetupError, WEBHOOK_PATH, setupTelegram } from './setup-telegram.ts';

const TOKEN = '7000000001:TESTONLYtokenValueForSetupTests0001';
const SECRET = 'TESTONLY-webhook-secret_0001';
const PUBLIC_BASE = 'https://api.example.test';
const OWNER = 5_000_000_001;
const GROUP = -1_001_234_567_890;

const open: FakeBotApi[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((fake) => fake.close()));
});

async function fake(options: Parameters<typeof startFakeBotApi>[0] = {}): Promise<FakeBotApi> {
  const server = await startFakeBotApi(options);
  open.push(server);
  return server;
}

function collect(): { lines: string[]; write: (line: string) => void; text: () => string } {
  const lines: string[] = [];
  return { lines, write: (line) => void lines.push(line), text: () => lines.join('\n') };
}

function env(server: FakeBotApi, extra: Record<string, string> = {}): Record<string, string> {
  return {
    TELEGRAM_BOT_TOKEN: TOKEN,
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    PUBLIC_API_BASE: PUBLIC_BASE,
    TELEGRAM_API_BASE_URL: server.baseUrl,
    ...extra,
  };
}

function assertNoSecrets(text: string): void {
  assert.equal(text.includes(TOKEN), false, 'the bot token was printed');
  assert.equal(text.includes(TOKEN.split(':')[1]!), false, 'the token secret part was printed');
  assert.equal(text.includes(SECRET), false, 'the webhook secret was printed');
}

test('#14 setup: the webhook path is the route the server registers', () => {
  const routes = webhookRoutes({} as never);
  assert.equal(routes.length, 1);
  assert.equal(routes[0]!.method, 'POST');
  assert.equal(routes[0]!.path, WEBHOOK_PATH);
});

test('#14 setup: the command list has the five commands with short English descriptions', () => {
  assert.deepEqual(COMMANDS.map((entry) => entry.command), ['start', 'pair', 'inbox', 'forget', 'handoff']);
  for (const entry of COMMANDS) {
    assert.match(entry.command, /^[a-z0-9_]{1,32}$/);
    assert.ok(entry.description.length >= 3 && entry.description.length <= 80, entry.command);
    assert.match(entry.description, /^[\x20-\x7e]+$/);
  }
});

test('#14 setup: getMe, setMyCommands, setWebhook with the secret and allowed updates, getWebhookInfo', async () => {
  const server = await fake();
  const out = collect();
  const result = await setupTelegram(env(server), { write: out.write });

  assert.deepEqual(server.calls.map((call) => call.method), ['getMe', 'setMyCommands', 'setWebhook', 'getWebhookInfo']);
  assert.ok(server.calls.every((call) => call.token === TOKEN));
  assert.deepEqual(server.commands(), COMMANDS);

  const webhook = server.webhook()!;
  assert.equal(webhook.url, `${PUBLIC_BASE}${WEBHOOK_PATH}`);
  assert.equal(webhook.secretToken, SECRET);
  assert.deepEqual(webhook.allowedUpdates, [...ALLOWED_UPDATES]);
  assert.equal(webhook.dropPendingUpdates, false);
  assert.equal(result.webhookUrl, `${PUBLIC_BASE}${WEBHOOK_PATH}`);
  assert.equal(result.botUsername, 'agsemo_test_bot');
  assert.equal(result.botId, '7000000001');

  const text = out.text();
  assertNoSecrets(text);
  assert.match(text, /Bot: @agsemo_test_bot \(id 7000000001\)/);
  assert.match(text, /Privacy Mode: on/);
  assert.match(text, /Commands set: \/start \/pair \/inbox \/forget \/handoff/);
  assert.match(text, new RegExp(`Webhook set: ${PUBLIC_BASE.replace(/\./g, '\\.')}/v1/webhooks/telegram`));
  assert.match(text, /Webhook check: ok/);
  assert.match(text, /Next steps for S6/);
  assert.match(text, /TELEGRAM_ALLOWED_CHAT_ID=/);
  assert.match(text, /TELEGRAM_OWNER_USER_IDS=/);
  assert.match(text, /\/handoff@agsemo_test_bot/);
});

test('#14 setup: --drop-pending clears the queue and is sent to Telegram', async () => {
  const server = await fake();
  server.enqueueUpdate(privateMessage({ updateId: 1, from: { id: OWNER }, text: '/start' }));
  await setupTelegram(env(server), { argv: ['--drop-pending'], write: () => {} });
  assert.equal(server.webhook()!.dropPendingUpdates, true);
  assert.equal(server.callsTo('setWebhook')[0]!.body!.drop_pending_updates, true);
});

test('#14 setup: --whoami only calls getMe and prints the username to configure', async () => {
  const server = await fake();
  const out = collect();
  const result = await setupTelegram(env(server), { argv: ['--whoami'], write: out.write });
  assert.deepEqual(server.calls.map((call) => call.method), ['getMe']);
  assert.equal(result.mode, 'whoami');
  assert.match(out.text(), /Put this in the server env file: TELEGRAM_BOT_USERNAME=agsemo_test_bot/);
  assertNoSecrets(out.text());
  // Neither the webhook secret nor the public base is needed to identify the bot.
  await setupTelegram({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE_URL: server.baseUrl }, { argv: ['--whoami'], write: () => {} });
});

test('#14 setup: a configured username that differs, and Privacy Mode off, are called out', async () => {
  const server = await fake({ bot: { canReadAllGroupMessages: true } });
  const out = collect();
  await setupTelegram(env(server, { TELEGRAM_BOT_USERNAME: '@someone_else_bot' }), { argv: ['--whoami'], write: out.write });
  assert.match(out.text(), /WARNING: Privacy Mode is OFF/);
  assert.match(out.text(), /WARNING: TELEGRAM_BOT_USERNAME is set to another name/);
  assert.match(out.text(), /\/setprivacy/);
});

test('#14 setup: --delete-webhook removes it for polling mode and confirms through getWebhookInfo', async () => {
  const server = await fake();
  server.setWebhookUrl(`${PUBLIC_BASE}${WEBHOOK_PATH}`);
  server.enqueueUpdate(privateMessage({ updateId: 1, from: { id: OWNER }, text: '/start' }));
  const out = collect();
  await setupTelegram({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE_URL: server.baseUrl }, { argv: ['--delete-webhook', '--drop-pending'], write: out.write });
  assert.deepEqual(server.calls.map((call) => call.method), ['getMe', 'deleteWebhook', 'getWebhookInfo']);
  assert.equal(server.callsTo('deleteWebhook')[0]!.body!.drop_pending_updates, true);
  assert.equal(server.webhook(), null);
  assert.match(out.text(), /Webhook deleted and pending updates dropped/);
  assert.match(out.text(), /TELEGRAM_MODE=polling/);
  // getUpdates works again.
  const poll = await fetch(`${server.baseUrl}/bot${TOKEN}/getUpdates`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
  assert.equal(poll.status, 200);
});

test('#14 setup: --discover lists chat, topic and user ids and the command name, never the message text', async () => {
  const server = await fake();
  const secretText = 'quarterly payroll numbers are attached';
  server.enqueueUpdate(myChatMember({ updateId: 1, chatId: GROUP, from: { id: OWNER, username: 'test_owner' }, title: 'Synthetic Group' }));
  server.enqueueUpdate(groupMessage({ updateId: 2, chatId: GROUP, topicId: 77, title: 'Synthetic Group', from: { id: OWNER, username: 'test_owner' }, text: `/handoff@agsemo_test_bot ${secretText}` }));
  server.enqueueUpdate(privateMessage({ updateId: 3, from: { id: OWNER, username: 'test_owner' }, text: `/start ${secretText}` }));
  server.enqueueUpdate(callbackQuery({ updateId: 4, from: { id: 5_000_000_002 }, data: 'x' }));
  const out = collect();
  const result = await setupTelegram({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE_URL: server.baseUrl }, { argv: ['--discover'], write: out.write });
  const text = out.text();

  assert.match(text, /chat -1001234567890  supergroup  "Synthetic Group", topic ids 77, commands \/handoff@agsemo_test_bot/);
  assert.match(text, /user 5000000001  @test_owner  seen in: chat -1001234567890, private chat/);
  assert.match(text, /TELEGRAM_ALLOWED_CHAT_ID=-1001234567890/);
  assert.match(text, /TELEGRAM_ALLOWED_THREAD_ID=77/);
  assert.match(text, /TELEGRAM_OWNER_USER_IDS=5000000001/);
  assert.equal(text.includes('payroll'), false);
  assert.equal(text.includes(secretText), false);
  assertNoSecrets(text);
  // The group, the owner's private chat and the private chat of the callback sender.
  assert.equal(result.discovered!.chats.length, 3);

  // The queue is read without an offset, so nothing is confirmed and the command can be repeated.
  const poll = server.callsTo('getUpdates');
  assert.equal(poll.length, 1);
  assert.equal(poll[0]!.body!.offset, undefined);
  assert.equal(poll[0]!.body!.timeout, 0);
  assert.equal(server.confirmedThrough(), 0);
  const again = collect();
  await setupTelegram({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE_URL: server.baseUrl }, { argv: ['--discover'], write: again.write });
  assert.match(again.text(), /TELEGRAM_ALLOWED_CHAT_ID=-1001234567890/);
});

test('#14 setup: --discover on an empty queue says what to do, and refuses while a webhook is active', async () => {
  const server = await fake();
  const out = collect();
  await setupTelegram({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE_URL: server.baseUrl }, { argv: ['--discover'], write: out.write });
  assert.match(out.text(), /Nothing to show/);

  server.setWebhookUrl(`${PUBLIC_BASE}${WEBHOOK_PATH}`);
  await assert.rejects(
    setupTelegram({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_API_BASE_URL: server.baseUrl }, { argv: ['--discover'], write: () => {} }),
    /Run --delete-webhook first/,
  );
});

test('#14 setup: --dry-run prints the plan, sends nothing and shows no secret', async () => {
  const server = await fake();
  const out = collect();
  const result = await setupTelegram(env(server), { argv: ['--dry-run'], write: out.write });
  assert.equal(server.calls.length, 0);
  assert.equal(result.dryRun, true);
  assert.match(out.text(), /Webhook URL: https:\/\/api\.example\.test\/v1\/webhooks\/telegram/);
  assert.match(out.text(), /allowed_updates: message, edited_message, callback_query, my_chat_member/);
  assertNoSecrets(out.text());
  // The plan is useful before the token exists.
  const noToken = collect();
  await setupTelegram({ ...env(server), TELEGRAM_BOT_TOKEN: '' }, { argv: ['--dry-run'], write: noToken.write });
  assert.match(noToken.text(), /TELEGRAM_BOT_TOKEN: MISSING/);
  assert.equal(server.calls.length, 0);
});

test('#14 setup: missing or malformed configuration stops before any request', async () => {
  const server = await fake();
  const base = env(server);
  const cases: [Record<string, string>, RegExp][] = [
    [{ ...base, TELEGRAM_BOT_TOKEN: '' }, /TELEGRAM_BOT_TOKEN is required/],
    [{ ...base, TELEGRAM_BOT_TOKEN: 'not-a-token' }, /must look like <numeric bot id>:<secret>/],
    [{ ...base, PUBLIC_API_BASE: '' }, /PUBLIC_API_BASE is required/],
    [{ ...base, PUBLIC_API_BASE: 'https://api.example.test/v1' }, /origin only/],
    [{ ...base, PUBLIC_API_BASE: 'api.example.test' }, /absolute URL/],
    [{ ...base, TELEGRAM_WEBHOOK_SECRET: '' }, /TELEGRAM_WEBHOOK_SECRET is required/],
    [{ ...base, TELEGRAM_WEBHOOK_SECRET: 'has a space' }, /may contain only/],
    [{ ...base, TELEGRAM_API_BASE_URL: 'http://api.telegram.example' }, /TELEGRAM_API_BASE_URL must use https/],
  ];
  for (const [environment, pattern] of cases) {
    await assert.rejects(setupTelegram(environment, { write: () => {} }), (error: unknown) => {
      assert.ok(error instanceof SetupError);
      assert.match(error.message, pattern);
      assertNoSecrets(error.message);
      return true;
    });
  }
  // Telegram delivers webhooks over https only: plain http is refused against the real API.
  await assert.rejects(
    setupTelegram({ ...base, TELEGRAM_API_BASE_URL: 'https://api.telegram.org', PUBLIC_API_BASE: 'http://api.example.test' }, { argv: ['--dry-run'], write: () => {} }),
    /must use https/,
  );
  assert.equal(server.calls.length, 0);
});

test('#14 setup: the token and the secret are never accepted as arguments, and the rejected value is not echoed', async () => {
  const server = await fake();
  for (const argv of [[`--token=${TOKEN}`], ['--secret', SECRET], [TOKEN], ['--webhook-secret=abc']]) {
    await assert.rejects(setupTelegram(env(server), { argv, write: () => {} }), (error: unknown) => {
      assert.ok(error instanceof SetupError);
      assert.match(error.message, /unknown argument/);
      assertNoSecrets(error.message);
      return true;
    });
  }
  await assert.rejects(setupTelegram(env(server), { argv: ['--token=abc'] }), /read from the environment only/);
  await assert.rejects(setupTelegram(env(server), { argv: ['--whoami', '--discover'] }), /only one of/);
  await assert.rejects(setupTelegram(env(server), { argv: ['--whoami', '--drop-pending'] }), /--drop-pending applies/);
  await assert.rejects(setupTelegram(env(server), { argv: ['--whoami', '--dry-run'] }), /--dry-run applies to the setup only/);
  assert.equal(server.calls.length, 0);
});

test('#14 setup: a rejected token and a token that belongs to another bot are clear errors without the token', async () => {
  const wrong = await fake({ token: '7000000001:someOtherTokenValue0000000000' });
  await assert.rejects(setupTelegram(env(wrong), { write: () => {} }), (error: unknown) => {
    assert.ok(error instanceof SetupError);
    assert.match(error.message, /getMe was rejected with 401/);
    assertNoSecrets(error.message);
    return true;
  });
  assert.equal(wrong.calls.length, 1);

  const other = await fake({ bot: { id: 7_000_000_002 } });
  await assert.rejects(setupTelegram(env(other), { write: () => {} }), /another bot id than the one in the token/);
});

test('#14 setup: a dropped connection is reported as uncertain, safe to repeat, and leaks nothing', async () => {
  const server = await fake();
  server.dropNext('setWebhook');
  const out = collect();
  await assert.rejects(setupTelegram(env(server), { write: out.write }), (error: unknown) => {
    assert.ok(error instanceof SetupError);
    assert.match(error.message, /setWebhook did not complete \(network\)/);
    assert.match(error.message, /safe to repeat/);
    assertNoSecrets(error.message);
    return true;
  });
  assertNoSecrets(out.text());

  // A Telegram refusal carries its description, still without secrets.
  const refusing = await fake();
  refusing.script('setWebhook', { kind: 'status', status: 400, description: 'Bad Request: bad webhook: HTTPS URL must be provided for webhook' });
  await assert.rejects(setupTelegram(env(refusing), { write: () => {} }), /setWebhook failed with HTTP 400 \(Bad Request: bad webhook: HTTPS URL must be provided/);
});
