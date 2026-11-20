import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProposalDto, TurnResponse } from '../../../../contracts/api.types.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { parseOutboxPayload } from '../../../../src/agsemo/core/outbox-payload.ts';
import { createFlow, wavBase64 } from './work-flow.testkit.ts';
import type { Flow, User } from './work-flow.testkit.ts';

function expectCode(code: string): (error: unknown) => boolean {
  return (error) => error instanceof ApiError && error.code === code;
}

function proposalOf(response: TurnResponse): ProposalDto {
  assert.equal(response.status, 'PROPOSAL');
  if (response.status !== 'PROPOSAL') throw new Error('unreachable');
  return response.proposal;
}

async function draft(flow: Flow, owner: User, itemId: string, templateId = 'ack_and_task', targetRef?: string): Promise<ProposalDto> {
  const request =
    targetRef === undefined
      ? ({ kind: 'TEMPLATE', itemId, templateId } as const)
      : ({ kind: 'TEMPLATE', itemId, templateId, targetRef } as const);
  return proposalOf(await flow.proposals.createTurn(owner.auth, request));
}

function confirmBody(proposal: ProposalDto) {
  assert.notEqual(proposal.nonce, null);
  return { revision: proposal.revision, hash: proposal.canonicalHash, nonce: proposal.nonce! };
}

test('a template turn builds a validated proposal with every server-owned field set', async () => {
  const flow = createFlow();
  const owner = flow.addUser({ name: 'Demo Owner' });
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);

  assert.equal(proposal.state, 'AWAITING_CONFIRMATION');
  assert.equal(proposal.revision, 1);
  assert.match(proposal.canonicalHash, /^[0-9a-f]{64}$/);
  assert.equal(Date.parse(proposal.expiresAt) - Date.parse(proposal.createdAt), 120_000);
  assert.deepEqual(proposal.steps.map((step) => step.type), ['notion.create_task', 'telegram.reply']);
  const [notion, telegram] = proposal.steps;
  assert.equal(notion!.type === 'notion.create_task' && notion!.due, null, 'no due date unless the item has an explicit one');
  assert.equal(notion!.type === 'notion.create_task' && notion!.sourceUrl, `https://t.me/c/1234567890/${item.sourceRefs[0]!.externalId.split(':')[1]}`);
  assert.equal(
    telegram!.type === 'telegram.reply' && telegram!.text.endsWith('\n\nSent by the agsemo bot on approval of Demo Owner.'),
    true,
  );
  assert.deepEqual(proposal.targets.map((target) => target.label), ['Orion team / handoff']);
  assert.equal(proposal.receiptId, null);
  flow.close();
});

test('an explicit due date of the item is bound to the owner time zone', async () => {
  const flow = createFlow();
  const owner = flow.addUser({ timezone: 'Europe/Berlin' });
  const item = flow.addItem(owner, { dueAt: '2026-11-27T15:00:00.000Z' });
  const proposal = await draft(flow, owner, item.id);
  const notion = proposal.steps[0]!;
  assert.deepEqual(notion.type === 'notion.create_task' && notion.due, {
    at: '2026-11-27T15:00:00.000Z',
    timezone: 'Europe/Berlin',
  });
  flow.close();
});

test('P0-01 principals see only their own items, proposals and receipts', async () => {
  const flow = createFlow();
  const alice = flow.addUser();
  const bob = flow.addUser();
  const aliceItem = flow.addItem(alice);
  const bobItem = flow.addItem(bob);
  const aliceProposal = await draft(flow, alice, aliceItem.id);
  const bobProposal = await draft(flow, bob, bobItem.id);

  assert.deepEqual(flow.workItems.listInbox(alice.principalId).items.map((item) => item.id), [aliceItem.id]);
  assert.deepEqual(flow.workItems.listInbox(bob.principalId).items.map((item) => item.id), [bobItem.id]);
  assert.equal(flow.workItems.listInbox(alice.principalId).items[0]!.activeProposalId, aliceProposal.id);

  await assert.rejects(flow.workItems.getItem(bob.principalId, aliceItem.id), expectCode('NOT_FOUND'));
  await assert.rejects(
    flow.proposals.createTurn(bob.auth, { kind: 'TEMPLATE', itemId: aliceItem.id, templateId: 'received' }),
    expectCode('NOT_FOUND'),
  );
  assert.throws(() => flow.proposals.get(bob.auth, aliceProposal.id), expectCode('NOT_FOUND'));
  assert.throws(() => flow.proposals.cancel(bob.auth, aliceProposal.id), expectCode('NOT_FOUND'));
  assert.throws(() => flow.proposals.confirm(bob.auth, aliceProposal.id, confirmBody(aliceProposal)), expectCode('NOT_FOUND'));

  alice.auth.principal.scopes = ['inbox:read', 'proposal:write', 'proposal:confirm', 'receipt:read'];
  const response = flow.proposals.confirm(alice.auth, aliceProposal.id, confirmBody(aliceProposal));
  assert.equal(response.receiptId, aliceProposal.id);
  assert.throws(() => flow.receipts.get(bob.auth, response.receiptId), expectCode('NOT_FOUND'));
  assert.equal(flow.receipts.get(alice.auth, response.receiptId).proposalId, aliceProposal.id);
  assert.equal(flow.proposals.get(bob.auth, bobProposal.id).state, 'AWAITING_CONFIRMATION');
  assert.equal(flow.count('outbox_steps', 'proposal_id = ?', bobProposal.id), 0);
  flow.close();
});

test('a proposal is invisible from another workspace even for the same principal id', async () => {
  const flow = createFlow();
  const owner = flow.addUser({ workspaceId: 'ws_a' });
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  const foreign = { ...owner.auth, principal: { ...owner.auth.principal, workspaceId: 'ws_b' } };
  assert.throws(() => flow.proposals.get(foreign, proposal.id), expectCode('NOT_FOUND'));
  await assert.rejects(flow.workItems.getItem(owner.principalId, 'itm_missing'), expectCode('NOT_FOUND'));
  flow.close();
});

test('scopes gate every operation', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  const without = (scope: string) => ({
    ...owner.auth,
    principal: { ...owner.auth.principal, scopes: owner.auth.principal.scopes.filter((candidate) => candidate !== scope) },
  });
  await assert.rejects(
    flow.proposals.createTurn(without('proposal:write'), { kind: 'TEMPLATE', itemId: item.id, templateId: 'received' }),
    expectCode('FORBIDDEN'),
  );
  assert.throws(() => flow.proposals.confirm(without('proposal:confirm'), proposal.id, confirmBody(proposal)), expectCode('FORBIDDEN'));
  assert.throws(() => flow.proposals.get(without('inbox:read'), proposal.id), expectCode('FORBIDDEN'));
  assert.equal(flow.count('outbox_steps'), 0);
  flow.close();
});

test('P0-05 nothing reaches an adapter before a confirm, and a confirm only queues', async () => {
  // Structural check: this service holds no Notion or Telegram adapter. The end-to-end evidence that the
  // worker sends nothing before a confirm is in routes/work-flow.test.ts.
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  await flow.workItems.getItem(owner.principalId, item.id);
  const proposal = await draft(flow, owner, item.id);
  flow.proposals.get(owner.auth, proposal.id);
  await draft(flow, owner, item.id, 'received');
  flow.proposals.expireDue();
  assert.equal(flow.fakes.notionCalls.length, 0);
  assert.equal(flow.fakes.telegramCalls.length, 0);
  assert.equal(flow.count('outbox_steps'), 0);

  const current = flow.proposals.get(owner.auth, proposal.id);
  flow.proposals.confirm(owner.auth, proposal.id, confirmBody(current));
  assert.equal(flow.fakes.notionCalls.length, 0, 'queuing a step is not sending it');
  assert.equal(flow.fakes.telegramCalls.length, 0);
  flow.close();
});

test('P0-06 two near-simultaneous confirms enqueue each step once and return the same response', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner, { dueAt: '2026-11-27T15:00:00.000Z' });
  const proposal = await draft(flow, owner, item.id);
  const body = confirmBody(proposal);

  const [first, second] = await Promise.all([
    Promise.resolve().then(() => flow.proposals.confirm(owner.auth, proposal.id, body)),
    Promise.resolve().then(() => flow.proposals.confirm(owner.auth, proposal.id, body)),
  ]);
  assert.deepEqual(first, second);
  assert.deepEqual(first, { proposalId: proposal.id, state: 'CONFIRMED', receiptId: proposal.id });
  assert.equal(flow.proposals.confirm(owner.auth, proposal.id, body).receiptId, proposal.id, 'a late repeat answers the same');

  const steps = flow.db
    .prepare('SELECT step_id, step_type, ordinal, payload_json, status FROM outbox_steps WHERE proposal_id = ? ORDER BY ordinal')
    .all(proposal.id) as { step_id: string; step_type: 'notion.create_task' | 'telegram.reply'; ordinal: number; payload_json: string; status: string }[];
  assert.equal(steps.length, 2);
  assert.deepEqual(steps.map((step) => [step.step_type, step.ordinal, step.status]), [
    ['notion.create_task', 0, 'PENDING'],
    ['telegram.reply', 1, 'PENDING'],
  ]);
  assert.deepEqual(steps.map((step) => step.step_id), proposal.steps.map((step) => step.stepId));
  const notion = parseOutboxPayload('notion.create_task', steps[0]!.payload_json);
  const telegram = parseOutboxPayload('telegram.reply', steps[1]!.payload_json);
  assert.equal(notion.stepType === 'notion.create_task' && notion.request.due?.at, '2026-11-27T15:00:00.000Z');
  assert.equal(telegram.stepType === 'telegram.reply' && telegram.request.chatId, '-1001234567890');
  assert.equal(telegram.stepType === 'telegram.reply' && telegram.request.threadId, '77');
  const shown = proposal.steps[1]!;
  assert.equal(telegram.stepType === 'telegram.reply' && telegram.request.text, shown.type === 'telegram.reply' && shown.text);
  assert.equal(flow.proposals.get(owner.auth, proposal.id).state, 'CONFIRMED');
  assert.equal(flow.proposals.get(owner.auth, proposal.id).nonce, null);
  flow.close();
});

test('a different confirm after the first one is stale and enqueues nothing more', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal));
  assert.throws(
    () => flow.proposals.confirm(owner.auth, proposal.id, { ...confirmBody(proposal), nonce: 'another-nonce' }),
    expectCode('PROPOSAL_STALE'),
  );
  assert.equal(flow.count('outbox_steps'), 2);
  flow.close();
});

test('P0-07 a changed payload gets a new revision and the old revision, hash and nonce are rejected', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const first = await draft(flow, owner, item.id, 'ack_and_task');

  const same = await draft(flow, owner, item.id, 'ack_and_task');
  assert.equal(same.revision, 1, 'the same content keeps its revision');
  assert.equal(same.canonicalHash, first.canonicalHash);
  assert.equal(same.nonce, first.nonce);

  const text = await draft(flow, owner, item.id, 'need_time_and_task');
  assert.equal(text.id, first.id, 'a new revision belongs to the same proposal');
  assert.equal(text.revision, 2);
  assert.notEqual(text.canonicalHash, first.canonicalHash);
  assert.notEqual(text.nonce, first.nonce);

  const steps = await draft(flow, owner, item.id, 'received');
  assert.equal(steps.revision, 3, 'a different step set is a new revision');
  assert.equal(steps.steps.length, 1);

  for (const stale of [
    { revision: 1, hash: first.canonicalHash, nonce: first.nonce! },
    { revision: 2, hash: text.canonicalHash, nonce: text.nonce! },
    { ...confirmBody(steps), revision: 1 },
    { ...confirmBody(steps), hash: first.canonicalHash },
    { ...confirmBody(steps), nonce: first.nonce! },
  ]) {
    assert.throws(() => flow.proposals.confirm(owner.auth, first.id, stale), expectCode('PROPOSAL_STALE'));
  }
  assert.equal(flow.count('outbox_steps'), 0);
  assert.equal(flow.count('proposals', 'work_item_id = ?', item.id), 1);

  const response = flow.proposals.confirm(owner.auth, first.id, confirmBody(steps));
  assert.equal(response.state, 'CONFIRMED');
  assert.equal(flow.count('outbox_steps'), 1);
  flow.close();
});

test('P0-07 a different target is a new revision', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner, {
    targets: [
      { targetRef: 'tgt_a', kind: 'telegram_chat', chatId: '-1001234567890', threadId: '77', replyToMessageId: '5', label: 'Topic A' },
      { targetRef: 'tgt_b', kind: 'telegram_chat', chatId: '-1001234567890', threadId: '88', replyToMessageId: null, label: 'Topic B' },
    ],
  });
  const clarify = await flow.proposals.createTurn(owner.auth, { kind: 'TEMPLATE', itemId: item.id, templateId: 'received' });
  assert.equal(clarify.status, 'NEEDS_CLARIFICATION', 'two targets and no choice is a question, not a guess');
  const a = await draft(flow, owner, item.id, 'received', 'tgt_a');
  const b = await draft(flow, owner, item.id, 'received', 'tgt_b');
  assert.equal(b.revision, a.revision + 1);
  assert.deepEqual(b.targets.map((target) => target.targetRef), ['tgt_b']);
  flow.close();
});

test('P0-08 a confirm after 121 seconds is rejected with PROPOSAL_EXPIRED and enqueues nothing', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  flow.clock.advance(121_000);
  assert.throws(() => flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)), expectCode('PROPOSAL_EXPIRED'));
  assert.equal(flow.count('outbox_steps'), 0);
  const stored = flow.proposals.get(owner.auth, proposal.id);
  assert.equal(stored.state, 'EXPIRED');
  assert.equal(stored.nonce, null);
  assert.throws(() => flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)), expectCode('PROPOSAL_EXPIRED'));
  assert.equal(flow.fakes.notionCalls.length + flow.fakes.telegramCalls.length, 0);
  flow.close();
});

test('a confirm just inside the lifetime still works', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  flow.clock.advance(119_000);
  assert.equal(flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)).state, 'CONFIRMED');
  flow.close();
});

test('get moves an overdue proposal to EXPIRED and expireDue sweeps the rest', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const first = await draft(flow, owner, flow.addItem(owner).id);
  const second = await draft(flow, owner, flow.addItem(owner).id);
  flow.clock.advance(125_000);
  assert.equal(flow.proposals.get(owner.auth, first.id).state, 'EXPIRED');
  assert.equal(flow.proposals.expireDue(), 1);
  assert.equal(flow.proposals.get(owner.auth, second.id).state, 'EXPIRED');
  assert.equal(flow.proposals.expireDue(), 0);
  flow.close();
});

test('an expired proposal makes room for a new one for the same item', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const old = await draft(flow, owner, item.id);
  flow.clock.advance(130_000);
  const fresh = await draft(flow, owner, item.id);
  assert.notEqual(fresh.id, old.id);
  assert.equal(fresh.revision, 1);
  assert.equal(flow.proposals.get(owner.auth, old.id).state, 'EXPIRED');
  assert.equal(flow.workItems.listInbox(owner.principalId).items[0]!.activeProposalId, fresh.id);
  flow.close();
});

test('revoking the source invalidates open proposals and blocks the confirm', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner, { messageId: 501 });
  const proposal = await draft(flow, owner, item.id);
  const invalidated = flow.workItems.invalidateSource({ source: 'telegram', externalId: item.sourceRefs[0]!.externalId, revision: null });
  assert.equal(invalidated, 1);
  assert.equal(flow.proposals.get(owner.auth, proposal.id).state, 'INVALIDATED');
  assert.throws(() => flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)), expectCode('PROPOSAL_INVALIDATED'));
  assert.equal(flow.count('outbox_steps'), 0);
  await assert.rejects(draft(flow, owner, item.id), expectCode('NOT_FOUND'));
  flow.close();
});

test('P0-07 an edited source invalidates the open proposal and the next draft is built from the new text and revision', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner, { messageId: 502, text: 'old text' });
  const proposal = await draft(flow, owner, item.id);
  const externalId = item.sourceRefs[0]!.externalId;
  assert.equal(flow.workItems.invalidateSource({ source: 'telegram', externalId, revision: 1, text: 'ignored' }), 0, 'the same revision changes nothing');
  assert.equal(flow.workItems.invalidateSource({ source: 'telegram', externalId, revision: 2, text: 'new text' }), 1);
  assert.throws(() => flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)), expectCode('PROPOSAL_INVALIDATED'));
  assert.equal(flow.count('outbox_steps'), 0);

  const detail = await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(detail.evidence[0]!.text, 'new text');
  assert.equal(detail.item.summary, 'new text');

  const fresh = await draft(flow, owner, item.id);
  assert.notEqual(fresh.id, proposal.id, 'an edit ends the old proposal: the next draft is a new one');
  assert.equal(fresh.revision, 1);
  const stored = JSON.parse((flow.db.prepare('SELECT snapshot_json FROM proposals WHERE id = ?').get(fresh.id) as { snapshot_json: string }).snapshot_json);
  assert.equal(stored.sourceRevisions[0].revision, 2);
  const task = fresh.steps[0]!;
  assert.equal(task.type === 'notion.create_task' && task.title, 'Follow up: new text');

  flow.proposals.confirm(owner.auth, fresh.id, confirmBody(fresh));
  const queued = flow.db.prepare('SELECT payload_json FROM outbox_steps WHERE proposal_id = ? AND ordinal = 0').get(fresh.id) as { payload_json: string };
  assert.equal(JSON.parse(queued.payload_json).title, 'Follow up: new text');
  const everything = flow.db.prepare('SELECT group_concat(payload_json) AS all_json FROM outbox_steps').get() as { all_json: string };
  assert.ok(!everything.all_json.includes('old text'));
  flow.close();
});

test('an edit that arrives without its text withholds the item until the text is supplied', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner, { messageId: 503, text: 'old text' });
  const externalId = item.sourceRefs[0]!.externalId;
  assert.equal(flow.workItems.invalidateSource({ source: 'telegram', externalId, revision: 2 }), 0);
  assert.deepEqual(flow.workItems.listInbox(owner.principalId).items, [], 'superseded content is not offered');
  await assert.rejects(flow.workItems.getItem(owner.principalId, item.id), expectCode('NOT_FOUND'));
  await assert.rejects(draft(flow, owner, item.id), expectCode('NOT_FOUND'));
  assert.equal(flow.count('proposals'), 0);
  const stored = flow.db.prepare('SELECT summary, evidence_json FROM work_items WHERE id = ?').get(item.id) as { summary: string | null; evidence_json: string | null };
  assert.equal(stored.summary, null, 'the superseded summary is gone from the table');
  assert.ok(!(stored.evidence_json ?? '').includes('old text'), 'the superseded evidence is gone from the table');

  flow.workItems.invalidateSource({ source: 'telegram', externalId, revision: 3, text: 'third text', authorLabel: 'Sam' });
  const inbox = flow.workItems.listInbox(owner.principalId).items;
  assert.deepEqual(inbox.map((entry) => entry.summary), ['third text']);
  const detail = await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(detail.evidence[0]!.authorLabel, 'Sam');
  assert.equal((await draft(flow, owner, item.id)).steps.length, 2);
  flow.close();
});

test('P0-07 a changed due date is a new revision of the same proposal', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const ref = (await flow.workItems.getItem(owner.principalId, item.id)).targets[0]!.targetRef;
  let due = '2026-11-27T16:00';
  flow.fakes.planner.handler = () => ({
    ok: true,
    plan: {
      steps: [
        { type: 'notion.create_task', title: 'Send the demo', due },
        { type: 'telegram.reply', targetRef: ref, text: 'On it.' },
      ],
      evidenceRefs: ['ev_1'],
      ambiguityFlags: [],
      needsClarification: false,
    },
  });
  const turn = async () => proposalOf(await flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply on it' }));
  const first = await turn();
  assert.equal((await turn()).revision, 1, 'the same plan is not a new revision');
  due = '2026-11-28T16:00';
  const second = await turn();
  assert.equal(second.id, first.id);
  assert.equal(second.revision, 2);
  assert.notEqual(second.canonicalHash, first.canonicalHash);
  assert.notEqual(second.nonce, first.nonce);
  assert.throws(() => flow.proposals.confirm(owner.auth, first.id, confirmBody(first)), expectCode('PROPOSAL_STALE'));
  const task = second.steps[0]!;
  assert.equal(task.type === 'notion.create_task' && task.due?.at, '2026-11-28T15:00:00.000Z');
  assert.equal(flow.count('outbox_steps'), 0);
  flow.close();
});

test('an edit that lands while the planner is working is never stamped onto the old draft', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner, { messageId: 504, text: 'old text' });
  const ref = (await flow.workItems.getItem(owner.principalId, item.id)).targets[0]!.targetRef;
  flow.fakes.planner.handler = () => {
    flow.workItems.invalidateSource({ source: 'telegram', externalId: item.sourceRefs[0]!.externalId, revision: 2, text: 'new text' });
    return {
      ok: true,
      plan: { steps: [{ type: 'telegram.reply', targetRef: ref, text: 'About the old text' }], evidenceRefs: ['ev_1'], ambiguityFlags: [], needsClarification: false },
    };
  };
  await assert.rejects(
    flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply about it' }),
    expectCode('CONFLICT'),
  );
  assert.equal(flow.count('proposals'), 0);
  flow.fakes.planner.handler = () => ({
    ok: true,
    plan: { steps: [{ type: 'telegram.reply', targetRef: ref, text: 'About the new text' }], evidenceRefs: ['ev_1'], ambiguityFlags: [], needsClarification: false },
  });
  const retry = proposalOf(await flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply about it' }));
  assert.equal(retry.revision, 1);
  flow.close();
});

test('an item that was acted on is closed: a second turn is refused and the inbox no longer offers it', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal));
  assert.deepEqual(flow.workItems.listInbox(owner.principalId).items, []);
  assert.equal((await flow.workItems.getItem(owner.principalId, item.id)).item.status, 'CLOSED');
  await assert.rejects(draft(flow, owner, item.id), expectCode('CONFLICT'));
  await assert.rejects(draft(flow, owner, item.id, 'received'), expectCode('CONFLICT'));
  assert.equal(flow.count('outbox_steps'), 2, 'the handoff is acted on once');
  assert.equal(flow.count('proposals'), 1);
  flow.close();
});

test('a failed proposal does not close the item', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal));
  flow.db.prepare("UPDATE proposals SET state = 'FAILED' WHERE id = ?").run(proposal.id);
  assert.equal(flow.workItems.listInbox(owner.principalId).items.length, 1);
  assert.equal((await draft(flow, owner, item.id)).state, 'AWAITING_CONFIRMATION');
  flow.close();
});

test('confirm re-checks the source itself when the item was revoked or purged without invalidateSource', async () => {
  for (const change of ["status = 'REVOKED'", "purged_at = '2026-01-01T00:00:00.000Z'", 'source_revision = 2']) {
    const flow = createFlow();
    const owner = flow.addUser();
    const item = flow.addItem(owner);
    const proposal = await draft(flow, owner, item.id);
    flow.db.prepare(`UPDATE work_items SET ${change} WHERE id = ?`).run(item.id);
    assert.throws(() => flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)), expectCode('PROPOSAL_INVALIDATED'), change);
    assert.equal(flow.count('outbox_steps'), 0, change);
    assert.equal(flow.count('proposals', "state = 'INVALIDATED'"), 1, change);
    flow.close();
  }
});

test('confirm re-checks consent: withdrawing it after the preview queues nothing', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  flow.consent.revoke(owner.telegramUserId);
  assert.throws(() => flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)), expectCode('PROPOSAL_INVALIDATED'));
  assert.equal(flow.count('outbox_steps'), 0);
  assert.equal(flow.proposals.get(owner.auth, proposal.id).state, 'INVALIDATED');
  flow.close();
});

test('a principal of another workspace cannot draft on an item even with the same principal id', async () => {
  const flow = createFlow();
  const owner = flow.addUser({ workspaceId: 'ws_a' });
  const item = flow.addItem(owner);
  const foreign = { ...owner.auth, principal: { ...owner.auth.principal, workspaceId: 'ws_b' } };
  await assert.rejects(
    flow.proposals.createTurn(foreign, { kind: 'TEMPLATE', itemId: item.id, templateId: 'received' }),
    expectCode('NOT_FOUND'),
  );
  assert.equal(flow.count('proposals'), 0);
  flow.close();
});

test('an item with astral-plane text can still be drafted and confirmed from every template', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner, { text: '\u{1F600}'.repeat(300) });
  for (const templateId of ['ack_and_task', 'need_time_and_task']) {
    const proposal = await draft(flow, owner, item.id, templateId);
    const task = proposal.steps[0]!;
    assert.ok(task.type === 'notion.create_task' && task.title.length <= 200);
    assert.equal(flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)).state, 'CONFIRMED');
    assert.equal(flow.count('outbox_steps', 'proposal_id = ?', proposal.id), 2);
    flow.db.prepare("UPDATE proposals SET state = 'FAILED' WHERE id = ?").run(proposal.id);
  }
  flow.close();
});

test('a planned draft the outbox could not queue is refused at draft time, not at the long press', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const ref = (await flow.workItems.getItem(owner.principalId, item.id)).targets[0]!.targetRef;
  flow.fakes.planner.handler = () => ({
    ok: true,
    plan: {
      steps: [{ type: 'notion.create_task', title: '\u{1F600}'.repeat(150), due: null }, { type: 'telegram.reply', targetRef: ref, text: 'Hi' }],
      evidenceRefs: ['ev_1'],
      ambiguityFlags: [],
      needsClarification: false,
    },
  });
  await assert.rejects(
    flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply hi' }),
    expectCode('VALIDATION_FAILED'),
  );
  assert.equal(flow.count('proposals'), 0);
  flow.close();
});

test('the due line of the preview is built by the server', async () => {
  const flow = createFlow();
  const owner = flow.addUser({ timezone: 'Europe/Berlin' });
  const plain = await draft(flow, owner, flow.addItem(owner).id);
  assert.equal(plain.dueLabel, 'No due date will be set');
  const dated = await draft(flow, owner, flow.addItem(owner, { dueAt: '2026-11-27T15:00:00.000Z' }).id);
  assert.equal(dated.dueLabel, 'Due: Nov 27, 2026, 16:00 UTC+01:00 (Europe/Berlin)');
  const replyOnly = await draft(flow, owner, flow.addItem(owner).id, 'received');
  assert.equal(replyOnly.dueLabel, undefined, 'no task, no due line');
  flow.close();
});

test('an explicit due inside the repeated daylight-saving hour keeps its instant', async () => {
  const flow = createFlow();
  flow.clock.set('2026-10-24T12:00:00.000Z');
  const owner = flow.addUser({ timezone: 'Europe/Berlin' });
  const item = flow.addItem(owner, { dueAt: '2026-10-25T01:30:00.000Z' });
  const task = (await draft(flow, owner, item.id)).steps[0]!;
  assert.deepEqual(task.type === 'notion.create_task' && task.due, { at: '2026-10-25T01:30:00.000Z', timezone: 'Europe/Berlin' });
  flow.close();
});

test('a confirmed proposal is not touched by a later revocation', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal));
  assert.equal(flow.workItems.invalidateSource({ source: 'telegram', externalId: item.sourceRefs[0]!.externalId, revision: null }), 0);
  assert.equal(flow.proposals.get(owner.auth, proposal.id).state, 'CONFIRMED');
  flow.close();
});

test('cancel works before confirm, is repeatable and is refused after confirm', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  assert.equal(flow.proposals.cancel(owner.auth, proposal.id).state, 'CANCELLED');
  assert.equal(flow.proposals.cancel(owner.auth, proposal.id).state, 'CANCELLED');
  assert.throws(() => flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)), expectCode('PROPOSAL_NOT_CONFIRMABLE'));
  assert.equal(flow.count('outbox_steps'), 0);

  const next = await draft(flow, owner, item.id);
  assert.notEqual(next.id, proposal.id);
  flow.proposals.confirm(owner.auth, next.id, confirmBody(next));
  assert.throws(() => flow.proposals.cancel(owner.auth, next.id), expectCode('CONFLICT'));
  flow.close();
});

test('confirm needs a live session of the same owner', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  flow.sessions.revokeAll(owner.principalId);
  assert.throws(() => flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)), expectCode('UNAUTHORIZED'));
  assert.equal(flow.count('outbox_steps'), 0);

  const again = { ...owner.auth, sessionId: flow.sessions.authenticate(flow.sessions.issue(owner.principalId).token)!.sessionId };
  assert.equal(flow.proposals.confirm(again, proposal.id, confirmBody(proposal)).state, 'CONFIRMED');
  flow.close();
});

test('an unknown or foreign targetRef is rejected before anything is stored or called', async () => {
  const flow = createFlow();
  const alice = flow.addUser();
  const bob = flow.addUser();
  const aliceItem = flow.addItem(alice);
  const bobItem = flow.addItem(bob);
  const bobRef = flow.workItems.getItem(bob.principalId, bobItem.id).then((detail) => detail.targets[0]!.targetRef);

  await assert.rejects(draft(flow, alice, aliceItem.id, 'received', await bobRef), expectCode('TARGET_UNKNOWN'));
  await assert.rejects(draft(flow, alice, aliceItem.id, 'received', 'tgt_made_up'), expectCode('TARGET_UNKNOWN'));
  assert.equal(flow.count('proposals'), 0);
  assert.equal(flow.fakes.telegramCalls.length + flow.fakes.notionCalls.length, 0);
  flow.close();
});

test('turn requests are validated', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const turn = (value: unknown) => flow.proposals.createTurn(owner.auth, value as never);
  await assert.rejects(turn(null), expectCode('BAD_REQUEST'));
  await assert.rejects(turn({ kind: 'OTHER', itemId: item.id }), expectCode('BAD_REQUEST'));
  await assert.rejects(turn({ kind: 'TEMPLATE', itemId: 'bad id!', templateId: 'received' }), expectCode('BAD_REQUEST'));
  await assert.rejects(turn({ kind: 'TEMPLATE', itemId: item.id, templateId: 'missing' }), expectCode('VALIDATION_FAILED'));
  await assert.rejects(turn({ kind: 'TEXT', itemId: item.id, text: '   ' }), expectCode('VALIDATION_FAILED'));
  await assert.rejects(turn({ kind: 'TEXT', itemId: item.id, text: 'x'.repeat(501) }), expectCode('VALIDATION_FAILED'));
  assert.throws(() => flow.proposals.confirm(owner.auth, 'prop_x', { revision: 0, hash: 'x', nonce: '' }), expectCode('BAD_REQUEST'));
  flow.close();
});

test('a text turn without a configured planner asks for a template and calls nothing', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const response = await flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply that I can do it' });
  assert.equal(response.status, 'NEEDS_CLARIFICATION');
  assert.equal(flow.count('proposals'), 0);
  flow.close();
});

test('a text turn with a planner is validated, bound and hashed by the server', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  flow.fakes.notionTasks = [{ id: 'n1', title: 'Existing', status: 'Open', dueAt: null, url: null }];
  const ref = (await flow.workItems.getItem(owner.principalId, item.id)).targets[0]!.targetRef;
  flow.fakes.planner.handler = () => ({
    ok: true,
    plan: {
      steps: [
        { type: 'notion.create_task', title: 'Send the Orion demo', due: '2026-11-27T16:00' },
        { type: 'telegram.reply', targetRef: ref, text: 'I can send it at four.' },
      ],
      evidenceRefs: ['ev_1'],
      ambiguityFlags: [],
      needsClarification: false,
    },
  });
  const proposal = proposalOf(await flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply I can send it at four' }));
  assert.equal(flow.fakes.planner.calls.length, 1);
  assert.deepEqual(flow.fakes.planner.calls[0]!.targets, [{ targetRef: ref, label: 'Orion team / handoff' }]);
  assert.equal(flow.fakes.planner.calls[0]!.notionTasks.length, 1);
  // Only what the consent notice names reaches the planner: no author name, no Notion id or link.
  const sent = JSON.stringify(flow.fakes.planner.calls[0]);
  assert.ok(!sent.includes('"n1"'));
  assert.deepEqual(flow.fakes.planner.calls[0]!.notionTasks.map((task) => task.url), [null]);
  assert.deepEqual([...new Set(flow.fakes.planner.calls[0]!.evidence.map((entry) => entry.authorLabel))], ['author']);
  const notion = proposal.steps[0]!;
  assert.equal(notion.type === 'notion.create_task' && notion.due?.at, '2026-11-27T15:00:00.000Z');
  assert.equal(flow.fakes.notionCalls.length + flow.fakes.telegramCalls.length, 0);
  flow.close();
});

test('planner output that breaks the rules never becomes a proposal', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const ref = (await flow.workItems.getItem(owner.principalId, item.id)).targets[0]!.targetRef;
  const plan = (override: object) => ({
    ok: true as const,
    plan: {
      steps: [{ type: 'telegram.reply' as const, targetRef: ref, text: 'Hi' }],
      evidenceRefs: ['ev_1'],
      ambiguityFlags: [],
      needsClarification: false,
      ...override,
    },
  });
  const turn = () => flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply hi' });

  flow.fakes.planner.handler = () => plan({ ownerId: 'prn_other' }) as never;
  assert.equal((await turn()).status, 'NEEDS_CLARIFICATION', 'a server-owned field in the plan');
  flow.fakes.planner.handler = () => plan({ evidenceRefs: ['ev_99'] });
  assert.equal((await turn()).status, 'NEEDS_CLARIFICATION', 'an evidence ref the item does not have');
  flow.fakes.planner.handler = () => plan({ steps: [{ type: 'telegram.reply', targetRef: 'tgt_invented', text: 'Hi' }] });
  await assert.rejects(turn(), expectCode('TARGET_UNKNOWN'));
  flow.fakes.planner.handler = () => plan({ steps: [], needsClarification: true, ambiguityFlags: ['DUE_UNCLEAR'] });
  const asked = await turn();
  assert.equal(asked.status === 'NEEDS_CLARIFICATION' && asked.question, 'What due date should the task have?');
  flow.fakes.planner.handler = () => ({ ok: false, errorCode: 'UPSTREAM_500' });
  await assert.rejects(turn(), expectCode('PROVIDER_UNAVAILABLE'));
  assert.equal(flow.count('proposals'), 0);
  flow.close();
});

function planningOk(ref: string) {
  return {
    ok: true as const,
    plan: { steps: [{ type: 'telegram.reply' as const, targetRef: ref, text: 'Hi' }], evidenceRefs: [], ambiguityFlags: [], needsClarification: false },
  };
}

test('drafted turns are limited per owner and day', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const ref = (await flow.workItems.getItem(owner.principalId, item.id)).targets[0]!.targetRef;
  flow.fakes.planner.handler = () => planningOk(ref);
  const turn = () => flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply hi' });
  for (let i = 0; i < 30; i += 1) await turn();
  await assert.rejects(turn(), expectCode('RATE_LIMITED'));
  flow.clock.advance(15 * 3_600_000);
  assert.equal((await turn()).status, 'PROPOSAL');
  flow.close();
});

test('parallel turns cannot spend more than the daily budget', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const ref = (await flow.workItems.getItem(owner.principalId, item.id)).targets[0]!.targetRef;
  flow.fakes.planner.handler = () => planningOk(ref);
  const results = await Promise.allSettled(
    Array.from({ length: 100 }, () => flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply hi' })),
  );
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 30);
  assert.equal(flow.fakes.planner.calls.length, 30, 'no provider call is made once the budget is gone');
  assert.ok(
    results.filter((result) => result.status === 'rejected').every((result) => (result as PromiseRejectedResult).reason?.code === 'RATE_LIMITED'),
  );
  flow.close();
});

test('a voice turn costs one unit and a turn that reached no provider costs none', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const ref = (await flow.workItems.getItem(owner.principalId, item.id)).targets[0]!.targetRef;
  const text = () => flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply hi' });

  // Nothing configured: refused without spending, however often it is tried.
  for (let i = 0; i < 40; i += 1) assert.equal((await text()).status, 'NEEDS_CLARIFICATION');
  await assert.rejects(
    flow.proposals.createAudioTurn(owner.auth, { itemId: item.id, mimeType: 'audio/wav', audioBase64: wavBase64(32_000) }),
    expectCode('SERVICE_UNAVAILABLE'),
  );

  flow.fakes.planner.handler = () => planningOk(ref);
  flow.fakes.transcriber.handler = () => ({ ok: true, text: 'Reply hi' });
  const attempted = flow.fakes.transcriber.calls.length;
  for (let i = 0; i < 29; i += 1) await text();
  const voice = await flow.proposals.createAudioTurn(owner.auth, { itemId: item.id, mimeType: 'audio/wav', audioBase64: wavBase64(32_000) });
  assert.equal(voice.result.status, 'PROPOSAL', 'the 30th unit is enough for a whole voice turn');
  assert.equal(flow.fakes.transcriber.calls.length, attempted + 1);
  await assert.rejects(text(), expectCode('RATE_LIMITED'));
  const calls = flow.fakes.transcriber.calls.length;
  await assert.rejects(
    flow.proposals.createAudioTurn(owner.auth, { itemId: item.id, mimeType: 'audio/wav', audioBase64: wavBase64(32_000) }),
    expectCode('RATE_LIMITED'),
  );
  assert.equal(flow.fakes.transcriber.calls.length, calls, 'no transcription is paid for once the budget is gone');
  flow.close();
});

test('a failed planner call still counts against the budget', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  flow.fakes.planner.handler = () => ({ ok: false, errorCode: 'UPSTREAM_500' });
  const text = () => flow.proposals.createTurn(owner.auth, { kind: 'TEXT', itemId: item.id, text: 'Reply hi' });
  for (let i = 0; i < 30; i += 1) await assert.rejects(text(), expectCode('PROVIDER_UNAVAILABLE'));
  await assert.rejects(text(), expectCode('RATE_LIMITED'));

  flow.close();
});

test('the stored snapshot is what the client sees and what the hash covers', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const proposal = await draft(flow, owner, item.id);
  const row = flow.db.prepare('SELECT snapshot_json, canonical_hash FROM proposals WHERE id = ?').get(proposal.id) as {
    snapshot_json: string;
    canonical_hash: string;
  };
  const snapshot = JSON.parse(row.snapshot_json);
  assert.equal(snapshot.canonicalHash, row.canonical_hash);
  assert.deepEqual(snapshot.steps, proposal.steps);
  assert.equal(snapshot.ownerId, owner.principalId);
  flow.db.prepare("UPDATE proposals SET snapshot_json = REPLACE(snapshot_json, 'Got it', 'Gone') WHERE id = ?").run(proposal.id);
  assert.throws(() => flow.proposals.confirm(owner.auth, proposal.id, confirmBody(proposal)), expectCode('INTERNAL'));
  assert.equal(flow.count('outbox_steps'), 0, 'a tampered snapshot is never queued');
  flow.close();
});
