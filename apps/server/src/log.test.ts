import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestClock } from '../../../src/agsemo/core/clock.ts';
import { createLogger, redact } from './log.ts';

function capture(level: 'debug' | 'info' | 'warn' | 'error' = 'info') {
  const lines: string[] = [];
  const logger = createLogger({ level, clock: createTestClock(), write: (line) => lines.push(line) });
  return { lines, logger };
}

test('log lines are single-line JSON with time, level and event', () => {
  const { lines, logger } = capture();
  logger.info('proposal.confirmed', { proposalId: 'prop_1', revision: 2 });
  const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.deepEqual(entry, { time: '2026-11-25T10:00:00.000Z', level: 'info', event: 'proposal.confirmed', proposalId: 'prop_1', revision: 2 });
});

test('message text, audio, tokens, prompts and secrets are redacted', () => {
  const { lines, logger } = capture();
  const botToken = '7000000001:abcdefghijklmnopqrstuvwxyz012345';
  logger.info('x', {
    text: 'private message body',
    summary: 'private summary',
    title: 'private task title',
    transcript: 'spoken words',
    audioBase64: 'AAAA',
    audio: new Uint8Array(10),
    prompt: 'system prompt',
    token: 'device-token',
    pollSecret: 'poll',
    authorization: 'Bearer abc.def',
    notionToken: 'ntn_x',
    nested: { webhookSecret: 'w', text: 'again', keep: 'visible' },
    note: `failed calling https://api.telegram.org/bot${botToken}/sendMessage with Bearer abc123`,
    errorCode: 'TELEGRAM_TIMEOUT',
    chatId: '-1001234567890',
  });
  const line = lines[0]!;
  for (const leaked of ['private message body', 'private summary', 'private task title', 'spoken words', 'AAAA', 'system prompt', 'device-token', 'poll"', 'abc.def', 'ntn_x', 'again', botToken, 'abc123']) {
    assert.ok(!line.includes(leaked), `leaked ${leaked}: ${line}`);
  }
  const entry = JSON.parse(line) as { nested: { keep: string }; errorCode: string; chatId: string };
  assert.equal(entry.nested.keep, 'visible');
  assert.equal(entry.errorCode, 'TELEGRAM_TIMEOUT');
  assert.equal(entry.chatId, '-1001234567890');
});

test('errors are logged by name and scrubbed message only', () => {
  const out = redact(new Error('bad Bearer topsecret')) as { name: string; message: string };
  assert.equal(out.name, 'Error');
  assert.ok(!out.message.includes('topsecret'));
});

test('levels below the threshold are dropped, long strings and deep trees are bounded', () => {
  const { lines, logger } = capture('warn');
  logger.info('a');
  logger.warn('b', { long: 'x'.repeat(5000), deep: { a: { b: { c: { d: { e: { f: 1 } } } } } } });
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.length < 1000);
});

test('content-bearing keys are redacted by substring, so planned field names cannot leak', () => {
  const { lines, logger } = capture();
  logger.info('x', {
    replyText: 'secret reply',
    userIntent: 'secret intent',
    payloadJson: '{"text":"hello private"}',
    payload: { replyText: 'abc' },
    snapshotJson: '{"title":"private"}',
    evidence: [{ authorLabel: 'Bob', text: 'private evidence' }],
    transcriptText: 'spoken',
    clarifyingQuestion: 'which Bob?',
    notion: 'ntn_abcdefghijklmnopqrstuvwxyz0123456789ABCDEF',
    note: 'failed with secret_abcdefghijklmnopqrstuvwxyz and sk-ant-abcdefghijklmnop12345',
    pairingCode: 'ABCD2345',
    nonce: 'n-1',
    at: new Date('2026-11-25T10:00:00.000Z'),
    textPurged: 3,
    replyToMessageId: '42',
    ok: true,
  });
  const line = lines[0]!;
  for (const leaked of ['secret reply', 'secret intent', 'hello private', 'abc"', 'private', 'Bob', 'spoken', 'which Bob', 'ntn_abcdef', 'secret_abcdef', 'sk-ant-abcdef', 'ABCD2345', 'n-1']) {
    assert.ok(!line.includes(leaked), `leaked ${leaked}: ${line}`);
  }
  const entry = JSON.parse(line) as Record<string, unknown>;
  assert.equal(entry.at, '2026-11-25T10:00:00.000Z');
  assert.equal(entry.textPurged, 3, 'a count under a content-like key is not content');
  assert.equal(entry.ok, true);
});
