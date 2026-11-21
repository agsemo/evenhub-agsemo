// Demo write budget acceptance checks. Provider calls stay on local fakes.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import type { InboxResponse, ProposalDto, TurnResponse } from '../../contracts/api.types.ts';
import { createApp } from '../../apps/server/src/app.ts';
import { createFlow } from '../../apps/server/src/services/work-flow.testkit.ts';
import type { Flow, User } from '../../apps/server/src/services/work-flow.testkit.ts';
import { ApiError } from '../../src/agsemo/core/errors.ts';
import { OWNER, draftTemplate, groupSends, notionCreates, pairOwner, sendHandoff, sendPrivate, startRig, waitFor, waitForReceipt } from './rig.ts';
import type { Rig } from './rig.ts';

const rigs: Rig[] = [];
afterEach(async () => { for (const rig of rigs.splice(0)) await rig.close(); });
async function rigWith(env: Record<string, string> = {}): Promise<Rig> {
  const rig = await startRig({ env }); rigs.push(rig); return rig;
}
async function confirmReply(rig: Rig, token: string, proposal: ProposalDto) {
  return rig.request<{ error: { code: string }; receiptId?: string }>('POST', `/v1/proposals/${proposal.id}/confirm`, { token, body: confirmBody(proposal) });
}
function confirmBody(proposal: ProposalDto) {
  assert.ok(proposal.nonce);
  return { revision: proposal.revision, hash: proposal.canonicalHash, nonce: proposal.nonce };
}
async function freshInboxItem(rig: Rig, token: string, summary: string) {
  return waitFor(`fresh inbox item ${summary}`, async () => {
    const inbox = await rig.request<InboxResponse>('GET', '/v1/inbox', { token });
    return inbox.body.items.find((item) => item.summary === summary);
  });
}
async function makeProposal(rig: Rig, token: string, summary: string, template = 'ack_and_task') {
  await sendHandoff(rig, summary);
  const item = await freshInboxItem(rig, token, summary);
  return draftTemplate(rig, token, item.id, template);
}

test('a two-step confirm is rejected atomically over budget; a reply-only confirm fits the remaining unit', async () => {
  const rig = await rigWith({ DEMO_DAILY_WRITE_LIMIT: '2', DEMO_PRINCIPAL_DAILY_WRITE_LIMIT: '1' });
  const { token } = await pairOwner(rig);
  const both = await makeProposal(rig, token, 'two action quota test');
  assert.deepEqual(both.steps.map((s) => s.type).sort(), ['notion.create_task', 'telegram.reply'].sort());
  const rejected = await confirmReply(rig, token, both);
  assert.equal(rejected.status, 429);
  assert.equal(rejected.body.error.code, 'RATE_LIMITED');
  assert.equal(rig.app.deps.db.prepare('SELECT count(*) AS n FROM outbox_steps').get()!.n, 0);
  const stillOpen = await rig.request<ProposalDto>('GET', `/v1/proposals/${both.id}`, { token });
  assert.equal(stillOpen.body.state, 'AWAITING_CONFIRMATION');
  assert.equal(stillOpen.body.nonce, both.nonce);
  assert.equal(groupSends(rig.telegram).length, 0);
  assert.equal(notionCreates(rig.notion).length, 0);

  const reply = await makeProposal(rig, token, 'reply only quota test', 'received');
  assert.deepEqual(reply.steps.map((s) => s.type), ['telegram.reply']);
  const accepted = await confirmReply(rig, token, reply);
  assert.equal(accepted.status, 200);
  assert.ok(accepted.body.receiptId);
  const receipt = await waitForReceipt(rig, token, accepted.body.receiptId);
  assert.equal(receipt.outcome, 'SUCCEEDED');
  assert.equal(groupSends(rig.telegram).length, 1);
  assert.equal((groupSends(rig.telegram)[0]!).chat_id, -1_001_000_000_001);
  assert.equal(notionCreates(rig.notion).length, 0);
});

test('parallel confirmations and exact replay charge a two-step proposal once', async () => {
  const rig = await rigWith({ DEMO_DAILY_WRITE_LIMIT: '4', DEMO_PRINCIPAL_DAILY_WRITE_LIMIT: '4' });
  const { token } = await pairOwner(rig);
  const proposal = await makeProposal(rig, token, 'parallel quota test');
  const body = confirmBody(proposal);
  const results = await Promise.all([confirmReply(rig, token, proposal), confirmReply(rig, token, proposal)]);
  assert.ok(results.every((result) => result.status === 200));
  assert.equal((await rig.request('POST', `/v1/proposals/${proposal.id}/confirm`, { token, body })).status, 200);
  assert.equal(rig.app.deps.db.prepare('SELECT count(*) AS n FROM outbox_steps').get()!.n, 2);
  const next = await makeProposal(rig, token, 'a second full loop still fits');
  assert.equal((await confirmReply(rig, token, next)).status, 200);
  assert.equal((await waitForReceipt(rig, token, next.id)).outcome, 'SUCCEEDED');
  const last = await makeProposal(rig, token, 'no remaining quota', 'received');
  assert.equal((await confirmReply(rig, token, last)).status, 429);
  assert.equal(groupSends(rig.telegram).length, 2);
  assert.equal(notionCreates(rig.notion).length, 2);
});

test('disabled default caps preserve normal confirmation behavior', async () => {
  const rig = await rigWith();
  const { token } = await pairOwner(rig, OWNER);
  const proposal = await makeProposal(rig, token, 'disabled quota test');
  assert.equal((await confirmReply(rig, token, proposal)).status, 200);
});

test('concurrent distinct proposals cannot both spend the final two units', async () => {
  const rig = await rigWith({ DEMO_DAILY_WRITE_LIMIT: '2' });
  const { token } = await pairOwner(rig);
  const first = await makeProposal(rig, token, 'first simultaneous request');
  const second = await makeProposal(rig, token, 'second simultaneous request');
  const responses = await Promise.all([confirmReply(rig, token, first), confirmReply(rig, token, second)]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 429]);
  const accepted = responses.find((response) => response.status === 200)!;
  assert.ok(accepted.body.receiptId);
  assert.equal((await waitForReceipt(rig, token, accepted.body.receiptId)).outcome, 'SUCCEEDED');
  assert.equal(groupSends(rig.telegram).length, 1);
  assert.equal(notionCreates(rig.notion).length, 1);
});

test('forget and re-pair cannot reset the global cap', async () => {
  const rig = await rigWith({ DEMO_DAILY_WRITE_LIMIT: '1', DEMO_PRINCIPAL_DAILY_WRITE_LIMIT: '1' });
  const owner = await pairOwner(rig, OWNER);
  const first = await makeProposal(rig, owner.token, 'owner quota write', 'received');
  assert.equal((await confirmReply(rig, owner.token, first)).status, 200);
  assert.equal((await waitForReceipt(rig, owner.token, first.id)).outcome, 'SUCCEEDED');
  await sendPrivate(rig, '/forget');
  const repaired = await pairOwner(rig, OWNER);
  const stillGlobal = await makeProposal(rig, repaired.token, 'global cap survives re-pair', 'received');
  assert.equal((await confirmReply(rig, repaired.token, stillGlobal)).status, 429);
  assert.equal(groupSends(rig.telegram).length, 1);
});

function proposalOf(response: TurnResponse): ProposalDto {
  assert.equal(response.status, 'PROPOSAL');
  if (response.status !== 'PROPOSAL') throw new Error('expected a proposal');
  return response.proposal;
}

async function flowDraft(flow: Flow, user: User, templateId = 'received'): Promise<ProposalDto> {
  const item = flow.addItem(user, { text: 'Synthetic quota request' });
  return proposalOf(await flow.proposals.createTurn(user.auth, { kind: 'TEMPLATE', itemId: item.id, templateId }));
}

function limited(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'RATE_LIMITED';
}

function confirmFlow(flow: Flow, user: User, proposal: ProposalDto) {
  return flow.proposals.confirm(user.auth, proposal.id, confirmBody(proposal));
}

test('personal rejection leaves global budget available to another principal', async () => {
  const flow = createFlow({ env: { DEMO_DAILY_WRITE_LIMIT: '3', DEMO_PRINCIPAL_DAILY_WRITE_LIMIT: '2' } });
  try {
    const alice = flow.addUser();
    const bob = flow.addUser();
    confirmFlow(flow, alice, await flowDraft(flow, alice, 'ack_and_task'));
    const aliceOver = await flowDraft(flow, alice);
    assert.throws(() => confirmFlow(flow, alice, aliceOver), limited);
    confirmFlow(flow, bob, await flowDraft(flow, bob));
    const bobOver = await flowDraft(flow, bob);
    assert.throws(() => confirmFlow(flow, bob, bobOver), limited);
    assert.equal(flow.count('outbox_steps'), 3);
  } finally {
    flow.close();
  }
});

test('a valid unconfirmed proposal gains budget at UTC midnight, not at the profile timezone midnight', async () => {
  const flow = createFlow({ env: { DEMO_DAILY_WRITE_LIMIT: '1', DEMO_PRINCIPAL_DAILY_WRITE_LIMIT: '1' } });
  try {
    flow.clock.set('2026-11-25T23:59:30Z');
    const user = flow.addUser({ timezone: 'Pacific/Honolulu' });
    confirmFlow(flow, user, await flowDraft(flow, user));
    const next = await flowDraft(flow, user);
    assert.throws(() => confirmFlow(flow, user, next), limited);
    flow.clock.advance(30_000);
    confirmFlow(flow, user, next);
    const third = await flowDraft(flow, user);
    assert.throws(() => confirmFlow(flow, user, third), limited);
    assert.equal(flow.count('outbox_steps'), 2);
  } finally {
    flow.close();
  }
});

test('AI and template proposals consume the same write budget', async () => {
  const flow = createFlow({ env: { DEMO_DAILY_WRITE_LIMIT: '2' } });
  try {
    const user = flow.addUser();
    confirmFlow(flow, user, await flowDraft(flow, user));
    flow.fakes.planner.handler = (input) => ({
      ok: true,
      plan: {
        steps: [{ type: 'telegram.reply', targetRef: input.targets[0]!.targetRef, text: 'Synthetic reply' }],
        evidenceRefs: [input.evidence[0]!.ref],
        ambiguityFlags: [],
        needsClarification: false,
      },
    });
    const item = flow.addItem(user, { text: 'Synthetic AI quota request' });
    const ai = proposalOf(await flow.proposals.createTurn(user.auth, { kind: 'TEXT', itemId: item.id, text: 'Acknowledge this request' }));
    confirmFlow(flow, user, ai);
    assert.equal(flow.fakes.planner.calls.length, 1);
    const next = await flowDraft(flow, user);
    assert.throws(() => confirmFlow(flow, user, next), limited);
    assert.equal(flow.count('outbox_steps'), 2);
  } finally {
    flow.close();
  }
});

test('accepted quota reservation and idempotent replay survive a SQLite application restart', async () => {
  const flow = createFlow({ env: { DEMO_DAILY_WRITE_LIMIT: '1', DEMO_PRINCIPAL_DAILY_WRITE_LIMIT: '1' } });
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-quota-restart-'));
  try {
    const user = flow.addUser();
    const accepted = await flowDraft(flow, user);
    const next = await flowDraft(flow, user);
    const databasePath = join(dir, 'app.db');
    // Seed identity and drafts only. The actual confirmation and budget write happen on the file database.
    flow.db.prepare('VACUUM INTO ?').run(databasePath);
    const options = { config: { ...flow.config, databasePath }, clock: flow.clock, logger: flow.logger, adapters: flow.adapters };
    const first = createApp(options);
    try {
      const auth = first.deps.services.sessions.authenticate(user.token);
      assert.ok(auth);
      first.deps.services.proposals.confirm(auth, accepted.id, confirmBody(accepted));
    } finally {
      await first.close();
    }
    const reopened = createApp(options);
    try {
      const auth = reopened.deps.services.sessions.authenticate(user.token);
      assert.ok(auth);
      assert.equal(reopened.deps.services.proposals.confirm(auth, accepted.id, confirmBody(accepted)).receiptId, accepted.id);
      assert.throws(() => reopened.deps.services.proposals.confirm(auth, next.id, confirmBody(next)), limited);
      assert.equal(reopened.deps.services.proposals.get(auth, next.id).nonce, next.nonce);
      assert.equal(reopened.deps.db.prepare('SELECT count(*) AS n FROM outbox_steps').get()!.n, 1);
    } finally {
      await reopened.close();
    }
  } finally {
    flow.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
