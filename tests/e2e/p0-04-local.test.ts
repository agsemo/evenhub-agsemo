// The whole P0 loop on local fakes, through real HTTP: the fake Telegram Bot API and the fake Notion
// API stand in for the providers, the app runs on a temporary SQLite file with the real adapters.
//
// This is the local rehearsal of P0-04. It is NOT the live check: no real Telegram or Notion account
// is involved, so it proves the wiring and the ordering, not that the providers accept the requests.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { InboxResponse, ProposalDto, ReceiptDto } from '../../contracts/api.types.ts';
import type { NotionCreateTaskStep, TelegramReplyStep } from '../../contracts/agsemo.types.ts';
import { privateMessage } from '../../src/adapters/telegram/builders.ts';
import { createTelegramReplier } from '../../src/adapters/telegram/index.ts';
import { loadNotionFixture } from '../../src/adapters/notion/fake-server.ts';
import type { SyntheticTask } from '../../src/adapters/notion/fake-server.ts';
import {
  BOT_TOKEN,
  COLLEAGUE,
  GROUP_CHAT_ID,
  GROUP_TITLE,
  GROUP_TOPIC_ID,
  OWNER,
  confirm,
  draftTemplate,
  getItem,
  groupSends,
  notionCreates,
  pairOwner,
  pause,
  privateSends,
  sendHandoff,
  startRig,
  waitFor,
  waitForInboxItem,
  waitForReceipt,
} from './rig.ts';
import type { Rig } from './rig.ts';

const rigs: Rig[] = [];
afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

async function rigWith(...args: Parameters<typeof startRig>): Promise<Rig> {
  const rig = await startRig(...args);
  rigs.push(rig);
  return rig;
}

const HANDOFF_TEXT = 'Please send the launch checklist to the Apollo team by Friday';

/** Pairs the owner, sends one handoff and drafts the template proposal. Nothing is confirmed yet. */
async function readyToConfirm(rig: Rig): Promise<{ token: string; handoffMessageId: number; itemId: string; proposal: ProposalDto }> {
  const { token } = await pairOwner(rig);
  const handoffMessageId = await sendHandoff(rig, HANDOFF_TEXT);
  const item = await waitForInboxItem(rig, token);
  const proposal = await draftTemplate(rig, token, item.id);
  return { token, handoffMessageId, itemId: item.id, proposal };
}

function steps(proposal: ProposalDto): { notion: NotionCreateTaskStep; telegram: TelegramReplyStep } {
  const notion = proposal.steps.find((step) => step.type === 'notion.create_task');
  const telegram = proposal.steps.find((step) => step.type === 'telegram.reply');
  assert.ok(notion !== undefined && telegram !== undefined);
  return { notion: notion as NotionCreateTaskStep, telegram: telegram as TelegramReplyStep };
}

/** Logs hold neither secrets nor content: message text, reply text, task titles, names and proposal nonces. */
function assertNoSecretsInLogs(rig: Rig, extra: string[] = [], content: string[] = []): void {
  const text = rig.logs.join('\n');
  for (const secret of [...rig.secrets, ...extra]) assert.ok(!text.includes(secret), 'a secret appeared in the logs');
  for (const value of [HANDOFF_TEXT, OWNER.firstName, COLLEAGUE.firstName, GROUP_TITLE, ...content]) {
    assert.ok(value.length > 0 && !text.includes(value), `content appeared in the logs: ${value.slice(0, 12)}`);
  }
}

test('P0-04 (local rehearsal, not the live check) consent, pairing, handoff, preview, confirm and two writes', async () => {
  const rig = await rigWith();

  // Pairing: the glasses create a session, /pair CODE confirms it, the poll returns the token once.
  const paired = await pairOwner(rig);
  const [notice, thanks, pairedAnswer] = privateSends(rig.telegram);
  assert.equal(notice!.chat_id, OWNER.id);
  assert.ok(JSON.stringify(notice!.reply_markup).includes('consent:agree'), 'the notice carries the consent button');
  assert.match(String(thanks!.text), /consent is recorded/);
  assert.equal(rig.telegram.callsTo('answerCallbackQuery').length, 1);
  const claimed = await rig.request('GET', `/v1/pairing/sessions/${paired.sessionId}`, { token: paired.pollSecret });
  assert.equal(claimed.body.status, 'CLAIMED');
  assert.equal(claimed.body.token, null, 'the token is returned only once');
  const wrongSecret = await rig.request('GET', `/v1/pairing/sessions/${paired.sessionId}`, { token: 'not-the-poll-secret' });
  assert.equal(wrongSecret.status, 401);
  const unpaired = await rig.request('GET', '/v1/inbox');
  assert.equal(unpaired.status, 401);
  const emptyInbox = await rig.request<InboxResponse>('GET', '/v1/inbox', { token: paired.token });
  assert.equal(emptyInbox.status, 200);
  assert.deepEqual(emptyInbox.body.items, []);
  assert.match(String(pairedAnswer!.text), /^Paired\./);
  assert.doesNotMatch(String(pairedAnswer!.text), /not linked/, 'the allowed group is bound to this owner');

  // An author without consent is ignored. The owner's explicit /handoff@bot becomes one work item.
  const ignoredId = await sendHandoff(rig, 'A request from someone who never agreed', COLLEAGUE);
  const handoffMessageId = await sendHandoff(rig, HANDOFF_TEXT);
  assert.notEqual(ignoredId, handoffMessageId);
  const listed = await waitForInboxItem(rig, paired.token);
  await pause(100);
  const inbox = await rig.request<InboxResponse>('GET', '/v1/inbox', { token: paired.token });
  assert.equal(inbox.body.items.length, 1, 'only the consenting author produced an item');
  assert.equal(inbox.body.items[0]!.sourceLabel, GROUP_TITLE);
  assert.equal(inbox.body.items[0]!.status, 'OPEN');
  assert.ok(inbox.body.items[0]!.summary.includes('launch checklist'));

  // The item shows the evidence, the destination and related open tasks read from the fake Notion.
  const detail = await getItem(rig, paired.token, listed.id);
  assert.equal(detail.notionContextStatus, 'OK');
  const seeded = loadNotionFixture<SyntheticTask[]>('tasks.synthetic.json');
  const openTitles = new Set(seeded.filter((task) => task.status !== 'Done').map((task) => task.title));
  assert.ok(detail.notionTasks.length > 0);
  for (const task of detail.notionTasks) assert.ok(openTitles.has(task.title), `unexpected context task ${task.title}`);
  assert.deepEqual(detail.targets.map((target) => target.label), [`${GROUP_TITLE} / topic ${GROUP_TOPIC_ID}`], 'the preview names the topic');
  assert.ok(detail.templates.some((template) => template.id === 'ack_and_task'));
  assert.equal(detail.evidence[0]!.text, HANDOFF_TEXT);
  const itemReply = await rig.request('GET', `/v1/items/${listed.id}`, { token: paired.token });
  assert.equal(itemReply.body.item.id, listed.id);

  // A template turn creates a proposal. It is a preview: nothing has been written anywhere.
  const sentBefore = rig.telegram.callsTo('sendMessage').length;
  const proposal = await draftTemplate(rig, paired.token, listed.id);
  assert.equal(proposal.state, 'AWAITING_CONFIRMATION');
  assert.equal(proposal.workItemId, listed.id);
  assert.deepEqual(proposal.steps.map((step) => step.type), ['notion.create_task', 'telegram.reply']);
  assert.deepEqual(proposal.targets.map((target) => target.label), [`${GROUP_TITLE} / topic ${GROUP_TOPIC_ID}`]);
  assert.ok(proposal.nonce !== null && proposal.canonicalHash.length === 64);
  const preview = await rig.request<ProposalDto>('GET', `/v1/proposals/${proposal.id}`, { token: paired.token });
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body, proposal);
  await pause(150);
  assert.equal(rig.telegram.callsTo('sendMessage').length, sentBefore, 'no Telegram message before the confirm');
  assert.equal(groupSends(rig.telegram).length, 0);
  assert.equal(notionCreates(rig.notion).length, 0, 'no Notion page before the confirm');
  assert.equal(rig.notion.created.length, 0);

  // Confirm with the exact revision, hash and nonce. The worker then performs the two writes.
  const confirmed = await confirm(rig, paired.token, proposal);
  assert.equal(confirmed.status, 200);
  assert.deepEqual(confirmed.body, { proposalId: proposal.id, state: 'CONFIRMED', receiptId: proposal.id });
  const receipt = await waitForReceipt(rig, paired.token, confirmed.body.receiptId);
  await pause(100);

  const { notion: notionStep, telegram: telegramStep } = steps(proposal);
  assert.equal(receipt.outcome, 'SUCCEEDED');
  assert.deepEqual(receipt.steps.map((step) => [step.type, step.status]), [
    ['notion.create_task', 'SUCCEEDED'],
    ['telegram.reply', 'SUCCEEDED'],
  ]);

  // Exactly one Notion page, carrying what the preview showed.
  assert.equal(notionCreates(rig.notion).length, 1);
  assert.equal(rig.notion.created.length, 1);
  const page = rig.notion.created[0] as { id: string; properties: Record<string, any> };
  assert.equal(page.properties.Name.title[0].plain_text, notionStep.title);
  assert.equal(page.properties.RequestId.rich_text[0].plain_text, notionStep.requestId);
  assert.equal(receipt.steps[0]!.providerRef, page.id);

  // Exactly one group message with the previewed text, byte for byte, in the right chat, topic and reply.
  const sends = groupSends(rig.telegram);
  assert.equal(sends.length, 1);
  const sent = sends[0]!;
  assert.equal(Buffer.from(String(sent.text), 'utf8').compare(Buffer.from(telegramStep.text, 'utf8')), 0, 'text is byte-identical');
  assert.ok(telegramStep.text.endsWith(telegramStep.attribution), 'the attribution ends the message');
  assert.ok(String(sent.text).includes(telegramStep.attribution));
  assert.equal(sent.chat_id, GROUP_CHAT_ID);
  assert.equal(sent.message_thread_id, GROUP_TOPIC_ID);
  assert.deepEqual((sent.reply_parameters as { message_id: number }).message_id, handoffMessageId);
  assert.equal(sent.parse_mode, undefined, 'plain text, no parse mode');
  const groupCall = rig.telegram.callsTo('sendMessage').find((call) => call.body?.chat_id === GROUP_CHAT_ID)!;
  assert.ok(groupCall.rawBody.includes(JSON.stringify(telegramStep.text)), 'the wire body carries the exact text');
  assert.equal(receipt.steps[1]!.providerRef, String(1001 + rig.telegram.callsTo('sendMessage').indexOf(groupCall)));

  // The receipt and the proposal agree.
  const fetched = await rig.request<ReceiptDto>('GET', `/v1/receipts/${confirmed.body.receiptId}`, { token: paired.token });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.outcome, 'SUCCEEDED');
  assert.ok(fetched.body.steps.every((step) => step.providerRef !== null && step.errorCode === null));
  const after = await rig.request<ProposalDto>('GET', `/v1/proposals/${proposal.id}`, { token: paired.token });
  assert.equal(after.body.state, 'SUCCEEDED');
  assert.equal(after.body.receiptId, proposal.id);
  assert.equal(after.body.nonce, null, 'the nonce is gone once the proposal ran');

  // Nothing is written twice after the worker has had time to look again.
  await pause(150);
  assert.equal(notionCreates(rig.notion).length, 1);
  assert.equal(groupSends(rig.telegram).length, 1);

  assertNoSecretsInLogs(rig, [paired.token, paired.pollSecret], [notionStep.title, telegramStep.text, proposal.nonce!]);
  assert.equal(rig.telegram.calls.every((call) => call.token === BOT_TOKEN), true);
});

test('P0-09 Notion succeeds and Telegram rejects: PARTIAL, one Notion create, separate receipts', async () => {
  const rig = await rigWith();
  const { token, proposal } = await readyToConfirm(rig);

  rig.telegram.rejectNext(400, 'Bad Request: chat not found', 'sendMessage');
  const confirmed = await confirm(rig, token, proposal);
  assert.equal(confirmed.status, 200);
  const receipt = await waitForReceipt(rig, token, confirmed.body.receiptId);

  assert.equal(receipt.outcome, 'PARTIAL');
  const [notionReceipt, telegramReceipt] = receipt.steps;
  assert.equal(notionReceipt!.status, 'SUCCEEDED');
  assert.ok(notionReceipt!.providerRef !== null);
  assert.equal(telegramReceipt!.status, 'FAILED');
  assert.equal(telegramReceipt!.providerRef, null);
  assert.match(telegramReceipt!.errorCode ?? '', /^TELEGRAM_/);

  // The rejected attempt is the only one, and the Notion task is not created again.
  await pause(250);
  assert.equal(notionCreates(rig.notion).length, 1);
  assert.equal(groupSends(rig.telegram).length, 1, 'one attempt, no retry');
  const state = await rig.request<ProposalDto>('GET', `/v1/proposals/${proposal.id}`, { token });
  assert.equal(state.body.state, 'PARTIAL');
  assertNoSecretsInLogs(rig, [token]);
});

test('P0-09 a source deleted after preview leaves one Notion task and a failed reply without fallback', async () => {
  const rig = await rigWith();
  const { token, proposal, handoffMessageId } = await readyToConfirm(rig);

  // Model Telegram's definite rejection when the reply target disappears before confirmation.
  rig.telegram.rejectNext(400, 'Bad Request: message to be replied not found', 'sendMessage');
  const confirmed = await confirm(rig, token, proposal);
  assert.equal(confirmed.status, 200);
  const receipt = await waitForReceipt(rig, token, confirmed.body.receiptId);

  assert.equal(receipt.outcome, 'PARTIAL');
  assert.equal(receipt.steps[0]!.status, 'SUCCEEDED');
  assert.equal(receipt.steps[0]!.providerRef, rig.notion.created[0]!.id);
  assert.deepEqual(
    [receipt.steps[1]!.status, receipt.steps[1]!.providerRef, receipt.steps[1]!.errorCode],
    ['FAILED', null, 'TELEGRAM_BAD_REQUEST'],
  );

  await pause(250);
  assert.equal(notionCreates(rig.notion).length, 1, 'the completed Notion write is not repeated');
  assert.equal(rig.notion.created.length, 1);
  const attempts = groupSends(rig.telegram);
  assert.equal(attempts.length, 1, 'no retry or standalone fallback after a definite rejection');
  assert.equal(attempts[0]!.chat_id, GROUP_CHAT_ID);
  assert.equal(attempts[0]!.message_thread_id, GROUP_TOPIC_ID);
  assert.deepEqual(attempts[0]!.reply_parameters, {
    message_id: handoffMessageId,
    allow_sending_without_reply: false,
  });
  const state = await rig.request<ProposalDto>('GET', `/v1/proposals/${proposal.id}`, { token });
  assert.equal(state.body.state, 'PARTIAL');
  assertNoSecretsInLogs(rig, [token]);
});

test('P0-10 a Telegram call that never answers ends UNKNOWN and is not retried', async () => {
  // A real Telegram replier with a short timeout, pointed at the same fake the app config names.
  const hanging = await rigWith({
    adapters: ({ telegram }) => ({
      telegram: createTelegramReplier({
        botToken: BOT_TOKEN,
        apiBaseUrl: telegram.baseUrl,
        allowedChatId: String(GROUP_CHAT_ID),
        allowedThreadId: String(GROUP_TOPIC_ID),
        timeoutMs: 300,
      }),
    }),
  });
  const { token, proposal } = await readyToConfirm(hanging);

  hanging.telegram.hangNext('sendMessage');
  const confirmed = await confirm(hanging, token, proposal);
  assert.equal(confirmed.status, 200);
  const receipt = await waitForReceipt(hanging, token, confirmed.body.receiptId);

  assert.equal(receipt.outcome, 'UNKNOWN');
  assert.equal(receipt.steps[0]!.status, 'SUCCEEDED');
  assert.equal(receipt.steps[1]!.status, 'UNKNOWN');
  assert.match(receipt.steps[1]!.errorCode ?? '', /TIMEOUT/);

  // The request may have been delivered, so it is never sent a second time.
  await pause(600);
  assert.equal(groupSends(hanging.telegram).length, 1, 'no retry after a timeout');
  assert.equal(notionCreates(hanging.notion).length, 1);
  const state = await hanging.request<ProposalDto>('GET', `/v1/proposals/${proposal.id}`, { token });
  assert.equal(state.body.state, 'UNKNOWN');
  const again = await hanging.request<ReceiptDto>('GET', `/v1/receipts/${proposal.id}`, { token });
  assert.equal(again.body.outcome, 'UNKNOWN');
});

test('P0-06 a double confirm executes once and both calls see the same receipt', async () => {
  const rig = await rigWith();
  const { token, proposal } = await readyToConfirm(rig);

  const [first, second] = await Promise.all([confirm(rig, token, proposal), confirm(rig, token, proposal)]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.equal(first.body.receiptId, proposal.id);

  const receipt = await waitForReceipt(rig, token, first.body.receiptId);
  assert.equal(receipt.outcome, 'SUCCEEDED');
  const third = await confirm(rig, token, proposal);
  assert.equal(third.status, 200);
  assert.deepEqual(third.body.receiptId, first.body.receiptId);

  await pause(200);
  assert.equal(notionCreates(rig.notion).length, 1, 'one Notion page');
  assert.equal(rig.notion.created.length, 1);
  assert.equal(groupSends(rig.telegram).length, 1, 'one Telegram reply');
  const rows = rig.app.deps.db.prepare('SELECT count(*) AS n FROM outbox_steps WHERE proposal_id = ?').get(proposal.id) as { n: number };
  assert.equal(rows.n, 2, 'each step is queued once');
});

test('a confirm with a wrong nonce or an unknown owner writes nothing', async () => {
  const rig = await rigWith();
  const { token, proposal } = await readyToConfirm(rig);

  const wrong = await rig.request('POST', `/v1/proposals/${proposal.id}/confirm`, {
    token,
    body: { revision: proposal.revision, hash: proposal.canonicalHash, nonce: 'not-the-nonce' },
  });
  assert.ok(wrong.status >= 400 && wrong.status < 500);
  const stranger = await rig.request('POST', `/v1/proposals/${proposal.id}/confirm`, {
    token: 'not-a-device-token',
    body: { revision: proposal.revision, hash: proposal.canonicalHash, nonce: proposal.nonce },
  });
  assert.equal(stranger.status, 401);
  await pause(200);
  assert.equal(notionCreates(rig.notion).length, 0);
  assert.equal(groupSends(rig.telegram).length, 0);
});

test('polling mode reads updates from the fake getUpdates and answers through sendMessage', async () => {
  const rig = await rigWith({ env: { TELEGRAM_MODE: 'polling' } });
  const update = rig.telegram.enqueueUpdate(privateMessage({ updateId: 424242, from: OWNER, text: '/start' }));
  await waitFor('the consent notice', () => privateSends(rig.telegram).length === 1);
  assert.equal(privateSends(rig.telegram)[0]!.chat_id, OWNER.id);
  await waitFor('the update to be confirmed', () => rig.telegram.confirmedThrough() >= (update.update_id as number));
  const webhook = await rig.deliver(privateMessage({ updateId: 424243, from: OWNER, text: '/start' }));
  assert.equal(webhook.status, 404, 'the webhook route does not exist in polling mode');
});
