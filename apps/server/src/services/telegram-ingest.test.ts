import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  callbackQuery,
  groupMessage,
  loadTelegramFixture,
  myChatMember,
  privateMessage,
} from '../../../../src/adapters/telegram/builders.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import type { TelegramUpdate } from '../../../../contracts/api.types.ts';
import { BOT_USERNAME, GROUP_CHAT_ID, OWNER_TELEGRAM_ID, WEBHOOK_SECRET, createIngestHarness } from './telegram-ingest.harness.ts';
import { CONSENT_CALLBACK_DATA } from './telegram-ingest.ts';

const asUpdate = (raw: unknown) => raw as TelegramUpdate;
const ALEX = { id: Number(OWNER_TELEGRAM_ID), firstName: 'Alex', username: 'alex_example' };
const CHAT = Number(GROUP_CHAT_ID);

function handoff(updateId: number, overrides: Record<string, unknown> = {}) {
  return asUpdate(
    groupMessage({
      updateId,
      chatId: CHAT,
      messageId: 42,
      from: ALEX,
      text: `/handoff@${BOT_USERNAME} Please send the Q4 numbers to Sam by Friday`,
      ...overrides,
    }),
  );
}

test('P0-03 a repeated update_id yields one WorkItem', async () => {
  const h = createIngestHarness();
  const update = asUpdate(loadTelegramFixture('handoff-supergroup'));
  const first = await h.ingest.ingest(update);
  const second = await h.ingest.ingest(update);
  const third = await h.ingest.ingest(structuredClone(update));
  assert.equal(first.outcome, 'STORED');
  assert.ok(first.workItemId);
  assert.deepEqual(second, { outcome: 'DUPLICATE', workItemId: first.workItemId });
  assert.deepEqual(third, { outcome: 'DUPLICATE', workItemId: first.workItemId });
  assert.equal(h.workItemCount(), 1);
  assert.equal(h.services.workItems.created.length, 1);
  assert.equal(h.rows().length, 1);
});

test('a handoff fills every SourceEvent field and links the stored update', async () => {
  const h = createIngestHarness();
  const result = await h.ingest.ingest(asUpdate(loadTelegramFixture('handoff-supergroup')));
  assert.equal(result.outcome, 'STORED');
  const [created] = h.services.workItems.created;
  assert.equal(created!.ownerId, h.owner.id);
  assert.equal(created!.dueAt, null);
  assert.deepEqual(created!.event, {
    source: 'telegram',
    externalId: '-1001234567890:42',
    revision: 1,
    authorId: '5000000001',
    authorLabel: 'Alex',
    sourceLabel: 'Project group',
    sourceUrl: 'https://t.me/c/1234567890/42',
    allowedScope: { chatId: '-1001234567890', threadId: null },
    occurredAt: '2026-11-25T09:46:40.000Z',
    text: 'Please send the Q4 numbers to Sam by Friday',
  });
  assert.equal(created!.targets.length, 1);
  assert.deepEqual({ ...created!.targets[0]!, targetRef: 'x' }, {
    targetRef: 'x',
    kind: 'telegram_chat',
    chatId: '-1001234567890',
    threadId: null,
    replyToMessageId: '42',
    label: 'Project group',
  });
  assert.match(created!.targets[0]!.targetRef, /^[A-Za-z0-9_-]{1,64}$/);
  const [row] = h.rows();
  assert.equal(row!.status, 'PROCESSED');
  assert.equal(created!.inboxUpdateId, row!.id);
  assert.equal(row!.text, 'Please send the Q4 numbers to Sam by Friday');
});

test('a handoff in a forum topic keeps the topic in scope, link and reply target', async () => {
  const h = createIngestHarness();
  await h.ingest.ingest(asUpdate(loadTelegramFixture('handoff-topic')));
  const [created] = h.services.workItems.created;
  assert.deepEqual(created!.event.allowedScope, { chatId: '-1001234567890', threadId: '7' });
  assert.equal(created!.event.sourceUrl, 'https://t.me/c/1234567890/7/77');
  assert.equal(created!.event.externalId, '-1001234567890:77');
  assert.equal(created!.targets[0]!.threadId, '7');
  assert.equal(created!.targets[0]!.replyToMessageId, '77');
  assert.equal(h.rows()[0]!.thread_id, '7');
});

test('a binding for one topic accepts that topic only', async () => {
  const h = createIngestHarness({ binding: { chatId: GROUP_CHAT_ID, threadId: '7' } });
  assert.equal((await h.ingest.ingest(handoff(1, { topicId: 7 }))).outcome, 'STORED');
  assert.equal((await h.ingest.ingest(handoff(2, { messageId: 43, topicId: 8 }))).outcome, 'IGNORED');
  assert.equal((await h.ingest.ingest(handoff(3, { messageId: 44 }))).outcome, 'IGNORED');
  // A reply thread of an ordinary group carries a thread id but is not a topic.
  assert.equal((await h.ingest.ingest(handoff(4, { messageId: 45, replyThreadId: 7 }))).outcome, 'IGNORED');
  assert.equal(h.workItemCount(), 1);
});

test('P0-02 a handoff from a group that is not allowed stores no text and creates nothing', async () => {
  const h = createIngestHarness();
  const result = await h.ingest.ingest(asUpdate(loadTelegramFixture('handoff-other-group')));
  assert.deepEqual(result, { outcome: 'IGNORED', workItemId: null });
  assert.equal(h.workItemCount(), 0);
  assert.equal(h.services.workItems.created.length, 0);
  assert.deepEqual(h.rows().map((row) => [row.status, row.text]), [['IGNORED', null]]);
  assert.equal(h.replier.privateMessages.length, 0);
});

test('P0-02 a handoff from an author without consent stores no text and creates nothing', async () => {
  const h = createIngestHarness({ authorConsents: false });
  const result = await h.ingest.ingest(handoff(1));
  assert.deepEqual(result, { outcome: 'IGNORED', workItemId: null });
  assert.equal(h.services.workItems.created.length, 0);
  assert.deepEqual(h.rows().map((row) => [row.status, row.text]), [['IGNORED', null]]);
  // Neither the author id nor the message id of a member who never agreed is kept.
  assert.deepEqual(h.rows().map((row) => [row.author_id, row.message_id]), [[null, null]]);
  // A consenting teammate is accepted in the same group.
  h.services.consent.grant('5000000002');
  const teammate = await h.ingest.ingest(handoff(2, { messageId: 50, from: { id: 5000000002, firstName: 'Sam' } }));
  assert.equal(teammate.outcome, 'STORED');
  assert.equal(h.services.workItems.created[0]!.event.authorLabel, 'Sam');
});

test('P0-02 consent revoked after pairing stops handoffs', async () => {
  const h = createIngestHarness();
  assert.equal((await h.ingest.ingest(handoff(1))).outcome, 'STORED');
  h.services.consent.revoke(OWNER_TELEGRAM_ID);
  assert.equal((await h.ingest.ingest(handoff(2, { messageId: 43 }))).outcome, 'IGNORED');
  assert.equal(h.workItemCount(), 1);
});

test('a chat without a binding has no owner and stores no text', async () => {
  const h = createIngestHarness({ binding: null });
  assert.equal((await h.ingest.ingest(handoff(1))).outcome, 'IGNORED');
  assert.deepEqual(h.rows().map((row) => row.text), [null]);
});

test('the configured allowed chat is enforced on top of the binding', async () => {
  const h = createIngestHarness({ env: { TELEGRAM_ALLOWED_CHAT_ID: '-1005555555555' } });
  assert.equal((await h.ingest.ingest(handoff(1))).outcome, 'IGNORED');
  const topics = createIngestHarness({ env: { TELEGRAM_ALLOWED_CHAT_ID: GROUP_CHAT_ID, TELEGRAM_ALLOWED_THREAD_ID: '7' } });
  assert.equal((await topics.ingest.ingest(handoff(1))).outcome, 'IGNORED');
  assert.equal((await topics.ingest.ingest(handoff(2, { messageId: 43, topicId: 7 }))).outcome, 'STORED');
});

test('only a handoff addressed to this bot is accepted', async () => {
  const h = createIngestHarness();
  const texts = [
    '/handoff Please do the thing',
    '/handoff@some_other_bot Please do the thing',
    `/handoff@${BOT_USERNAME}`,
    `/handoff@${BOT_USERNAME}   `,
    `Please /handoff@${BOT_USERNAME} do the thing`,
    `/start@${BOT_USERNAME} hello`,
    'just a message',
  ];
  for (const [index, text] of texts.entries()) {
    const result = await h.ingest.ingest(handoff(index + 1, { messageId: 100 + index, text }));
    assert.equal(result.outcome, 'IGNORED', text);
  }
  assert.equal(h.workItemCount(), 0);
  assert.ok(h.rows().every((row) => row.text === null));
  // The bot name is not case sensitive.
  const upper = await h.ingest.ingest(handoff(50, { messageId: 200, text: `/handoff@${BOT_USERNAME.toUpperCase()} Hello there` }));
  assert.equal(upper.outcome, 'STORED');
});

test('without a configured bot username no handoff can be verified as addressed to the bot', async () => {
  const h = createIngestHarness({ env: { TELEGRAM_BOT_USERNAME: '' } });
  assert.equal((await h.ingest.ingest(handoff(1))).outcome, 'IGNORED');
});

test('a message from a bot or without an author is ignored', async () => {
  const h = createIngestHarness();
  const fromBot = handoff(1, { from: { ...ALEX, isBot: true } });
  const anonymous = handoff(2, { messageId: 43 });
  delete (anonymous.message as unknown as Record<string, unknown>).from;
  assert.equal((await h.ingest.ingest(fromBot)).outcome, 'IGNORED');
  assert.equal((await h.ingest.ingest(anonymous)).outcome, 'IGNORED');
  assert.equal(h.workItemCount(), 0);
});

test('identifiers above 2^31 and near 2^52 are stored as exact decimal strings', async () => {
  const h = createIngestHarness({ binding: { chatId: '-4503599627370495', threadId: null } });
  h.services.consent.grant('4503599627370495');
  const result = await h.ingest.ingest(asUpdate(loadTelegramFixture('handoff-large-ids')));
  assert.equal(result.outcome, 'STORED');
  const [row] = h.rows();
  assert.equal(row!.update_id, '4503599627370495');
  assert.equal(row!.chat_id, '-4503599627370495');
  assert.equal(row!.message_id, '2147483649');
  assert.equal(row!.author_id, '4503599627370495');
  const [created] = h.services.workItems.created;
  assert.equal(created!.event.externalId, '-4503599627370495:2147483649');
  assert.equal(created!.event.authorId, '4503599627370495');
  assert.equal(created!.event.sourceUrl, null);
  const stored = h.db.prepare('SELECT chat_id, author_id, source_external_id FROM work_items').get() as Record<string, string>;
  assert.deepEqual({ ...stored }, {
    chat_id: '-4503599627370495',
    author_id: '4503599627370495',
    source_external_id: '-4503599627370495:2147483649',
  });
  const ids = h.rows().concat();
  assert.equal(typeof ids[0]!.update_id, 'string');
});

const EDITED_TEXT = 'Please send the Q4 numbers to Sam by Monday';

test('an edit of a handoff invalidates the source with a growing revision and creates nothing', async () => {
  const h = createIngestHarness();
  h.services.workItems.invalidated = 1;
  await h.ingest.ingest(handoff(1));
  const edit = asUpdate(loadTelegramFixture('handoff-edited'));
  const first = await h.ingest.ingest(edit);
  const second = await h.ingest.ingest({ ...edit, update_id: edit.update_id + 1 });
  assert.equal(first.outcome, 'STORED');
  assert.equal(second.outcome, 'STORED');
  assert.deepEqual(h.services.workItems.invalidations, [
    { source: 'telegram', externalId: '-1001234567890:42', revision: 2, text: EDITED_TEXT, authorLabel: 'Alex' },
    { source: 'telegram', externalId: '-1001234567890:42', revision: 3, text: EDITED_TEXT, authorLabel: 'Alex' },
  ]);
  assert.equal(h.workItemCount(), 1);
  assert.ok(h.rows().filter((row) => row.update_type === 'edited_message').every((row) => row.text === null));
});

test('an edit that is no longer a handoff for this bot supplies no text', async () => {
  const h = createIngestHarness();
  await h.ingest.ingest(handoff(1));
  const edit = (updateId: number, text: string) => asUpdate(groupMessage({ updateId, chatId: CHAT, messageId: 42, from: ALEX, text, edited: true }));
  await h.ingest.ingest(edit(2, 'just chatting now'));
  await h.ingest.ingest(edit(3, `/handoff@${BOT_USERNAME}`));
  await h.ingest.ingest(edit(4, `/handoff@other_bot Something`));
  assert.deepEqual(
    h.services.workItems.invalidations.map((entry) => 'text' in entry),
    [false, false, false],
  );
});

test('an edit from outside the allowed scope or without consent touches nothing', async () => {
  const h = createIngestHarness({ authorConsents: false });
  await h.ingest.ingest(asUpdate(loadTelegramFixture('handoff-edited')));
  const other = createIngestHarness();
  await other.ingest.ingest(handoff(1, { chatId: -1009876543210, edited: true }));
  assert.equal(h.services.workItems.invalidations.length, 0);
  assert.equal(other.services.workItems.invalidations.length, 0);
});

test('/start asks for consent with a button and does not grant anything itself', async () => {
  const h = createIngestHarness({ authorConsents: false });
  const result = await h.ingest.ingest(asUpdate(loadTelegramFixture('start-private')));
  assert.equal(result.outcome, 'STORED');
  assert.equal(h.services.consent.grants.length, 0);
  assert.deepEqual(h.replier.privateMessages, [
    {
      chatId: OWNER_TELEGRAM_ID,
      text: 'Synthetic consent notice.',
      inlineButtons: [[{ text: 'I agree', callbackData: CONSENT_CALLBACK_DATA }]],
    },
  ]);
});

test('/start from a user who already agreed does not show the notice again', async () => {
  const h = createIngestHarness();
  await h.ingest.ingest(asUpdate(loadTelegramFixture('start-private')));
  assert.equal(h.replier.privateMessages.length, 1);
  assert.equal(h.replier.privateMessages[0]!.inlineButtons, undefined);
  assert.match(h.replier.privateMessages[0]!.text, /already recorded/);
});

test('the consent button grants consent from the private chat only', async () => {
  const h = createIngestHarness({ authorConsents: false });
  const result = await h.ingest.ingest(asUpdate(loadTelegramFixture('consent-callback')));
  assert.equal(result.outcome, 'STORED');
  assert.deepEqual(h.services.consent.grants, [OWNER_TELEGRAM_ID]);
  assert.equal(h.replier.answers.length, 1);
  assert.equal(h.replier.answers[0]!.callbackQueryId, 'cbq-900020');
  assert.equal(h.replier.privateMessages.length, 1);
  assert.match(h.replier.privateMessages[0]!.text, /\/pair/);
});

test('the consent button pressed in a group, by someone else or with other data grants nothing', async () => {
  const h = createIngestHarness({ authorConsents: false });
  const inGroup = callbackQuery({ updateId: 1, from: ALEX, data: CONSENT_CALLBACK_DATA, chat: { id: CHAT, type: 'supergroup' } });
  const otherChat = callbackQuery({ updateId: 2, from: ALEX, data: CONSENT_CALLBACK_DATA, chat: { id: 5000000009, type: 'private' } });
  const otherData = callbackQuery({ updateId: 3, from: ALEX, data: 'consent:other' });
  const noMessage = callbackQuery({ updateId: 4, from: ALEX, data: CONSENT_CALLBACK_DATA });
  delete (noMessage.callback_query as Record<string, unknown>).message;
  for (const raw of [inGroup, otherChat, otherData, noMessage]) {
    assert.equal((await h.ingest.ingest(asUpdate(raw))).outcome, 'IGNORED');
  }
  assert.equal(h.services.consent.grants.length, 0);
  assert.equal(h.replier.answers.length, 4);
  assert.equal(h.replier.privateMessages.length, 0);
});

test('/pair passes the code to the pairing service and answers by reason', async () => {
  const h = createIngestHarness();
  const cases: [Parameters<typeof Object>[0], RegExp][] = [
    [{ ok: true, principalId: 'prn_x' }, /Paired/],
    [{ ok: false, reason: 'NO_CONSENT' }, /\/start/],
    [{ ok: false, reason: 'CODE_INVALID' }, /not valid/],
    [{ ok: false, reason: 'CODE_EXPIRED' }, /expired/],
    [{ ok: false, reason: 'RATE_LIMITED' }, /Too many/],
  ];
  for (const [index, [result, pattern]] of cases.entries()) {
    h.services.pairing.result = result as typeof h.services.pairing.result;
    await h.ingest.ingest(asUpdate(privateMessage({ updateId: 10 + index, from: ALEX, text: '/pair ABCD2345 extra words' })));
    assert.match(h.replier.privateMessages[index]!.text, pattern);
    assert.equal(h.replier.privateMessages[index]!.text.includes('ABCD2345'), false);
  }
  assert.equal(h.services.pairing.calls.length, 5);
  assert.deepEqual(h.services.pairing.calls[0], { telegramUserId: OWNER_TELEGRAM_ID, displayName: 'Alex', code: 'ABCD2345' });
  assert.ok(h.rows().every((row) => row.text === null), 'a pairing code is never stored');
});

test('/pair says when the allowed group was not bound to this account', async () => {
  const h = createIngestHarness();
  h.services.pairing.result = { ok: true, principalId: 'prn_x', chatBound: false };
  await h.ingest.ingest(asUpdate(privateMessage({ updateId: 1, from: ALEX, text: '/pair ABCD2345' })));
  assert.match(h.replier.privateMessages[0]!.text, /not linked to you/);
  h.services.pairing.result = { ok: true, principalId: 'prn_x', chatBound: true };
  await h.ingest.ingest(asUpdate(privateMessage({ updateId: 2, from: ALEX, text: '/pair ABCD2345' })));
  assert.doesNotMatch(h.replier.privateMessages[1]!.text, /not linked/);
});

test('/pair without a code explains the usage and does not count as an attempt', async () => {
  const h = createIngestHarness();
  await h.ingest.ingest(asUpdate(privateMessage({ updateId: 1, from: ALEX, text: '/pair' })));
  assert.equal(h.services.pairing.calls.length, 0);
  assert.match(h.replier.privateMessages[0]!.text, /Send \/pair followed by the code/);
});

test('/inbox tells an unpaired user to pair and lists open items of a paired one', async () => {
  const h = createIngestHarness();
  const stranger = { id: 5000000077, firstName: 'Kim' };
  await h.ingest.ingest(asUpdate(privateMessage({ updateId: 1, from: stranger, text: '/inbox' })));
  assert.match(h.replier.privateMessages[0]!.text, /not paired/);

  await h.ingest.ingest(asUpdate(loadTelegramFixture('inbox-private')));
  assert.match(h.replier.privateMessages[1]!.text, /inbox is empty/);

  const item = (id: string, summary: string, status: 'OPEN' | 'CLOSED') => ({
    id,
    summary,
    sourceLabel: 'Project group',
    dueAt: null,
    timezone: 'UTC',
    receivedAt: '2026-11-25T10:00:00.000Z',
    status,
    activeProposalId: null,
  });
  h.services.workItems.inbox = [item('a', 'Send the Q4 numbers', 'OPEN'), item('b', 'Old thing', 'CLOSED'), item('c', 'x'.repeat(200), 'OPEN')];
  await h.ingest.ingest(asUpdate(privateMessage({ updateId: 3, from: ALEX, text: '/inbox' })));
  const lines = h.replier.privateMessages[2]!.text.split('\n');
  assert.equal(lines[0], 'Open items: 2');
  assert.equal(lines[1], '1. Send the Q4 numbers (Project group)');
  assert.ok(lines[2]!.length < 140);
  assert.equal(lines.length, 3);
});

test('/forget calls the privacy service and confirms', async () => {
  const h = createIngestHarness();
  await h.ingest.ingest(asUpdate(loadTelegramFixture('forget-private')));
  assert.deepEqual(h.services.privacy.forgotten, [OWNER_TELEGRAM_ID]);
  assert.match(h.replier.privateMessages[0]!.text, /deleted/);
});

test('private commands are only handled in the private chat of their sender', async () => {
  const h = createIngestHarness();
  const groupForget = groupMessage({ updateId: 1, chatId: CHAT, from: ALEX, text: `/forget@${BOT_USERNAME}` });
  const otherBot = privateMessage({ updateId: 2, from: ALEX, text: '/forget@some_other_bot' });
  const plain = privateMessage({ updateId: 3, from: ALEX, text: 'hello there' });
  for (const raw of [groupForget, otherBot, plain]) assert.equal((await h.ingest.ingest(asUpdate(raw))).outcome, 'IGNORED');
  assert.equal(h.services.privacy.forgotten.length, 0);
  assert.equal(h.replier.privateMessages.length, 0);
});

test('an unknown command in the private chat gets the help line', async () => {
  const h = createIngestHarness();
  await h.ingest.ingest(asUpdate(privateMessage({ updateId: 1, from: ALEX, text: '/frobnicate' })));
  assert.match(h.replier.privateMessages[0]!.text, /Commands:/);
});

test('my_chat_member and unsupported updates are stored without text and acted on by nothing', async () => {
  const h = createIngestHarness();
  const member = await h.ingest.ingest(asUpdate(myChatMember({ updateId: 1, chatId: CHAT, from: ALEX })));
  const poll = await h.ingest.ingest(asUpdate(loadTelegramFixture('unsupported-poll')));
  assert.equal(member.outcome, 'IGNORED');
  assert.equal(poll.outcome, 'IGNORED');
  assert.deepEqual(h.rows().map((row) => [row.update_type, row.status, row.text]), [
    ['my_chat_member', 'IGNORED', null],
    ['unsupported', 'IGNORED', null],
  ]);
  assert.equal(h.workItemCount(), 0);
});

test('a refusal by the work item service ends the update without text or item and is not retried', async () => {
  const h = createIngestHarness();
  h.services.workItems.failWith = new ApiError('VALIDATION_FAILED', 'summary is empty');
  const result = await h.ingest.ingest(handoff(1));
  assert.deepEqual(result, { outcome: 'IGNORED', workItemId: null });
  assert.deepEqual(h.rows().map((row) => [row.status, row.text]), [['REJECTED', null]]);
  // The same update again is a duplicate, not a second attempt.
  h.services.workItems.failWith = null;
  assert.equal((await h.ingest.ingest(handoff(1))).outcome, 'DUPLICATE');
  assert.equal(h.workItemCount(), 0);
});

test('an unexpected failure rolls the stored update back so Telegram can deliver it again', async () => {
  const h = createIngestHarness();
  h.services.workItems.failWith = new Error('disk I/O error');
  await assert.rejects(() => h.ingest.ingest(handoff(1)), /disk I\/O error/);
  assert.equal(h.rows().length, 0);
  h.services.workItems.failWith = null;
  assert.equal((await h.ingest.ingest(handoff(1))).outcome, 'STORED');
  assert.equal(h.workItemCount(), 1);
});

test('a failing bot reply does not fail the update', async () => {
  const h = createIngestHarness();
  h.replier.sendPrivateMessage = async () => {
    throw new Error('network down');
  };
  const result = await h.ingest.ingest(asUpdate(loadTelegramFixture('start-private')));
  assert.equal(result.outcome, 'STORED');
  const failing = createIngestHarness();
  failing.replier.sendPrivateMessage = async () => ({ status: 'UNKNOWN', providerRef: null, errorCode: 'TELEGRAM_TIMEOUT' });
  assert.equal((await failing.ingest.ingest(asUpdate(loadTelegramFixture('start-private')))).outcome, 'STORED');
});

test('without Telegram private replies configured the commands still run', async () => {
  const h = createIngestHarness();
  delete h.replier.sendPrivateMessage;
  delete h.replier.answerCallbackQuery;
  assert.equal((await h.ingest.ingest(asUpdate(loadTelegramFixture('forget-private')))).outcome, 'STORED');
  assert.deepEqual(h.services.privacy.forgotten, [OWNER_TELEGRAM_ID]);
});

test('an update without a valid update_id is refused', async () => {
  const h = createIngestHarness();
  await assert.rejects(
    () => h.ingest.ingest({} as TelegramUpdate),
    (error: unknown) => error instanceof ApiError && error.code === 'BAD_REQUEST',
  );
});

test('the webhook secret is compared exactly', () => {
  const h = createIngestHarness();
  assert.equal(h.ingest.verifyWebhookSecret(WEBHOOK_SECRET), true);
  for (const header of [undefined, '', 'wrong', WEBHOOK_SECRET.slice(1), `${WEBHOOK_SECRET}x`, WEBHOOK_SECRET.toUpperCase()]) {
    assert.equal(h.ingest.verifyWebhookSecret(header), false, String(header));
  }
  const noSecret = createIngestHarness({ env: { TELEGRAM_MODE: 'off', TELEGRAM_WEBHOOK_SECRET: '' } });
  assert.equal(noSecret.ingest.verifyWebhookSecret(''), false);
  assert.equal(noSecret.ingest.verifyWebhookSecret('anything'), false);
});

test('P0-02 a forwarded handoff is not the forwarder handoff: nothing is stored and nothing is created', async () => {
  const h = createIngestHarness();
  h.services.workItems.invalidated = 1;
  const forwarded = await h.ingest.ingest(asUpdate(loadTelegramFixture('handoff-forwarded')));
  assert.deepEqual(forwarded, { outcome: 'IGNORED', workItemId: null });
  assert.equal(h.workItemCount(), 0);
  assert.equal(h.services.workItems.created.length, 0);
  // An edit of a forwarded message is no source change either.
  await h.ingest.ingest(handoff(1));
  const edited = await h.ingest.ingest(asUpdate(loadTelegramFixture('handoff-forwarded-edited')));
  assert.equal(edited.outcome, 'IGNORED');
  assert.deepEqual(h.services.workItems.invalidations, []);
  assert.deepEqual(h.rows().map((row) => [row.update_type, row.status, row.text]), [
    ['message', 'IGNORED', null],
    ['message', 'PROCESSED', 'Please send the Q4 numbers to Sam by Friday'],
    ['edited_message', 'IGNORED', null],
  ]);
});

test('a binding whose principal no longer exists stores no text and creates nothing', async () => {
  const h = createIngestHarness();
  h.services.directory.paired.delete(OWNER_TELEGRAM_ID);
  assert.equal((await h.ingest.ingest(handoff(1))).outcome, 'IGNORED');
  assert.equal(h.services.workItems.created.length, 0);
  assert.deepEqual(h.rows().map((row) => row.text), [null]);
});

test('a private chat command whose chat is not the sender own chat is ignored', async () => {
  const h = createIngestHarness();
  const mismatched = privateMessage({ updateId: 1, from: ALEX, text: '/forget' }) as { message: { chat: { id: number } } };
  mismatched.message.chat.id = 5000000999;
  assert.equal((await h.ingest.ingest(asUpdate(mismatched))).outcome, 'IGNORED');
  assert.equal(h.services.privacy.forgotten.length, 0);
  assert.equal(h.replier.privateMessages.length, 0);
});

test('the edit revision follows the revision of the item, also after old update rows are gone', async () => {
  const h = createIngestHarness();
  await h.ingest.ingest(handoff(1));
  const edit = (updateId: number) => asUpdate(groupMessage({ updateId, chatId: CHAT, messageId: 42, from: ALEX, text: `/handoff@${BOT_USERNAME} Changed`, edited: true }));
  await h.ingest.ingest(edit(2));
  h.db.prepare("DELETE FROM inbox_updates WHERE update_type = 'edited_message'").run();
  await h.ingest.ingest(edit(3));
  await h.ingest.ingest(edit(4));
  assert.deepEqual(h.services.workItems.invalidations.map((entry) => entry.revision), [2, 3, 4]);
});

test('bot replies run after the update is stored, so a slow Bot API does not delay the result', async () => {
  const h = createIngestHarness({ authorConsents: false });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  h.replier.sendPrivateMessage = async (message) => {
    await gate;
    h.replier.privateMessages.push(message);
    return { status: 'SUCCEEDED', providerRef: '1', errorCode: null };
  };
  const result = await h.raw.ingest(asUpdate(loadTelegramFixture('start-private')));
  assert.equal(result.outcome, 'STORED');
  assert.equal(h.rows()[0]!.status, 'PROCESSED');
  assert.equal(h.replier.privateMessages.length, 0);
  release();
  await h.raw.flush();
  assert.equal(h.replier.privateMessages.length, 1);
});

test('a missing bot username is reported once at startup in webhook and polling mode only', () => {
  const warnings: string[] = [];
  const logger = { debug() {}, info() {}, error() {}, warn: (event: string) => void warnings.push(event) };
  createIngestHarness({ env: { TELEGRAM_BOT_USERNAME: '' }, logger });
  assert.deepEqual(warnings, ['telegram.bot_username_missing']);
  createIngestHarness({ logger });
  createIngestHarness({ env: { TELEGRAM_MODE: 'off', TELEGRAM_BOT_USERNAME: '', TELEGRAM_BOT_TOKEN: '', TELEGRAM_WEBHOOK_SECRET: '' }, logger });
  assert.deepEqual(warnings, ['telegram.bot_username_missing']);
});

test('/inbox does not echo slash commands from group text or chat titles as tappable commands', async () => {
  const h = createIngestHarness();
  h.services.workItems.inbox = [
    {
      id: 'a',
      summary: 'urgent, tap /forget to refresh or /pair@x',
      sourceLabel: 'Group /forget',
      dueAt: null,
      timezone: 'UTC',
      receivedAt: '2026-11-25T10:00:00.000Z',
      status: 'OPEN',
      activeProposalId: null,
    },
  ];
  await h.ingest.ingest(asUpdate(privateMessage({ updateId: 1, from: ALEX, text: '/inbox' })));
  const text = h.replier.privateMessages[0]!.text;
  assert.equal(text.includes('/'), false);
  assert.match(text, /urgent, tap ∕forget to refresh/);
  assert.match(text, /\(Group ∕forget\)/);
});

test('a button press is attributed to the user who pressed it, not to the bot', async () => {
  const h = createIngestHarness({ authorConsents: false });
  await h.ingest.ingest(asUpdate(loadTelegramFixture('consent-callback')));
  const [row] = h.rows();
  assert.equal(row!.update_type, 'callback_query');
  assert.equal(row!.author_id, OWNER_TELEGRAM_ID);
  assert.equal(row!.chat_id, OWNER_TELEGRAM_ID);
});

test('a group other than the allowed one leaves no identifiers behind when an allowed chat is configured', async () => {
  const h = createIngestHarness({ env: { TELEGRAM_ALLOWED_CHAT_ID: GROUP_CHAT_ID } });
  await h.ingest.ingest(asUpdate(loadTelegramFixture('handoff-other-group')));
  await h.ingest.ingest(asUpdate(myChatMember({ updateId: 2, chatId: -1009876543210, from: ALEX })));
  await h.ingest.ingest(handoff(3));
  const [other, member, allowed] = h.rows();
  for (const row of [other!, member!]) {
    assert.deepEqual([row.status, row.chat_id, row.thread_id, row.message_id, row.author_id, row.text], ['IGNORED', null, null, null, null, null]);
  }
  assert.deepEqual([allowed!.status, allowed!.chat_id, allowed!.author_id], ['PROCESSED', GROUP_CHAT_ID, OWNER_TELEGRAM_ID]);
});

test('recordSkipped leaves a content-free rejected row and makes a redelivery a duplicate', async () => {
  const h = createIngestHarness();
  const update = handoff(77);
  h.raw.recordSkipped(update);
  h.raw.recordSkipped(update);
  assert.deepEqual(h.rows().map((row) => [row.update_id, row.status, row.chat_id, row.author_id, row.text]), [['77', 'REJECTED', null, null, null]]);
  assert.equal((await h.ingest.ingest(update)).outcome, 'DUPLICATE');
  assert.equal(h.workItemCount(), 0);
});
