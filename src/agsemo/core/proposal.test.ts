import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CandidatePlan, ResolvedTarget } from '../../../contracts/agsemo.types.ts';
import { computeProposalHash } from './canonical.ts';
import {
  buildAttribution,
  buildProposal,
  canTransition,
  clipUtf16Units,
  decideConfirm,
  instantToLocalDue,
  localDueToInstant,
  normalizeText,
  ProposalBuildError,
  proposalFingerprint,
} from './proposal.ts';
import type { BuildProposalInput, ConfirmSubject } from './proposal.ts';
import { validateWorkProposal, validateWorkProposalSchema } from './validate.ts';

const target: ResolvedTarget = {
  targetRef: 'tgt_demo',
  kind: 'telegram_chat',
  chatId: '-1001234567890',
  threadId: '77',
  replyToMessageId: '42',
  label: 'Orion team / handoff',
};

const plan: CandidatePlan = {
  steps: [
    { type: 'notion.create_task', title: 'Follow up: send the demo', due: null },
    { type: 'telegram.reply', targetRef: 'tgt_demo', text: 'Got it. I will take care of this.' },
  ],
  evidenceRefs: ['ev_1'],
  ambiguityFlags: [],
  needsClarification: false,
};

function input(overrides: Partial<BuildProposalInput> = {}): BuildProposalInput {
  return {
    id: 'prop_1',
    ownerId: 'prn_1',
    workspaceId: 'ws_1',
    workItemId: 'wi_1',
    revision: 1,
    plan,
    sourceRevisions: [{ source: 'telegram', externalId: '-1001234567890:42', revision: 1 }],
    targets: [target, { ...target, targetRef: 'tgt_other', label: 'Other' }],
    ownerDisplayName: 'Demo Owner',
    timezone: 'Europe/Berlin',
    project: null,
    sourceUrl: 'https://t.me/c/1234567890/42',
    now: new Date('2026-11-25T10:00:00.000Z'),
    ttlSeconds: 120,
    policyVersion: 'work-p0-1',
    ...overrides,
  };
}

test('buildProposal sets every server-owned field and passes the work pack validator', () => {
  const proposal = buildProposal(input());
  assert.equal(validateWorkProposal(proposal).ok, true);
  assert.equal(proposal.createdAt, '2026-11-25T10:00:00.000Z');
  assert.equal(proposal.expiresAt, '2026-11-25T10:02:00.000Z');
  assert.equal(proposal.canonicalHash, computeProposalHash(proposal));
  assert.deepEqual(proposal.resolvedTargets, [target], 'only the target a step uses is carried');
  assert.deepEqual(proposal.steps.map((step) => step.type), ['notion.create_task', 'telegram.reply']);
});

test('the Telegram text ends with the attribution as its own paragraph', () => {
  const proposal = buildProposal(input());
  const reply = proposal.steps[1]!;
  assert.equal(reply.type, 'telegram.reply');
  if (reply.type !== 'telegram.reply') return;
  assert.equal(reply.attribution, 'Sent by the agsemo bot on approval of Demo Owner.');
  assert.equal(reply.text, `Got it. I will take care of this.\n\n${reply.attribution}`);
});

test('an attribution already present in the plan text is not doubled', () => {
  const text = `Done.\n\n${buildAttribution('Demo Owner')}`;
  const proposal = buildProposal(
    input({ plan: { ...plan, steps: [{ type: 'telegram.reply', targetRef: 'tgt_demo', text }] } }),
  );
  const reply = proposal.steps[0]!;
  assert.equal(reply.type === 'telegram.reply' && reply.text, text);
});

test('the owner name is made safe for the attribution line', () => {
  assert.equal(buildAttribution(null), 'Sent by the agsemo bot on approval of the paired user.');
  assert.equal(buildAttribution('  A\nB\u0000  C '), 'Sent by the agsemo bot on approval of A B C.');
  assert.ok(buildAttribution('x'.repeat(500)).length < 120);
});

test('a due date is null unless the plan carries one', () => {
  const none = buildProposal(input());
  const step = none.steps[0]!;
  assert.equal(step.type === 'notion.create_task' && step.due, null);
  const dated = buildProposal(
    input({ plan: { ...plan, steps: [{ type: 'notion.create_task', title: 'Task', due: '2026-11-27T16:00' }] } }),
  );
  const due = dated.steps[0]!;
  assert.deepEqual(due.type === 'notion.create_task' && due.due, { at: '2026-11-27T15:00:00.000Z', timezone: 'Europe/Berlin' });
});

test('a date without time becomes the last minute of that local day', () => {
  assert.equal(localDueToInstant('2026-11-30', 'Europe/Berlin'), '2026-11-30T22:59:00.000Z');
});

test('local times map to instants across time zone rules', () => {
  assert.equal(localDueToInstant('2026-07-01T09:00', 'Europe/Berlin'), '2026-07-01T07:00:00.000Z');
  assert.equal(localDueToInstant('2026-11-27T16:00', 'America/New_York'), '2026-11-27T21:00:00.000Z');
  assert.equal(localDueToInstant('2026-11-27T16:00', 'UTC'), '2026-11-27T16:00:00.000Z');
  assert.equal(localDueToInstant('2026-11-27T16:00', 'Asia/Kolkata'), '2026-11-27T10:30:00.000Z');
});

test('a time that happens twice takes the earlier instant, a time that never happens moves ahead', () => {
  assert.equal(localDueToInstant('2026-10-25T02:30', 'Europe/Berlin'), '2026-10-25T00:30:00.000Z');
  assert.equal(localDueToInstant('2026-03-29T02:30', 'Europe/Berlin'), '2026-03-29T01:30:00.000Z');
});

test('instantToLocalDue is the inverse of localDueToInstant', () => {
  const instant = '2026-11-27T15:00:00.000Z';
  assert.equal(instantToLocalDue(instant, 'Europe/Berlin'), '2026-11-27T16:00:00');
  assert.equal(localDueToInstant(instantToLocalDue(instant, 'Europe/Berlin'), 'Europe/Berlin'), instant);
  assert.throws(() => localDueToInstant('2026-02-30', 'UTC'), RangeError);
});

test('an unknown targetRef is refused before anything is built', () => {
  const bad: CandidatePlan = { ...plan, steps: [{ type: 'telegram.reply', targetRef: 'tgt_foreign', text: 'Hi' }] };
  assert.throws(
    () => buildProposal(input({ plan: bad })),
    (error: unknown) => error instanceof ProposalBuildError && error.code === 'TARGET_UNKNOWN',
  );
});

test('a plan that needs clarification, a long ttl and an unknown zone cannot be built', () => {
  assert.throws(() => buildProposal(input({ plan: { ...plan, steps: [], needsClarification: true } })), ProposalBuildError);
  assert.throws(() => buildProposal(input({ ttlSeconds: 121 })), ProposalBuildError);
  assert.throws(() => buildProposal(input({ timezone: 'Mars/Base' })), ProposalBuildError);
});

test('a source link that is not a public Telegram link is dropped', () => {
  const proposal = buildProposal(input({ sourceUrl: 'https://evil.example/x' }));
  const step = proposal.steps[0]!;
  assert.equal(step.type === 'notion.create_task' && step.sourceUrl, null);
});

test('titles are one line and text is normalized', () => {
  const proposal = buildProposal(
    input({
      plan: {
        ...plan,
        steps: [{ type: 'notion.create_task', title: 'Café\n  report', due: null }],
      },
    }),
  );
  const step = proposal.steps[0]!;
  assert.equal(step.type === 'notion.create_task' && step.title, 'Café report');
});

test('bidirectional and zero-width format characters never reach a title or the reply text', () => {
  const hidden = '\u202E\u200B\u2066\uFEFF\u2060';
  const proposal = buildProposal(
    input({
      plan: {
        ...plan,
        steps: [
          { type: 'notion.create_task', title: `Pay${hidden} invoice`, due: null },
          { type: 'telegram.reply', targetRef: 'tgt_demo', text: `Done${hidden}.` },
        ],
      },
    }),
  );
  const [task, reply] = proposal.steps;
  assert.equal(task!.type === 'notion.create_task' && task!.title, 'Pay invoice');
  assert.ok(reply!.type === 'telegram.reply' && reply!.text.startsWith('Done.'));
  assert.equal(JSON.stringify(proposal).match(/[\u202E\u200B\u2066\uFEFF\u2060]/), null);
  // Joiners that emoji and some scripts need stay.
  assert.equal(normalizeText('a\u200Db\u200Cc'), 'a\u200Db\u200Cc');
  // A step that still carries one is refused by the schema, not only cleaned by the builder.
  const dirty = structuredClone(proposal);
  const dirtyTask = dirty.steps[0]!;
  if (dirtyTask.type === 'notion.create_task') dirtyTask.title = 'Pay\u202E invoice';
  assert.deepEqual(validateWorkProposalSchema(proposal), []);
  assert.ok(validateWorkProposalSchema(dirty).length > 0);
});

test('the fingerprint ignores generated ids and times but not content', () => {
  const a = buildProposal(input());
  const b = buildProposal(input({ now: new Date('2026-11-25T10:00:30.000Z') }));
  assert.notEqual(a.canonicalHash, b.canonicalHash);
  assert.equal(proposalFingerprint(a), proposalFingerprint(b));
  const text = buildProposal(
    input({ plan: { ...plan, steps: [plan.steps[0]!, { type: 'telegram.reply', targetRef: 'tgt_demo', text: 'Other' }] } }),
  );
  const due = buildProposal(input({ plan: { ...plan, steps: [{ ...plan.steps[0]!, due: '2026-11-27' } as never, plan.steps[1]!] } }));
  const to = buildProposal(input({ plan: { ...plan, steps: [plan.steps[0]!, { ...plan.steps[1]!, targetRef: 'tgt_other' } as never] } }));
  const evidence = buildProposal(input({ sourceRevisions: [{ source: 'telegram', externalId: '-1001234567890:42', revision: 2 }] }));
  const only = buildProposal(input({ plan: { ...plan, steps: [plan.steps[1]!] } }));
  const prints = new Set([a, text, due, to, evidence, only].map(proposalFingerprint));
  assert.equal(prints.size, 6, 'text, due, target, evidence revision and step set each change the fingerprint');
});

const subject: ConfirmSubject = {
  state: 'AWAITING_CONFIRMATION',
  revision: 2,
  canonicalHash: 'a'.repeat(64),
  nonce: 'nonce-current',
  nonceUsedAt: null,
  expiresAt: '2026-11-25T10:02:00.000Z',
};
const attempt = { revision: 2, hash: 'a'.repeat(64), nonce: 'nonce-current' };
const at = (iso: string) => Date.parse(iso);

test('a matching confirm inside the lifetime is accepted', () => {
  assert.deepEqual(decideConfirm(subject, attempt, at('2026-11-25T10:01:59.999Z')), { kind: 'ACCEPT' });
});

test('P0-08 a confirm at or after the expiry is rejected and the proposal moves to EXPIRED', () => {
  for (const when of ['2026-11-25T10:02:00.000Z', '2026-11-25T10:02:01.000Z']) {
    const decision = decideConfirm(subject, attempt, at(when));
    assert.equal(decision.kind, 'REJECT');
    if (decision.kind === 'REJECT') {
      assert.equal(decision.code, 'PROPOSAL_EXPIRED');
      assert.equal(decision.moveTo, 'EXPIRED');
    }
  }
});

test('P0-07 an old revision, hash or nonce is rejected as stale', () => {
  const when = at('2026-11-25T10:00:30.000Z');
  for (const wrong of [{ revision: 1 }, { hash: 'b'.repeat(64) }, { nonce: 'nonce-old' }]) {
    const decision = decideConfirm(subject, { ...attempt, ...wrong }, when);
    assert.equal(decision.kind === 'REJECT' && decision.code, 'PROPOSAL_STALE');
  }
});

test('a repeated confirm is a replay, a different one after confirmation is stale', () => {
  const used = { ...subject, state: 'CONFIRMED' as const, nonceUsedAt: '2026-11-25T10:00:10.000Z' };
  const later = at('2026-11-25T10:05:00.000Z');
  assert.deepEqual(decideConfirm(used, attempt, later), { kind: 'REPLAY' });
  assert.deepEqual(decideConfirm({ ...used, state: 'SUCCEEDED' }, attempt, later), { kind: 'REPLAY' });
  const other = decideConfirm(used, { ...attempt, nonce: 'another' }, later);
  assert.equal(other.kind === 'REJECT' && other.code, 'PROPOSAL_STALE');
});

test('dead states give their own codes', () => {
  const when = at('2026-11-25T10:00:30.000Z');
  const code = (state: ConfirmSubject['state']) => {
    const decision = decideConfirm({ ...subject, state }, attempt, when);
    return decision.kind === 'REJECT' ? decision.code : decision.kind;
  };
  assert.equal(code('EXPIRED'), 'PROPOSAL_EXPIRED');
  assert.equal(code('INVALIDATED'), 'PROPOSAL_INVALIDATED');
  assert.equal(code('CANCELLED'), 'PROPOSAL_NOT_CONFIRMABLE');
  assert.equal(code('DRAFT'), 'PROPOSAL_NOT_CONFIRMABLE');
});

test('the lifecycle only moves forward', () => {
  assert.equal(canTransition('AWAITING_CONFIRMATION', 'CONFIRMED'), true);
  assert.equal(canTransition('CONFIRMED', 'EXECUTING'), true);
  assert.equal(canTransition('EXECUTING', 'PARTIAL'), true);
  assert.equal(canTransition('EXPIRED', 'CONFIRMED'), false);
  assert.equal(canTransition('CANCELLED', 'AWAITING_CONFIRMATION'), false);
  assert.equal(canTransition('SUCCEEDED', 'EXECUTING'), false);
});

test('an explicit due instant keeps its meaning inside the repeated daylight-saving hour', () => {
  const withDefault = (defaultDueAt: string | null) =>
    buildProposal(input({ plan: { ...plan, steps: [plan.steps[0]!, plan.steps[1]!] }, defaultDueAt })).steps[0]!;
  // 01:30 UTC is the second 02:30 in Berlin on the night clocks go back. A round trip through wall time
  // would pick the first one, an hour earlier.
  const step = withDefault('2026-10-25T01:30:00.000Z');
  assert.deepEqual(step.type === 'notion.create_task' && step.due, { at: '2026-10-25T01:30:00.000Z', timezone: 'Europe/Berlin' });
  assert.equal(localDueToInstant(instantToLocalDue('2026-10-25T01:30:00.000Z', 'Europe/Berlin'), 'Europe/Berlin'), '2026-10-25T00:30:00.000Z');
  const none = withDefault(null);
  assert.equal(none.type === 'notion.create_task' && none.due, null);
  const planned = buildProposal(
    input({
      plan: { ...plan, steps: [{ type: 'notion.create_task', title: 'T', due: '2026-11-27T16:00' }, plan.steps[1]!] },
      defaultDueAt: '2026-10-25T01:30:00.000Z',
    }),
  ).steps[0]!;
  assert.equal(planned.type === 'notion.create_task' && planned.due?.at, '2026-11-27T15:00:00.000Z', 'a due the plan carries wins');
});

test('clipUtf16Units never exceeds the limit and never splits a surrogate pair', () => {
  assert.equal(clipUtf16Units('abc', 5), 'abc');
  assert.equal(clipUtf16Units('abcdef', 4), 'abcd');
  assert.equal(clipUtf16Units('ab\u{1F600}cd', 3), 'ab', 'a pair that would be cut in half is dropped');
  assert.equal(clipUtf16Units('ab\u{1F600}cd', 4), 'ab\u{1F600}');
});

test('a proposal the outbox could not queue is refused when it is built', () => {
  // 150 code points but 300 UTF-16 units: the schema accepts it, the outbox payload does not.
  const emojiTitle = '\u{1F600}'.repeat(150);
  const text = '\u{1F600}'.repeat(2100);
  const long = (steps: CandidatePlan['steps']) => () => buildProposal(input({ plan: { ...plan, steps } }));
  assert.throws(long([{ type: 'notion.create_task', title: emojiTitle, due: null }, plan.steps[1]!]), ProposalBuildError);
  assert.throws(long([{ type: 'telegram.reply', targetRef: 'tgt_demo', text }]), ProposalBuildError);
  const within = buildProposal(input({ plan: { ...plan, steps: [{ type: 'notion.create_task', title: '\u{1F600}'.repeat(100), due: null }, plan.steps[1]!] } }));
  assert.equal(within.steps.length, 2);
});
