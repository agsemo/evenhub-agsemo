import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ActionProposal } from '../../../contracts/agsemo.types.ts';
import { buildOutboxPayload, OutboxPayloadError, parseOutboxPayload, serializeOutboxPayload } from './outbox-payload.ts';

const proposal = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../fixtures/proposals/valid/notion-and-telegram.json', import.meta.url)), 'utf8'),
) as ActionProposal;

test('every step of a proposal round-trips through the stored payload', () => {
  for (const step of proposal.steps) {
    const built = buildOutboxPayload(step, proposal.resolvedTargets);
    const json = serializeOutboxPayload(built);
    assert.deepEqual(parseOutboxPayload(step.type, json), built);
  }
});

test('the Telegram payload carries the resolved destination and the exact previewed text', () => {
  const step = proposal.steps[1]!;
  const built = buildOutboxPayload(step, proposal.resolvedTargets);
  assert.deepEqual(built, {
    stepType: 'telegram.reply',
    request: {
      chatId: '-1001234567890',
      threadId: '77',
      replyToMessageId: '42',
      text: 'I will send the demo at 16:00.\n\nSent by the agsemo bot on approval of Demo Owner.',
    },
  });
  assert.equal(built.request.text, (step as { text: string }).text);
});

test('the Notion payload is the adapter request, due date included', () => {
  const built = buildOutboxPayload(proposal.steps[0]!, proposal.resolvedTargets);
  assert.deepEqual(built.request, {
    title: 'Send the Orion demo',
    due: { at: '2026-11-27T15:00:00.000Z', timezone: 'Europe/Berlin' },
    project: 'Orion',
    sourceUrl: 'https://t.me/c/1234567890/42',
    requestId: 'req_demo_0001',
  });
});

test('an unknown target, a purged payload and malformed JSON are refused', () => {
  assert.throws(() => buildOutboxPayload(proposal.steps[1]!, []), OutboxPayloadError);
  assert.throws(() => parseOutboxPayload('telegram.reply', null), /purged/);
  assert.throws(() => parseOutboxPayload('telegram.reply', '{nope'), OutboxPayloadError);
  assert.throws(() => parseOutboxPayload('telegram.reply', '[]'), OutboxPayloadError);
});

test('stored payloads must have exactly the request fields and valid ids', () => {
  const good = { chatId: '-100', threadId: null, replyToMessageId: null, text: 'hi' };
  assert.doesNotThrow(() => parseOutboxPayload('telegram.reply', JSON.stringify(good)));
  assert.throws(() => parseOutboxPayload('telegram.reply', JSON.stringify({ ...good, extra: 1 })), OutboxPayloadError);
  assert.throws(() => parseOutboxPayload('telegram.reply', JSON.stringify({ ...good, chatId: '007' })), OutboxPayloadError);
  assert.throws(() => parseOutboxPayload('telegram.reply', JSON.stringify({ ...good, text: '' })), OutboxPayloadError);
  assert.throws(() => parseOutboxPayload('notion.create_task', JSON.stringify(good)), OutboxPayloadError);
});
