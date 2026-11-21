// End-to-end checks of behaviour that crosses modules: what is stored after an edit or /forget, who may
// own the group, and what a follow-up does after a partial result. Local fakes only, synthetic data.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { InboxResponse, ItemDetailResponse, ProposalDto, ReceiptDto, TurnResponse } from '../../contracts/api.types.ts';
import {
  BOT_USERNAME,
  COLLEAGUE,
  OWNER,
  confirm,
  draftTemplate,
  giveConsent,
  groupSends,
  notionCreates,
  pairOwner,
  pause,
  privateSends,
  sendEdit,
  sendHandoff,
  sendPrivate,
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

/** Every value of every column of every table, as text, with the table it came from. */
function dumpDatabase(rig: Rig): { table: string; text: string }[] {
  const db = rig.app.deps.db;
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(
    (row) => row.name,
  );
  const dump: { table: string; text: string }[] = [];
  for (const table of tables) {
    for (const row of db.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[]) {
      for (const value of Object.values(row)) {
        if (value === null || value === undefined) continue;
        dump.push({ table, text: value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : String(value) });
      }
    }
  }
  return dump;
}

function tablesContaining(rig: Rig, needle: string): string[] {
  return [...new Set(dumpDatabase(rig).filter((entry) => entry.text.includes(needle)).map((entry) => entry.table))].sort();
}

test('P0-09 after a partial result the item stays open for a reply-only follow-up, and no second task is created', async () => {
  const rig = await rigWith();
  const { token } = await pairOwner(rig);
  await sendHandoff(rig, 'Please send the launch checklist to the Apollo team');
  const item = await waitForInboxItem(rig, token);
  const first = await draftTemplate(rig, token, item.id);

  rig.telegram.rejectNext(400, 'Bad Request: chat not found', 'sendMessage');
  const confirmed = await confirm(rig, token, first);
  const partial = await waitForReceipt(rig, token, confirmed.body.receiptId);
  assert.equal(partial.outcome, 'PARTIAL');
  assert.equal(notionCreates(rig.notion).length, 1);

  // The handoff is still there: the reply did not go out, and the glasses can offer another try.
  const inbox = await rig.request<InboxResponse>('GET', '/v1/inbox', { token });
  assert.deepEqual(inbox.body.items.map((entry) => entry.id), [item.id]);

  // A proposal that would create the task again is refused.
  const again = await rig.request('POST', '/v1/turns', { token, body: { kind: 'TEMPLATE', itemId: item.id, templateId: 'ack_and_task' } });
  assert.equal(again.status, 409);

  // A reply-only template is a new proposal with its own confirm.
  const followUp = await draftTemplate(rig, token, item.id, 'received');
  assert.deepEqual(followUp.steps.map((step) => step.type), ['telegram.reply']);
  assert.notEqual(followUp.id, first.id);
  const second = await confirm(rig, token, followUp);
  assert.equal(second.status, 200);
  const receipt = await waitForReceipt(rig, token, second.body.receiptId);
  assert.equal(receipt.outcome, 'SUCCEEDED');
  await pause(150);
  assert.equal(notionCreates(rig.notion).length, 1, 'the Notion task was created once');
  assert.equal(groupSends(rig.telegram).length, 2, 'the failed attempt and the follow-up');

  // Now the item is done and leaves the inbox.
  const after = await rig.request<InboxResponse>('GET', '/v1/inbox', { token });
  assert.deepEqual(after.body.items, []);
});

test('an edited handoff replaces the stored text, and an edit that is no longer a handoff removes it', async () => {
  const rig = await rigWith();
  const { token } = await pairOwner(rig);
  const messageId = await sendHandoff(rig, 'OLDTEXT-qq11 the first wording');
  const item = await waitForInboxItem(rig, token);
  assert.deepEqual(tablesContaining(rig, 'OLDTEXT-qq11').includes('work_items'), true);

  await sendEdit(rig, messageId, `/handoff@${BOT_USERNAME} NEWTEXT-ww22 the corrected wording`);
  const updated = await waitFor('the edited text', async () => {
    const inbox = await rig.request<InboxResponse>('GET', '/v1/inbox', { token });
    return inbox.body.items[0]?.summary.includes('NEWTEXT-ww22') ? inbox.body.items[0] : null;
  });
  assert.equal(updated.id, item.id);
  assert.deepEqual(tablesContaining(rig, 'OLDTEXT-qq11'), [], 'the superseded text is gone from every table');
  const detail = await rig.request<ItemDetailResponse>('GET', `/v1/items/${item.id}`, { token });
  assert.equal(detail.body.evidence[0]!.text, 'NEWTEXT-ww22 the corrected wording');

  // The author edits the message into something that is not a handoff: nothing of it may stay.
  await sendEdit(rig, messageId, 'never mind, NOTHANDOFF-ee33');
  await waitFor('the item to be withheld', async () => (await rig.request<InboxResponse>('GET', '/v1/inbox', { token })).body.items.length === 0);
  assert.deepEqual(tablesContaining(rig, 'NEWTEXT-ww22'), []);
  assert.deepEqual(tablesContaining(rig, 'NOTHANDOFF-ee33'), []);
  assert.equal((await rig.request('GET', `/v1/items/${item.id}`, { token })).status, 404);
});

test('a consenting user who is not on the owner list pairs, but never owns the group and sees no items', async () => {
  const rig = await rigWith();
  const owner = await pairOwner(rig);
  const stranger = await pairOwner(rig, COLLEAGUE);
  const notBound = privateSends(rig.telegram).filter((message) => message.chat_id === COLLEAGUE.id).map((message) => String(message.text));
  assert.ok(notBound.some((text) => /not linked to you/.test(text)), 'the group binding is refused to an unlisted account');

  await sendHandoff(rig, 'Something only the listed owner may receive', COLLEAGUE);
  const item = await waitForInboxItem(rig, owner.token);
  assert.ok(item.summary.includes('only the listed owner'));
  const theirs = await rig.request<InboxResponse>('GET', '/v1/inbox', { token: stranger.token });
  assert.equal(theirs.status, 200);
  assert.deepEqual(theirs.body.items, []);
  assert.equal((await rig.request('GET', `/v1/items/${item.id}`, { token: stranger.token })).status, 404);
  const turn = await rig.request<TurnResponse>('POST', '/v1/turns', { token: stranger.token, body: { kind: 'TEMPLATE', itemId: item.id, templateId: 'received' } });
  assert.equal(turn.status, 404);
});

// Every table the schema has, and how /forget and the retention job treat it. A table that is not listed
// here fails the first assertion below, so a new table cannot appear without someone deciding this.
const COVERAGE: Record<string, string> = {
  ai_turn_usage: 'holds a principal id, a day and a count only: removed with the principal, pruned after seven days',
  audio_buffers: 'deleted by /forget for the owner, and by retention after the audio window',
  consents: 'revoked by /forget, the revoked row is deleted by retention',
  demo_write_global_usage: 'anonymous global daily totals: retained across /forget and pruned after seven days',
  demo_write_usage: 'daily action-step counts: deleted by /forget and pruned after seven days',
  inbox_updates: '/forget clears text and every id of the user, retention clears text and deletes old rows',
  outbox_steps: '/forget clears payloads and stops unstarted steps, retention clears payloads of finished steps',
  pairing_failures: 'deleted by retention after 24 hours, holds only a user id and a time',
  pairing_sessions: 'deleted by /forget for the user, and by retention',
  principals: 'deleted by /forget, or kept as a tombstone with no id and no name while steps still refer to it',
  proposals: '/forget clears the snapshot, retention deletes old rows',
  receipts: 'content-free, deleted by retention',
  schema_migrations: 'holds no user data',
  sessions: 'revoked by /forget, deleted by retention',
  source_bindings: 'deleted by /forget',
  work_items: '/forget clears every content column and the author id, retention deletes old shells',
};

test('every table is covered by /forget and retention, and /forget leaves no text, name or audio anywhere', async () => {
  const rig = await rigWith();
  const tables = (rig.app.deps.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(
    (row) => row.name,
  );
  assert.deepEqual(tables, Object.keys(COVERAGE).sort(), 'a table without a forget and retention rule');

  const owner = await pairOwner(rig);
  await giveConsent(rig, COLLEAGUE);
  const canaries = {
    ownerText: 'CANARY-owner-text-ab12',
    colleagueText: 'CANARY-colleague-text-cd34',
    audio: 'CANARY-audio-bytes-ef56',
  };
  await sendHandoff(rig, canaries.ownerText);
  await sendHandoff(rig, canaries.colleagueText, COLLEAGUE);
  await waitFor('both handoffs', async () => (await rig.request<InboxResponse>('GET', '/v1/inbox', { token: owner.token })).body.items.length === 2);
  const inbox = await rig.request<InboxResponse>('GET', '/v1/inbox', { token: owner.token });
  const mine = inbox.body.items.find((entry) => entry.summary.includes(canaries.ownerText))!;
  const proposal = await draftTemplate(rig, owner.token, mine.id);
  const confirmed = await confirm(rig, owner.token, proposal);
  assert.equal((await waitForReceipt(rig, owner.token, confirmed.body.receiptId)).outcome, 'SUCCEEDED');

  // A dictation that was kept for transcription.
  const principal = rig.app.deps.db.prepare('SELECT id FROM principals WHERE telegram_user_id = ?').get(String(OWNER.id)) as { id: string };
  rig.app.deps.db
    .prepare("INSERT INTO audio_buffers (id, owner_id, mime_type, data, created_at) VALUES ('aud_1', ?, 'audio/wav', ?, ?)")
    .run(principal.id, Buffer.from(canaries.audio), new Date().toISOString());

  // Before: the canaries and the names are in the database, so the scan below proves something.
  for (const needle of [...Object.values(canaries), OWNER.firstName, COLLEAGUE.firstName]) {
    assert.ok(tablesContaining(rig, needle).length > 0, `${needle} was never stored`);
  }

  // The owner deletes the profile through the API, the colleague uses /forget in the bot.
  assert.equal((await rig.request('DELETE', '/v1/profile', { token: owner.token })).status, 200);
  await sendPrivate(rig, '/forget', COLLEAGUE);

  for (const needle of [...Object.values(canaries), OWNER.firstName, COLLEAGUE.firstName, OWNER.username, COLLEAGUE.username]) {
    assert.deepEqual(tablesContaining(rig, needle), [], `${needle} is still stored`);
  }
  // The numeric ids stay in the revoked consent rows only, which retention deletes later.
  for (const id of [String(OWNER.id), String(COLLEAGUE.id)]) {
    assert.deepEqual(tablesContaining(rig, id), ['consents'], `where ${id} is still stored`);
  }
  const consents = rig.app.deps.db.prepare('SELECT count(*) AS n FROM consents WHERE revoked_at IS NULL').get() as { n: number };
  assert.equal(consents.n, 0);
  const receipt = await rig.request<ReceiptDto>('GET', `/v1/receipts/${proposal.id}`, { token: owner.token });
  assert.equal(receipt.status, 401, 'the device token is dead');
  assert.ok(!(await rig.request<ProposalDto>('GET', `/v1/proposals/${proposal.id}`, { token: owner.token })).body?.id);
});
