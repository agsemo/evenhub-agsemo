import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ResolvedTarget } from '../../../../contracts/agsemo.types.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { CHAT_ID, createFlow } from './work-flow.testkit.ts';

function expectCode(code: string): (error: unknown) => boolean {
  return (error) => error instanceof ApiError && error.code === code;
}

test('createFromSource makes one item per owner, source and external id', () => {
  const flow = createFlow();
  const alice = flow.addUser();
  const bob = flow.addUser();
  const first = flow.addItem(alice, { messageId: 7, text: 'First text' });
  const again = flow.addItem(alice, { messageId: 7, text: 'Different text' });
  assert.equal(again.id, first.id);
  assert.equal(again.summary, 'First text', 'a repeat returns the stored item unchanged');
  assert.equal(flow.count('work_items'), 1);
  const other = flow.addItem(bob, { messageId: 7 });
  assert.notEqual(other.id, first.id, 'the same message can be an item of another owner');
  assert.deepEqual(first.sourceRefs, [{ source: 'telegram', externalId: `${CHAT_ID}:7`, revision: 1 }]);
  assert.equal(first.status, 'OPEN');
  assert.equal(first.ownerId, alice.principalId);
  flow.close();
});

test('the item keeps a short summary, the evidence and the labels, and the workspace of its owner', async () => {
  const flow = createFlow();
  const owner = flow.addUser({ workspaceId: 'ws_x' });
  const item = flow.addItem(owner, { text: `  Please\n send   ${'a'.repeat(400)}  ` });
  assert.ok(item.summary.length <= 140);
  assert.ok(item.summary.endsWith('...'));
  assert.ok(!item.summary.includes('\n'));
  const detail = await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(detail.item.sourceLabel, 'Orion team');
  assert.equal(detail.evidence.length, 1);
  assert.equal(detail.evidence[0]!.ref, 'ev_1');
  assert.equal(detail.evidence[0]!.authorLabel, 'Alex');
  assert.ok(detail.evidence[0]!.text.startsWith('Please\n send'));
  const row = flow.db.prepare('SELECT workspace_id, expires_at FROM work_items WHERE id = ?').get(item.id) as {
    workspace_id: string;
    expires_at: string;
  };
  assert.equal(row.workspace_id, 'ws_x');
  assert.equal(Date.parse(row.expires_at) - flow.clock.nowMs(), 24 * 3_600_000, 'text is kept for the configured retention');
  flow.close();
});

test('an item detail shows labels only and never a chat id', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  const detail = await flow.workItems.getItem(owner.principalId, item.id);
  assert.deepEqual(Object.keys(detail.targets[0]!).sort(), ['label', 'targetRef']);
  assert.ok(!JSON.stringify(detail).includes(CHAT_ID));
  assert.deepEqual(
    detail.templates.map((template) => template.id),
    ['ack_and_task', 'need_time_and_task', 'ask_details', 'received'],
  );
  assert.ok(detail.templates[0]!.taskTitle!.startsWith('Follow up: Please send the Orion demo'));
  flow.close();
});

test('Notion context is bounded to 30 tasks and cached briefly', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  flow.fakes.notionTasks = Array.from({ length: 100 }, (_, index) => ({
    id: `n${index}`,
    title: `Task ${index}`,
    status: 'Open',
    dueAt: null,
    url: `https://notion.example/n${index}`,
  }));
  const detail = await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(detail.notionContextStatus, 'OK');
  assert.equal(detail.notionTasks.length, 30);
  assert.equal(detail.notionTasks[0]!.id, 'n0');
  await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(flow.fakes.notionReads, 1, 'a second view inside 30 seconds reuses the answer');
  flow.clock.advance(31_000);
  await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(flow.fakes.notionReads, 2);
  flow.close();
});

test('an unconfigured or failing Notion never fails the item', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  flow.fakes.notionRead = () => ({ ok: false, errorCode: 'ADAPTER_NOT_CONFIGURED' });
  const disabled = await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(disabled.notionContextStatus, 'DISABLED');
  assert.deepEqual(disabled.notionTasks, []);
  flow.clock.advance(6_000);
  flow.fakes.notionRead = () => ({ ok: false, errorCode: 'NOTION_500' });
  assert.equal((await flow.workItems.getItem(owner.principalId, item.id)).notionContextStatus, 'UNAVAILABLE');
  flow.clock.advance(6_000);
  flow.fakes.notionRead = () => {
    throw new Error('network down');
  };
  const thrown = await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(thrown.notionContextStatus, 'UNAVAILABLE');
  assert.equal(thrown.templates.length, 4, 'templates work without Notion');
  flow.close();
});

test('createFromSource refuses malformed input before storing anything', () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const target: ResolvedTarget = {
    targetRef: 'tgt_1',
    kind: 'telegram_chat',
    chatId: CHAT_ID,
    threadId: null,
    replyToMessageId: '1',
    label: 'Chat',
  };
  const base = flow.addItem;
  assert.throws(() => base(owner, { targets: [{ ...target, chatId: '007' }] }), expectCode('VALIDATION_FAILED'));
  assert.throws(() => base(owner, { targets: [{ ...target, targetRef: 'has space' }] }), expectCode('VALIDATION_FAILED'));
  assert.throws(() => base(owner, { targets: [target, target] }), expectCode('VALIDATION_FAILED'));
  assert.throws(() => base(owner, { dueAt: 'tomorrow' }), expectCode('VALIDATION_FAILED'));
  assert.throws(
    () =>
      flow.workItems.createFromSource({
        ownerId: owner.principalId,
        event: {
          source: 'telegram',
          externalId: '-999:5',
          revision: 1,
          authorId: '3001',
          authorLabel: 'A',
          sourceLabel: 'S',
          sourceUrl: null,
          allowedScope: { chatId: CHAT_ID, threadId: null },
          occurredAt: flow.clock.now().toISOString(),
          text: 'x',
        },
        targets: [],
        inboxUpdateId: null,
        dueAt: null,
      }),
    expectCode('VALIDATION_FAILED'),
    'the external id must name the chat the event came from',
  );
  assert.throws(
    () => flow.workItems.createFromSource({ ownerId: 'prn_missing', event: {} as never, targets: [], inboxUpdateId: null, dueAt: null }),
    (error: unknown) => error instanceof ApiError,
  );
  assert.equal(flow.count('work_items'), 0);
  flow.close();
});

test('a long target label is shortened and a non-Telegram source link is dropped', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner, {
    sourceUrl: 'http://evil.example/x',
    targets: [{ targetRef: 'tgt_1', kind: 'telegram_chat', chatId: CHAT_ID, threadId: null, replyToMessageId: null, label: 'L'.repeat(300) }],
  });
  const detail = await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(detail.targets[0]!.label.length, 80);
  const stored = flow.db.prepare('SELECT evidence_json FROM work_items WHERE id = ?').get(item.id) as { evidence_json: string };
  assert.equal(JSON.parse(stored.evidence_json).sourceUrl, null);
  flow.close();
});

test('the inbox lists newest first, hides revoked and expired items and changes its version with the data', async () => {
  const flow = createFlow();
  const owner = flow.addUser({ timezone: 'Asia/Tokyo' });
  assert.deepEqual(flow.workItems.listInbox(owner.principalId).items, []);
  const empty = flow.workItems.listInbox(owner.principalId).version;
  const older = flow.addItem(owner, { messageId: 1, text: 'older' });
  flow.clock.advance(1000);
  const newer = flow.addItem(owner, { messageId: 2, text: 'newer', dueAt: '2026-11-27T15:00:00.000Z' });
  const inbox = flow.workItems.listInbox(owner.principalId);
  assert.deepEqual(inbox.items.map((item) => item.id), [newer.id, older.id]);
  assert.equal(inbox.items[0]!.timezone, 'Asia/Tokyo');
  assert.equal(inbox.items[0]!.dueAt, '2026-11-27T15:00:00.000Z');
  assert.equal(inbox.items[0]!.activeProposalId, null);
  assert.notEqual(inbox.version, empty);
  assert.equal(flow.workItems.listInbox(owner.principalId).version, inbox.version, 'an unchanged list keeps its version');

  const proposal = await flow.proposals.createTurn(owner.auth, { kind: 'TEMPLATE', itemId: newer.id, templateId: 'received' });
  assert.equal(proposal.status, 'PROPOSAL');
  const withProposal = flow.workItems.listInbox(owner.principalId);
  assert.notEqual(withProposal.version, inbox.version);

  flow.workItems.invalidateSource({ source: 'telegram', externalId: older.sourceRefs[0]!.externalId, revision: null });
  assert.deepEqual(flow.workItems.listInbox(owner.principalId).items.map((item) => item.id), [newer.id]);

  flow.clock.advance(24 * 3_600_000);
  assert.deepEqual(flow.workItems.listInbox(owner.principalId).items, []);
  await assert.rejects(flow.workItems.getItem(owner.principalId, newer.id), expectCode('NOT_FOUND'));
  flow.close();
});

test('invalidateSource finds items of every owner and reports how many proposals it closed', async () => {
  const flow = createFlow();
  const alice = flow.addUser();
  const bob = flow.addUser();
  const a = flow.addItem(alice, { messageId: 9 });
  const b = flow.addItem(bob, { messageId: 9 });
  await flow.proposals.createTurn(alice.auth, { kind: 'TEMPLATE', itemId: a.id, templateId: 'received' });
  await flow.proposals.createTurn(bob.auth, { kind: 'TEMPLATE', itemId: b.id, templateId: 'received' });
  assert.equal(flow.workItems.invalidateSource({ source: 'telegram', externalId: `${CHAT_ID}:9`, revision: null }), 2);
  assert.equal(flow.workItems.invalidateSource({ source: 'telegram', externalId: `${CHAT_ID}:9`, revision: null }), 0);
  assert.equal(flow.workItems.invalidateSource({ source: 'telegram', externalId: `${CHAT_ID}:404`, revision: null }), 0);
  flow.close();
});

test('logs never contain message text, titles or labels', async () => {
  const flow = createFlow();
  const owner = flow.addUser({ name: 'Zeta Private Name' });
  const item = flow.addItem(owner, { text: 'zq-private-handoff-text' });
  await flow.workItems.getItem(owner.principalId, item.id);
  await flow.proposals.createTurn(owner.auth, { kind: 'TEMPLATE', itemId: item.id, templateId: 'ack_and_task' });
  const proposal = flow.db.prepare('SELECT id FROM proposals').get() as { id: string };
  const dto = flow.proposals.get(owner.auth, proposal.id);
  flow.proposals.confirm(owner.auth, proposal.id, { revision: 1, hash: dto.canonicalHash, nonce: dto.nonce! });
  const joined = flow.logs.join('\n');
  assert.ok(flow.logs.length > 0);
  for (const secret of ['zq-private-handoff-text', 'Zeta Private Name', 'Orion team', dto.nonce!]) {
    assert.ok(!joined.includes(secret), `log must not contain ${secret}`);
  }
  flow.close();
});

test('a failing Notion is asked once for concurrent views and again only after a few seconds', async () => {
  const flow = createFlow();
  const owner = flow.addUser();
  const item = flow.addItem(owner);
  flow.fakes.notionRead = () => ({ ok: false, errorCode: 'HTTP_401' });
  const views = await Promise.all(Array.from({ length: 20 }, () => flow.workItems.getItem(owner.principalId, item.id)));
  assert.ok(views.every((view) => view.notionContextStatus === 'UNAVAILABLE'));
  await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(flow.fakes.notionReads, 1, 'one shared read, then the failure is remembered');
  flow.clock.advance(6_000);
  await flow.workItems.getItem(owner.principalId, item.id);
  assert.equal(flow.fakes.notionReads, 2);
  flow.fakes.notionRead = null;
  flow.fakes.notionTasks = [{ id: 'n1', title: 'T', status: 'Open', dueAt: null, url: null }];
  flow.clock.advance(6_000);
  assert.equal((await flow.workItems.getItem(owner.principalId, item.id)).notionContextStatus, 'OK');
  flow.close();
});
