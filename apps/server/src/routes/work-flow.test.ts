import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { InboxResponse, ItemDetailResponse, ProposalDto, ReceiptDto, TurnResponse } from '../../../../contracts/api.types.ts';
import { createOutboxWorker } from '../worker/outbox.ts';
import { call, createFlow, startFlowServer, wavBase64 } from '../services/work-flow.testkit.ts';
import type { Flow, FlowServer, User } from '../services/work-flow.testkit.ts';

async function withServer(run: (flow: Flow, server: FlowServer) => Promise<void>): Promise<void> {
  const flow = createFlow();
  const server = await startFlowServer(flow);
  try {
    await run(flow, server);
  } finally {
    await server.close();
    flow.close();
  }
}

async function draftOver(server: FlowServer, user: User, itemId: string, templateId = 'ack_and_task'): Promise<ProposalDto> {
  const reply = await call(server, 'POST', '/v1/turns', { token: user.token, body: { kind: 'TEMPLATE', itemId, templateId } });
  assert.equal(reply.status, 200);
  const body = reply.body as TurnResponse;
  assert.equal(body.status, 'PROPOSAL');
  if (body.status !== 'PROPOSAL') throw new Error('unreachable');
  return body.proposal;
}

test('every route needs a bearer token', async () => {
  await withServer(async (_flow, server) => {
    for (const [method, path] of [
      ['GET', '/v1/inbox'],
      ['GET', '/v1/items/itm_1'],
      ['POST', '/v1/turns'],
      ['POST', '/v1/audio-turns'],
      ['GET', '/v1/proposals/prop_1'],
      ['POST', '/v1/proposals/prop_1/confirm'],
      ['POST', '/v1/proposals/prop_1/cancel'],
    ] as const) {
      const reply = await call(server, method, path, method === 'POST' ? { body: {} } : {});
      assert.equal(reply.status, 401, `${method} ${path}`);
      assert.equal(reply.body.error.code, 'UNAUTHORIZED');
    }
  });
});

test('inbox, item, turn, preview and confirm work end to end over HTTP', async () => {
  await withServer(async (flow, server) => {
    const owner = flow.addUser();
    const item = flow.addItem(owner, { text: 'Please send the Orion demo by 16:00 today.' });
    flow.fakes.notionTasks = [{ id: 'n1', title: 'Orion notes', status: 'Open', dueAt: null, url: null }];

    const inbox = await call(server, 'GET', '/v1/inbox', { token: owner.token });
    assert.equal(inbox.status, 200);
    const list = inbox.body as InboxResponse;
    assert.deepEqual(list.items.map((entry) => entry.id), [item.id]);
    const etag = inbox.headers.get('etag');
    assert.equal(etag, `"${list.version}"`);
    const cached = await call(server, 'GET', '/v1/inbox', { token: owner.token, headers: { 'If-None-Match': etag! } });
    assert.equal(cached.status, 304);

    const detail = await call(server, 'GET', `/v1/items/${item.id}`, { token: owner.token });
    assert.equal(detail.status, 200);
    const body = detail.body as ItemDetailResponse;
    assert.equal(body.notionContextStatus, 'OK');
    assert.deepEqual(body.notionTasks.map((task) => task.title), ['Orion notes']);
    assert.equal(body.evidence[0]!.ref, 'ev_1');

    const proposal = await draftOver(server, owner, item.id);
    const preview = await call(server, 'GET', `/v1/proposals/${proposal.id}`, { token: owner.token });
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body, proposal);
    assert.equal(preview.headers.get('etag'), `"${proposal.version}"`);
    assert.equal(flow.fakes.notionCalls.length + flow.fakes.telegramCalls.length, 0);

    const body1 = { revision: proposal.revision, hash: proposal.canonicalHash, nonce: proposal.nonce };
    const [one, two] = await Promise.all([
      call(server, 'POST', `/v1/proposals/${proposal.id}/confirm`, { token: owner.token, body: body1 }),
      call(server, 'POST', `/v1/proposals/${proposal.id}/confirm`, { token: owner.token, body: body1 }),
    ]);
    assert.equal(one.status, 200);
    assert.deepEqual(two.body, one.body);
    assert.deepEqual(one.body, { proposalId: proposal.id, state: 'CONFIRMED', receiptId: proposal.id });
    assert.equal(flow.count('outbox_steps', 'proposal_id = ?', proposal.id), 2);

    const receipt = await call(server, 'GET', `/v1/receipts/${proposal.id}`, { token: owner.token });
    assert.equal(receipt.status, 200);
    assert.equal((receipt.body as ReceiptDto).outcome, 'PENDING');
  });
});

test('P0-05 the worker sends nothing before a confirm and the confirmed payloads are exactly what was previewed', async () => {
  await withServer(async (flow, server) => {
    const owner = flow.addUser({ name: 'Demo Owner' });
    const item = flow.addItem(owner);
    const worker = createOutboxWorker({ ...{ db: flow.db, clock: flow.clock, logger: flow.logger, config: flow.config }, telegram: flow.adapters.telegram, notion: flow.adapters.notion });

    const proposal = await draftOver(server, owner, item.id);
    assert.deepEqual(await worker.runOnce(), { stepsFinished: 0 });
    assert.equal(flow.fakes.notionCalls.length + flow.fakes.telegramCalls.length, 0);

    const confirmed = await call(server, 'POST', `/v1/proposals/${proposal.id}/confirm`, {
      token: owner.token,
      body: { revision: proposal.revision, hash: proposal.canonicalHash, nonce: proposal.nonce },
    });
    assert.equal(confirmed.status, 200);
    for (let i = 0; i < 4; i += 1) await worker.runOnce();

    assert.equal(flow.fakes.notionCalls.length, 1);
    assert.equal(flow.fakes.telegramCalls.length, 1);
    const [notion, telegram] = proposal.steps;
    assert.equal(flow.fakes.notionCalls[0]!.title, notion!.type === 'notion.create_task' && notion!.title);
    assert.equal(flow.fakes.notionCalls[0]!.requestId, notion!.type === 'notion.create_task' && notion!.requestId);
    assert.equal(flow.fakes.telegramCalls[0]!.text, telegram!.type === 'telegram.reply' && telegram!.text);
    assert.equal(flow.fakes.telegramCalls[0]!.chatId, '-1001234567890');
    assert.equal(flow.fakes.telegramCalls[0]!.threadId, '77');

    const receipt = await call(server, 'GET', `/v1/receipts/${proposal.id}`, { token: owner.token });
    assert.equal((receipt.body as ReceiptDto).outcome, 'SUCCEEDED');
  });
});

test('P0-01 over HTTP another principal gets 404 for items, proposals and receipts', async () => {
  await withServer(async (flow, server) => {
    const alice = flow.addUser();
    const bob = flow.addUser();
    const item = flow.addItem(alice);
    const proposal = await draftOver(server, alice, item.id);
    const confirm = { revision: proposal.revision, hash: proposal.canonicalHash, nonce: proposal.nonce };

    const bobInbox = await call(server, 'GET', '/v1/inbox', { token: bob.token });
    assert.deepEqual((bobInbox.body as InboxResponse).items, []);
    for (const [method, path, body] of [
      ['GET', `/v1/items/${item.id}`, undefined],
      ['POST', '/v1/turns', { kind: 'TEMPLATE', itemId: item.id, templateId: 'received' }],
      ['POST', '/v1/audio-turns', { itemId: item.id, mimeType: 'audio/wav', audioBase64: wavBase64(3200) }],
      ['GET', `/v1/proposals/${proposal.id}`, undefined],
      ['POST', `/v1/proposals/${proposal.id}/confirm`, confirm],
      ['POST', `/v1/proposals/${proposal.id}/cancel`, undefined],
      ['GET', `/v1/receipts/${proposal.id}`, undefined],
    ] as const) {
      const reply = await call(server, method, path, { token: bob.token, body: body ?? (method === 'POST' ? {} : undefined) });
      assert.equal(reply.status, 404, `${method} ${path}`);
      assert.equal(reply.body.error.code, 'NOT_FOUND');
    }
    assert.equal(flow.count('outbox_steps'), 0);
    assert.equal((await call(server, 'GET', `/v1/proposals/${proposal.id}`, { token: alice.token })).status, 200);
  });
});

test('P0-07 and P0-08 over HTTP: a stale revision is 409, an expired proposal is 410, nothing is queued', async () => {
  await withServer(async (flow, server) => {
    const owner = flow.addUser();
    const item = flow.addItem(owner);
    const first = await draftOver(server, owner, item.id, 'ack_and_task');
    const second = await draftOver(server, owner, item.id, 'received');
    assert.equal(second.revision, 2);

    const old = await call(server, 'POST', `/v1/proposals/${first.id}/confirm`, {
      token: owner.token,
      body: { revision: first.revision, hash: first.canonicalHash, nonce: first.nonce },
    });
    assert.equal(old.status, 409);
    assert.equal(old.body.error.code, 'PROPOSAL_STALE');

    flow.clock.advance(121_000);
    const late = await call(server, 'POST', `/v1/proposals/${second.id}/confirm`, {
      token: owner.token,
      body: { revision: second.revision, hash: second.canonicalHash, nonce: second.nonce },
    });
    assert.equal(late.status, 410);
    assert.equal(late.body.error.code, 'PROPOSAL_EXPIRED');
    assert.equal(flow.count('outbox_steps'), 0);
  });
});

test('cancel and revoked sources over HTTP', async () => {
  await withServer(async (flow, server) => {
    const owner = flow.addUser();
    const item = flow.addItem(owner);
    const proposal = await draftOver(server, owner, item.id);
    const cancelled = await call(server, 'POST', `/v1/proposals/${proposal.id}/cancel`, { token: owner.token, body: {} });
    assert.equal(cancelled.status, 200);
    assert.equal((cancelled.body as ProposalDto).state, 'CANCELLED');

    const next = await draftOver(server, owner, item.id);
    flow.workItems.invalidateSource({ source: 'telegram', externalId: item.sourceRefs[0]!.externalId, revision: null });
    const reply = await call(server, 'POST', `/v1/proposals/${next.id}/confirm`, {
      token: owner.token,
      body: { revision: next.revision, hash: next.canonicalHash, nonce: next.nonce },
    });
    assert.equal(reply.status, 409);
    assert.equal(reply.body.error.code, 'PROPOSAL_INVALIDATED');
  });
});

test('bad requests and unknown targets get stable errors', async () => {
  await withServer(async (flow, server) => {
    const owner = flow.addUser();
    const item = flow.addItem(owner);
    const proposal = await draftOver(server, owner, item.id);
    const post = (path: string, body: unknown) => call(server, 'POST', path, { token: owner.token, body });

    assert.equal((await call(server, 'POST', '/v1/turns', { token: owner.token })).body.error.code, 'BAD_REQUEST');
    assert.equal((await post('/v1/turns', { kind: 'NOPE' })).status, 400);
    const unknown = await post('/v1/turns', { kind: 'TEMPLATE', itemId: item.id, templateId: 'received', targetRef: 'tgt_foreign' });
    assert.equal(unknown.status, 422);
    assert.equal(unknown.body.error.code, 'TARGET_UNKNOWN');
    assert.equal((await post(`/v1/proposals/${proposal.id}/confirm`, { revision: 1 })).status, 400);
    assert.equal(flow.fakes.telegramCalls.length, 0);
  });
});

test('audio turns: 503 without a transcriber, 413 over the limit, and the item must be the caller\'s', async () => {
  await withServer(async (flow, server) => {
    const owner = flow.addUser();
    const item = flow.addItem(owner);
    const post = (audioBase64: string) =>
      call(server, 'POST', '/v1/audio-turns', { token: owner.token, body: { itemId: item.id, mimeType: 'audio/wav', audioBase64 } });

    const none = await post(wavBase64(32_000));
    assert.equal(none.status, 503);
    assert.equal(none.body.error.code, 'SERVICE_UNAVAILABLE');

    const long = await post(wavBase64(480_002));
    assert.equal(long.status, 413);
    assert.equal(long.body.error.code, 'PAYLOAD_TOO_LARGE');

    const huge = await post('A'.repeat(700_000));
    assert.equal(huge.status, 413, 'inside the HTTP body limit but longer than 15 seconds of audio');
    assert.equal(huge.body.error.code, 'PAYLOAD_TOO_LARGE');

    flow.fakes.transcriber.handler = () => ({ ok: true, text: 'Reply received' });
    const ok = await post(wavBase64(32_000));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.transcript, 'Reply received');
    assert.equal(ok.body.result.status, 'NEEDS_CLARIFICATION');
  });
});
