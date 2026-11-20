import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { TelegramUpdate } from '../../../contracts/api.types.ts';
import type { LogFields, Logger } from '../../agsemo/core/ports.ts';
import { privateMessage } from './builders.ts';
import { startFakeBotApi } from './fake-server.ts';
import type { FakeBotApi } from './fake-server.ts';
import { createTelegramPoller } from './poller.ts';
import type { TelegramPoller } from './poller.ts';

const TOKEN = '7000000001:abcdefghijklmnopqrstuvwxyz012345';
const ALEX = { id: 5000000001, firstName: 'Alex' };

let fake: FakeBotApi;
let poller: TelegramPoller | null = null;

// A fresh fake per test: a request the previous poller sent just before it stopped can reach the server
// late, and on a shared fake it would consume the next test's scripted answers.
beforeEach(async () => {
  fake = await startFakeBotApi({ token: TOKEN, maxLongPollMs: 50 });
});
afterEach(async () => {
  await poller?.stop();
  poller = null;
  await fake.close();
});

function recordingLogger() {
  const events: { event: string; fields?: LogFields }[] = [];
  const record = (event: string, fields?: LogFields) => void events.push({ event, fields });
  const logger: Logger = { debug: record, info: record, warn: record, error: record };
  return { logger, events };
}

async function until(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function start(onUpdate: (update: TelegramUpdate) => Promise<void>, extra: Record<string, unknown> = {}) {
  const log = recordingLogger();
  poller = createTelegramPoller({
    botToken: TOKEN,
    apiBaseUrl: fake.baseUrl,
    onUpdate,
    logger: log.logger,
    pollTimeoutSeconds: 1,
    backoffMs: { initial: 10, max: 20 },
    ...extra,
  });
  poller.start();
  return log;
}

test('updates are delivered in order and confirmed through the offset', async () => {
  const seen: number[] = [];
  const queued = [1, 2, 3].map((n) =>
    fake.enqueueUpdate({ message: privateMessage({ updateId: 1, from: ALEX, text: `/inbox ${n}` }).message }),
  );
  start(async (update) => void seen.push(update.update_id));
  await until(() => seen.length === 3, 'three updates');
  assert.deepEqual(seen, queued.map((update) => update.update_id));
  await until(() => fake.confirmedThrough() === (queued[2]!.update_id as number), 'confirmation');
  const polls = fake.callsTo('getUpdates');
  assert.equal(polls[0]!.body!.offset, undefined);
  assert.ok(polls.some((call) => call.body!.offset === (queued[2]!.update_id as number) + 1));
  for (const call of polls) {
    assert.deepEqual(call.body!.allowed_updates, ['message', 'edited_message', 'callback_query', 'my_chat_member']);
    assert.equal(call.body!.timeout, 1);
  }
});

test('an update that arrives while polling is delivered', async () => {
  const seen: number[] = [];
  start(async (update) => void seen.push(update.update_id));
  await until(() => fake.callsTo('getUpdates').length >= 1, 'first poll');
  fake.enqueueUpdate({ message: privateMessage({ updateId: 1, from: ALEX, text: '/start' }).message });
  await until(() => seen.length === 1, 'delivery');
});

test('it refuses to poll while a webhook is set', async () => {
  fake.setWebhookUrl('https://example.test/v1/webhooks/telegram');
  const seen: number[] = [];
  const log = start(async (update) => void seen.push(update.update_id));
  await until(() => log.events.some((entry) => entry.event === 'telegram.poller_blocked'), 'block');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.callsTo('getUpdates').length, 0);
  assert.equal(fake.callsTo('getWebhookInfo').length, 1);
  assert.equal(fake.callsTo('deleteWebhook').length, 0);
});

test('a blocked poller says so, keeps checking, and starts polling once the webhook is gone', async () => {
  fake.setWebhookUrl('https://example.test/v1/webhooks/telegram');
  const seen: number[] = [];
  const log = start(async (update) => void seen.push(update.update_id), { webhookRecheckMs: 20 });
  await until(() => poller!.status() === 'blocked', 'blocked status');
  await until(() => log.events.filter((entry) => entry.event === 'telegram.poller_blocked').length >= 2, 'a second check');
  assert.equal(fake.callsTo('getUpdates').length, 0);
  fake.setWebhookUrl('');
  await until(() => poller!.status() === 'running', 'running status');
  fake.enqueueUpdate({ message: privateMessage({ updateId: 1, from: ALEX, text: '/start' }).message });
  await until(() => seen.length === 1, 'delivery after the webhook was removed');
  await poller!.stop();
  assert.equal(poller!.status(), 'stopped');
});

test('a handler that throws does not advance the offset and the update comes again', async () => {
  fake.enqueueUpdate({ message: privateMessage({ updateId: 1, from: ALEX, text: '/start' }).message });
  let attempts = 0;
  const seen: number[] = [];
  const log = start(async (update) => {
    attempts += 1;
    if (attempts < 3) throw new Error('database is locked');
    seen.push(update.update_id);
  });
  await until(() => seen.length === 1, 'third attempt');
  assert.equal(attempts, 3);
  assert.equal(log.events.filter((entry) => entry.event === 'telegram.update_failed').length, 2);
  await until(() => fake.confirmedThrough() > 0, 'confirmation after success');
});

test('a poison update is skipped after the attempt limit so the queue keeps moving', async () => {
  const first = fake.enqueueUpdate({ message: privateMessage({ updateId: 1, from: ALEX, text: '/start' }).message });
  const second = fake.enqueueUpdate({ message: privateMessage({ updateId: 2, from: ALEX, text: '/inbox' }).message });
  const seen: number[] = [];
  const log = start(
    async (update) => {
      if (update.update_id === first.update_id) throw new Error('always fails');
      seen.push(update.update_id);
    },
    { maxAttemptsPerUpdate: 3 },
  );
  await until(() => seen.length === 1, 'second update');
  assert.deepEqual(seen, [second.update_id]);
  assert.ok(log.events.some((entry) => entry.event === 'telegram.update_skipped'));
});

test('a skipped update is reported to onSkip before the queue moves on, and a failing onSkip changes nothing', async () => {
  const first = fake.enqueueUpdate({ message: privateMessage({ updateId: 1, from: ALEX, text: '/start' }).message });
  const second = fake.enqueueUpdate({ message: privateMessage({ updateId: 2, from: ALEX, text: '/inbox' }).message });
  const skipped: number[] = [];
  const seen: number[] = [];
  const log = start(
    async (update) => {
      if (update.update_id === first.update_id) throw new Error('always fails');
      seen.push(update.update_id);
    },
    {
      maxAttemptsPerUpdate: 2,
      onSkip: async (update: TelegramUpdate) => {
        skipped.push(update.update_id);
        throw new Error('cannot record');
      },
    },
  );
  await until(() => seen.length === 1, 'second update');
  assert.deepEqual(skipped, [first.update_id]);
  assert.deepEqual(seen, [second.update_id]);
  assert.ok(log.events.some((entry) => entry.event === 'telegram.update_skip_record_failed'));
});

test('server errors and rate limits are retried with backoff', async () => {
  fake.script('getUpdates', { kind: 'status', status: 502 }, { kind: 'status', status: 429, retryAfter: 0 }, { kind: 'drop' });
  fake.enqueueUpdate({ message: privateMessage({ updateId: 1, from: ALEX, text: '/start' }).message });
  const seen: number[] = [];
  const log = start(async (update) => void seen.push(update.update_id));
  await until(() => seen.length === 1, 'recovery');
  assert.ok(log.events.filter((entry) => entry.event === 'telegram.poll_failed').length >= 3);
});

test('a conflict answer is retried instead of ending the loop', async () => {
  fake.script('getUpdates', { kind: 'status', status: 409, description: 'Conflict: terminated by other getUpdates request' });
  fake.enqueueUpdate({ message: privateMessage({ updateId: 1, from: ALEX, text: '/start' }).message });
  const seen: number[] = [];
  start(async (update) => void seen.push(update.update_id));
  await until(() => seen.length === 1, 'recovery after conflict');
});

test('stop ends a long poll that is in flight', async () => {
  fake.hangNext('getUpdates');
  start(async () => {});
  await until(() => fake.callsTo('getUpdates').length === 1, 'hanging poll');
  const started = Date.now();
  await poller!.stop();
  poller = null;
  assert.ok(Date.now() - started < 1000);
});

test('stop waits for the update that is being handled', async () => {
  fake.enqueueUpdate({ message: privateMessage({ updateId: 1, from: ALEX, text: '/start' }).message });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let finished = false;
  start(async () => {
    await gate;
    finished = true;
  });
  await until(() => fake.callsTo('getUpdates').length >= 1, 'poll');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const stopping = poller!.stop();
  poller = null;
  setTimeout(release, 30);
  await stopping;
  assert.equal(finished, true);
});

test('malformed entries in a batch are skipped without stopping the loop', async () => {
  fake.enqueueUpdate({ update_id: 200_001, message: 'garbage' });
  fake.enqueueUpdate({ update_id: 200_002, message: privateMessage({ updateId: 1, from: ALEX, text: '/start' }).message });
  const seen: TelegramUpdate[] = [];
  start(async (update) => void seen.push(update));
  await until(() => seen.length === 2, 'both updates');
  assert.deepEqual(seen[0], { update_id: 200_001 });
  assert.equal(seen[1]!.message?.text, '/start');
});
