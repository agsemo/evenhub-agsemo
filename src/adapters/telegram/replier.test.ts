import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import type { LogFields, Logger } from '../../agsemo/core/ports.ts';
import { startFakeBotApi } from './fake-server.ts';
import type { FakeBotApi } from './fake-server.ts';
import { createTelegramReplier } from './replier.ts';
import type { TelegramClientOptions } from './replier.ts';

const TOKEN = '7000000001:abcdefghijklmnopqrstuvwxyz012345';
const CHAT = '-1001234567890';
const TEXT = 'Done, I will send the Q4 numbers today.\n\n  Ünïcode ✓ 日本語 \u{1F680} <b>not html</b> *not markdown* _x_\n\nSent by the agsemo bot on Alex\'s approval.';

let fake: FakeBotApi;
before(async () => {
  fake = await startFakeBotApi({ token: TOKEN });
});
afterEach(() => fake.reset());
after(async () => {
  await fake.close();
});

function replier(overrides: Partial<TelegramClientOptions> = {}) {
  return createTelegramReplier({
    botToken: TOKEN,
    apiBaseUrl: fake.baseUrl,
    allowedChatId: CHAT,
    timeoutMs: 1000,
    ...overrides,
  });
}

const request = (overrides: Record<string, unknown> = {}) => ({
  chatId: CHAT,
  threadId: null as string | null,
  replyToMessageId: null as string | null,
  text: TEXT,
  ...overrides,
});

test('#15 AC2 the reply text is sent byte for byte with plain-text options only', async () => {
  const result = await replier().sendReply(request());
  assert.deepEqual(result, { status: 'SUCCEEDED', providerRef: '1001', errorCode: null });
  assert.equal(fake.calls.length, 1);
  const [call] = fake.calls;
  assert.equal(call!.method, 'sendMessage');
  assert.equal(call!.token, TOKEN);
  const body = call!.body!;
  assert.equal(body.text, TEXT);
  assert.deepEqual(Buffer.from(body.text as string, 'utf8'), Buffer.from(TEXT, 'utf8'));
  assert.equal(body.chat_id, -1001234567890);
  assert.deepEqual(Object.keys(body).sort(), ['chat_id', 'link_preview_options', 'text']);
  assert.equal('parse_mode' in body, false);
  assert.equal('entities' in body, false);
  assert.deepEqual(body.link_preview_options, { is_disabled: true });
});

test('thread id and reply parameters are sent when the target has them', async () => {
  const result = await replier().sendReply(request({ threadId: '7', replyToMessageId: '42' }));
  assert.equal(result.status, 'SUCCEEDED');
  const body = fake.calls[0]!.body!;
  assert.equal(body.message_thread_id, 7);
  assert.deepEqual(body.reply_parameters, { message_id: 42, allow_sending_without_reply: false });
  assert.equal(body.chat_id, -1001234567890);
});

test('a reply without a topic or a source message carries neither field', async () => {
  await replier().sendReply(request());
  const body = fake.calls[0]!.body!;
  assert.equal('message_thread_id' in body, false);
  assert.equal('reply_parameters' in body, false);
});

test('a message id above 2^31 is sent exactly', async () => {
  await replier().sendReply(request({ replyToMessageId: '2147483649' }));
  assert.match(fake.calls[0]!.rawBody, /"message_id":2147483649/);
});

test('the provider reference is the message_id of the sent message', async () => {
  const bot = createTelegramReplier({ botToken: TOKEN, apiBaseUrl: fake.baseUrl, allowedChatId: CHAT });
  const first = await bot.sendReply(request());
  const second = await bot.sendReply(request());
  assert.equal(first.providerRef, '1001');
  assert.equal(second.providerRef, '1002');
});

test('a chat that is not the allowed binding is refused before any network call', async () => {
  for (const chatId of ['-1009999999999', '5000000001', '-1001234567891']) {
    const result = await replier().sendReply(request({ chatId }));
    assert.deepEqual(result, { status: 'FAILED', providerRef: null, errorCode: 'TELEGRAM_TARGET_NOT_ALLOWED' });
  }
  assert.equal(fake.calls.length, 0);
});

test('without an allowed chat configured every group reply is refused', async () => {
  const result = await replier({ allowedChatId: null }).sendReply(request());
  assert.equal(result.status, 'FAILED');
  assert.equal(result.errorCode, 'TELEGRAM_TARGET_NOT_ALLOWED');
  assert.equal(fake.calls.length, 0);
});

test('when the allowed binding has a topic, other topics and no topic are refused', async () => {
  const bot = replier({ allowedThreadId: '7' });
  for (const threadId of [null, '8']) {
    const result = await bot.sendReply(request({ threadId }));
    assert.equal(result.errorCode, 'TELEGRAM_TARGET_NOT_ALLOWED');
  }
  assert.equal(fake.calls.length, 0);
  assert.equal((await bot.sendReply(request({ threadId: '7' }))).status, 'SUCCEEDED');
});

test('malformed requests fail locally without a network call', async () => {
  const bad = [
    request({ text: '' }),
    request({ text: '   ' }),
    request({ text: 'x'.repeat(4097) }),
    request({ threadId: '0' }),
    request({ threadId: '-3' }),
    request({ replyToMessageId: 'abc' }),
    request({ replyToMessageId: '00042' }),
  ];
  for (const candidate of bad) {
    const result = await replier().sendReply(candidate);
    assert.deepEqual(result, { status: 'FAILED', providerRef: null, errorCode: 'TELEGRAM_INVALID_REQUEST' });
  }
  const unsafe = createTelegramReplier({ botToken: TOKEN, apiBaseUrl: fake.baseUrl, allowedChatId: '-99999999999999999999' });
  assert.equal((await unsafe.sendReply(request({ chatId: '-99999999999999999999' }))).errorCode, 'TELEGRAM_INVALID_REQUEST');
  assert.equal(fake.calls.length, 0);
});

test('a text of exactly 4096 characters is sent', async () => {
  const result = await replier().sendReply(request({ text: 'a'.repeat(4096) }));
  assert.equal(result.status, 'SUCCEEDED');
});

test('deterministic 4xx answers map to FAILED with a stable code and one request', async () => {
  const cases: [number, string][] = [
    [400, 'TELEGRAM_BAD_REQUEST'],
    [401, 'TELEGRAM_UNAUTHORIZED'],
    [403, 'TELEGRAM_FORBIDDEN'],
    [404, 'TELEGRAM_NOT_FOUND'],
    [409, 'TELEGRAM_REJECTED'],
    [418, 'TELEGRAM_REJECTED'],
  ];
  for (const [status, errorCode] of cases) {
    fake.reset();
    fake.rejectNext(status, 'Bad Request: chat not found');
    const result = await replier().sendReply(request());
    assert.deepEqual(result, { status: 'FAILED', providerRef: null, errorCode }, String(status));
    assert.equal(fake.calls.length, 1, `no retry after ${status}`);
  }
});

test('a wrong bot token is a deterministic failure', async () => {
  const result = await replier({ botToken: '7000000001:wrongwrongwrongwrongwrongwrong1' }).sendReply(request());
  assert.deepEqual(result, { status: 'FAILED', providerRef: null, errorCode: 'TELEGRAM_UNAUTHORIZED' });
});

test('429 maps to FAILED because flood control means the message was not sent', async () => {
  fake.rateLimitNext(5);
  const result = await replier().sendReply(request());
  assert.deepEqual(result, { status: 'FAILED', providerRef: null, errorCode: 'TELEGRAM_RATE_LIMITED' });
  assert.equal(fake.calls.length, 1);
});

test('5xx after the request was sent maps to UNKNOWN and is not retried', async () => {
  for (const status of [500, 502, 503]) {
    fake.reset();
    fake.serverErrorNext(status);
    const result = await replier().sendReply(request());
    assert.deepEqual(result, { status: 'UNKNOWN', providerRef: null, errorCode: 'TELEGRAM_SERVER_ERROR' }, String(status));
    assert.equal(fake.calls.length, 1);
  }
});

test('a timeout after the request was sent maps to UNKNOWN', async () => {
  fake.hangNext();
  const started = Date.now();
  const result = await replier({ timeoutMs: 150 }).sendReply(request());
  assert.deepEqual(result, { status: 'UNKNOWN', providerRef: null, errorCode: 'TELEGRAM_TIMEOUT' });
  assert.ok(Date.now() - started < 2000);
  assert.equal(fake.calls.length, 1);
});

test('a dropped connection maps to UNKNOWN', async () => {
  fake.dropNext();
  const result = await replier().sendReply(request());
  assert.deepEqual(result, { status: 'UNKNOWN', providerRef: null, errorCode: 'TELEGRAM_NETWORK_ERROR' });
  assert.equal(fake.calls.length, 1);
});

test('a refused connection maps to UNKNOWN too', async () => {
  const result = await replier({ apiBaseUrl: 'http://127.0.0.1:9' }).sendReply(request());
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.errorCode, 'TELEGRAM_NETWORK_ERROR');
});

test('a 200 answer that is not a Bot API response maps to UNKNOWN', async () => {
  fake.script('sendMessage', { kind: 'garbage' });
  const result = await replier().sendReply(request());
  assert.deepEqual(result, { status: 'UNKNOWN', providerRef: null, errorCode: 'TELEGRAM_BAD_RESPONSE' });
});

test('a redirect is not followed', async () => {
  const redirecting = await new Promise<{ url: string; close(): Promise<void>; hits: number[] }>((resolve) => {
    const hits: number[] = [];
    import('node:http').then(({ createServer }) => {
      const server = createServer((req, res) => {
        hits.push(1);
        res.writeHead(307, { Location: `${fake.baseUrl}${req.url}` });
        res.end();
      });
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as { port: number };
        resolve({ url: `http://127.0.0.1:${port}`, hits, close: () => new Promise((done) => server.close(() => done())) });
      });
    });
  });
  try {
    const result = await replier({ apiBaseUrl: redirecting.url }).sendReply(request());
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(fake.calls.length, 0);
  } finally {
    await redirecting.close();
  }
});

test('logs never contain the token or the message text', async () => {
  const lines: string[] = [];
  const record = (event: string, fields?: LogFields) => void lines.push(JSON.stringify({ event, fields }));
  const logger: Logger = { debug: record, info: record, warn: record, error: record };
  fake.rejectNext(400, `Bad Request: can't parse ${TEXT}`);
  await replier({ logger }).sendReply(request());
  await replier({ logger }).sendReply(request({ chatId: '-1009999999999' }));
  fake.rateLimitNext();
  await replier({ logger }).sendReply(request());
  assert.ok(lines.length >= 3);
  const all = lines.join('\n');
  assert.equal(all.includes(TOKEN), false);
  assert.equal(all.includes('abcdefghijklmnopqrstuvwxyz012345'), false);
  assert.equal(all.includes('Q4 numbers'), false);
});

test('a private message goes to a user chat with an inline callback button', async () => {
  const bot = replier();
  const result = await bot.sendPrivateMessage!({
    chatId: '5000000001',
    text: 'Notice',
    inlineButtons: [[{ text: 'I agree', callbackData: 'consent:agree' }]],
  });
  assert.equal(result.status, 'SUCCEEDED');
  const body = fake.calls[0]!.body!;
  assert.equal(body.chat_id, 5000000001);
  assert.equal('parse_mode' in body, false);
  assert.deepEqual(body.reply_markup, { inline_keyboard: [[{ text: 'I agree', callback_data: 'consent:agree' }]] });
});

test('a private message refuses group chats and bad buttons before any network call', async () => {
  const bot = replier();
  assert.equal((await bot.sendPrivateMessage!({ chatId: CHAT, text: 'x' })).errorCode, 'TELEGRAM_INVALID_REQUEST');
  assert.equal((await bot.sendPrivateMessage!({ chatId: '5000000001', text: '' })).errorCode, 'TELEGRAM_INVALID_REQUEST');
  const tooLong = [[{ text: 'ok', callbackData: 'x'.repeat(65) }]];
  assert.equal((await bot.sendPrivateMessage!({ chatId: '5000000001', text: 'x', inlineButtons: tooLong })).errorCode, 'TELEGRAM_INVALID_REQUEST');
  assert.equal(fake.calls.length, 0);
});

test('a private message maps errors like a group reply', async () => {
  const bot = replier({ timeoutMs: 100 });
  fake.rejectNext(403, 'Forbidden: bot was blocked by the user');
  assert.equal((await bot.sendPrivateMessage!({ chatId: '5000000001', text: 'x' })).errorCode, 'TELEGRAM_FORBIDDEN');
  fake.hangNext();
  assert.equal((await bot.sendPrivateMessage!({ chatId: '5000000001', text: 'x' })).errorCode, 'TELEGRAM_TIMEOUT');
});

test('answerCallbackQuery acknowledges a pressed button', async () => {
  const result = await replier().answerCallbackQuery!({ callbackQueryId: 'cbq-1', text: 'Consent recorded' });
  assert.equal(result.status, 'SUCCEEDED');
  assert.deepEqual(fake.calls[0]!.body, { callback_query_id: 'cbq-1', text: 'Consent recorded' });
  assert.equal((await replier().answerCallbackQuery!({ callbackQueryId: '' })).errorCode, 'TELEGRAM_INVALID_REQUEST');
});
