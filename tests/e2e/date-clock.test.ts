// Regression for E2E fixtures whose relative due dates must use the app's injected clock.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { ItemDetailResponse, TurnResponse } from '../../contracts/api.types.ts';
import { createTestClock } from '../../src/agsemo/core/clock.ts';
import { confirmBody, groupSends, notionCreates, startRig, pairOwner, sendHandoff, waitForInboxItem } from './rig.ts';
import type { Rig } from './rig.ts';

const rigs: Rig[] = [];
afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

async function turnForFriday(rig: Rig, text = 'Please send the launch checklist by Friday'): Promise<TurnResponse> {
  const { token } = await pairOwner(rig);
  await sendHandoff(rig, text);
  const item = await waitForInboxItem(rig, token);
  const reply = await rig.request<TurnResponse>('POST', '/v1/turns', {
    token,
    body: { kind: 'TEMPLATE', itemId: item.id, templateId: 'ack_and_task' },
  });
  assert.equal(reply.status, 200);
  return reply.body;
}

test('E2E fixture clock keeps future weekday due dates valid and rejects them after expiry', async () => {
  const rig = await startRig();
  rigs.push(rig);

  // Monday 23 November gives "by Friday" a valid same-week deadline.
  assert.equal(rig.clock.now().toISOString(), '2026-11-23T10:00:00.000Z');
  const valid = await turnForFriday(rig);
  assert.equal(valid.status, 'PROPOSAL', 'a future weekday deadline permits the normal proposal flow');

  // A delayed Telegram update can arrive after its explicit due date. The app must still reject it.
  rig.clock.set('2026-11-28T00:00:00.000Z');
  const expired = await turnForFriday(rig, 'Please send the expired launch checklist by 2026-11-27');
  assert.equal(expired.status, 'NEEDS_CLARIFICATION', 'an expired due date still requires clarification');
  if (expired.status === 'NEEDS_CLARIFICATION') {
    assert.match(expired.question, /already passed|past/i);
  }
});

test('E2E helpers follow a distant injected clock, and expired proposals enqueue no writes', async () => {
  // This selected date catches a fixture helper that silently falls back to DEFAULT_DATE.
  const clock = createTestClock('2030-03-04T10:00:00.000Z'); // Monday
  const rig = await startRig({ clock });
  rigs.push(rig);

  const { token } = await pairOwner(rig);
  await sendHandoff(rig, 'Please send the launch checklist by Friday');
  const item = await waitForInboxItem(rig, token);
  const detail = await rig.request<ItemDetailResponse>('GET', `/v1/items/${item.id}`, { token });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.item.receivedAt, '2030-03-04T10:00:00.000Z', 'the handoff timestamp follows the injected clock');
  assert.match(detail.body.item.dueAt ?? '', /^2030-03-08T/, 'relative Friday resolves in the injected week');

  const drafted = await rig.request<TurnResponse>('POST', '/v1/turns', {
    token,
    body: { kind: 'TEMPLATE', itemId: item.id, templateId: 'ack_and_task' },
  });
  assert.equal(drafted.body.status, 'PROPOSAL');
  if (drafted.body.status !== 'PROPOSAL') return;
  const proposal = drafted.body.proposal;

  clock.advance(120_001);
  const late = await rig.request<{ error: { code: string } }>('POST', `/v1/proposals/${proposal.id}/confirm`, {
    token,
    body: confirmBody(proposal),
  });
  assert.equal(late.status, 410);
  assert.equal(late.body.error.code, 'PROPOSAL_EXPIRED');
  assert.equal(notionCreates(rig.notion).length, 0, 'expired confirmation creates no Notion task');
  assert.equal(groupSends(rig.telegram).length, 0, 'expired confirmation sends no Telegram reply');
});
