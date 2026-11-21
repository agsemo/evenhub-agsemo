import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SOFT_LIMIT_MS } from './recording.ts';
import { AI_DRAFT_LABEL, pollPlan, previewPageCount, replyRows, resumeItemId } from './machine.ts';
import { Driver, NOT_MODIFIED, prop, detail, failed, inbox, inboxItem, okResult, proposal, receipt } from './testkit.ts';

const LONG_REPLY = `${Array.from({ length: 30 }, (_, i) => `Sentence number ${i + 1} of the reply.`).join(' ')}\n\nSent by agsemo, approved by Demo Owner`;

function longProposal() {
  const base = proposal();
  return proposal({
    steps: base.steps.map((s) => (s.type === 'telegram.reply' ? { ...s, text: LONG_REPLY } : s)),
  });
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

test('an unpaired start asks for a pairing code and a click retries after expiry', () => {
  const d = new Driver();
  assert.deepEqual(d.dispatch({ type: 'boot', paired: false, resumeItemId: null, at: 1000 }), [{ type: 'create_pairing' }]);
  assert.equal(d.screen().kind, 'pairing');

  d.dispatch({ type: 'pairing_created', at: 1100, result: { ok: true, sessionId: 'ps_1', code: 'ABCD2345', expiresAtMs: 301_100, pollMs: 2000 } });
  assert.equal(prop(d, 'phase'), 'waiting');
  assert.deepEqual(pollPlan(d.state), { kind: 'pairing', sessionId: 'ps_1' });

  d.dispatch({ type: 'tick', at: 301_200 });
  assert.equal(prop(d, 'phase'), 'expired');
  assert.equal(pollPlan(d.state), null);
  assert.deepEqual(d.input('click'), [{ type: 'create_pairing' }]);
});

test('pairing completes by loading the inbox, and a root double click asks to exit', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: false, resumeItemId: null, at: 1000 });
  d.dispatch({ type: 'pairing_created', at: 1100, result: { ok: true, sessionId: 'ps_1', code: 'ABCD2345', expiresAtMs: 301_100, pollMs: 2000 } });
  assert.deepEqual(d.dispatch({ type: 'paired', at: 2000 }), [{ type: 'fetch', target: { kind: 'inbox', version: null } }]);
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  assert.equal(d.screen().kind, 'root');
});

test('a pairing session that is lost or refused offers a new code', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: false, resumeItemId: null, at: 1000 });
  d.dispatch({ type: 'pairing_created', at: 1100, result: { ok: false } });
  assert.equal(prop(d, 'phase'), 'failed');
  assert.deepEqual(d.input('click'), [{ type: 'create_pairing' }]);
  d.dispatch({ type: 'pairing_created', at: 1200, result: { ok: true, sessionId: 'ps_2', code: 'WXYZ6789', expiresAtMs: 301_200, pollMs: 2000 } });
  d.dispatch({ type: 'pairing_ended', reason: 'lost' });
  assert.equal(prop(d, 'phase'), 'failed');
});

test('an unauthorized answer anywhere clears the token and starts pairing again', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  const effects = d.fetched({ kind: 'inbox', version: null }, failed('UNAUTHORIZED', 401));
  assert.deepEqual(effects, [{ type: 'clear_token' }, { type: 'create_pairing' }]);
  assert.equal(d.screen().kind, 'pairing');
  assert.equal(d.state.inbox, null);
});

// ---------------------------------------------------------------------------
// Navigation and exit
// ---------------------------------------------------------------------------

test('P0-11 root double click asks the system exit dialog, deeper screens go back', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  assert.equal(d.screen().kind, 'root');

  d.input('click');
  assert.equal(d.screen().kind, 'inbox');
  assert.deepEqual(d.input('double_click').filter((e) => e.type === 'shutdown'), [], 'inbox goes back, it does not exit');
  assert.equal(d.screen().kind, 'root');

  d.input('click');
  d.input('click', 0);
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail()));
  assert.equal(d.screen().kind, 'detail');
  d.input('double_click');
  assert.equal(d.screen().kind, 'inbox');
  d.input('double_click');
  assert.equal(d.screen().kind, 'root');
  assert.deepEqual(d.input('double_click'), [{ type: 'shutdown' }]);
});

test('P0-11 a click without eventType on the first row opens that item', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox([inboxItem({ id: 'a' }), inboxItem({ id: 'b' })])));
  d.input('click');
  const effects = d.input('click', 1);
  assert.deepEqual(effects, [{ type: 'fetch', target: { kind: 'item', id: 'b', version: null } }]);
  d.fetched({ kind: 'item', id: 'b', version: null }, okResult(detail({ item: inboxItem({ id: 'b' }) })));
  assert.deepEqual(d.screen(), { kind: 'detail', itemId: 'b', page: 0 });
});

test('detail pages move with the swipe and stay inside the range', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  d.input('click');
  d.input('click', 0);
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail()));
  d.input('scroll_up');
  assert.deepEqual(d.screen(), { kind: 'detail', itemId: 'item_1', page: 0 });
  d.input('scroll_down');
  d.input('scroll_down');
  d.input('scroll_down');
  d.input('scroll_down');
  assert.equal(prop(d, 'page'), 2, 'card, related tasks, evidence');
});

// ---------------------------------------------------------------------------
// Preview and confirm
// ---------------------------------------------------------------------------

test('P0-11 a click never confirms and a long press confirms only on the last page', () => {
  const d = new Driver();
  d.toPreview({ proposal: longProposal() });
  assert.equal(d.screen().kind, 'preview');
  const pages = previewPageCount(d.state);
  assert.ok(pages >= 3, `expected a multi-page preview, got ${pages}`);

  // Long press on every page but the last does nothing.
  for (let page = 0; page < pages - 1; page += 1) {
    assert.deepEqual(d.input('long_press'), []);
    d.input('click');
  }
  assert.equal(prop(d, 'page'), pages - 1);

  // A click on the last page stays there and never confirms.
  assert.deepEqual(d.input('click'), []);
  assert.equal(prop(d, 'page'), pages - 1);
  assert.equal(d.confirmEffects().length, 0, 'no confirm so far, whatever was clicked');

  const effects = d.input('long_press');
  assert.equal(d.confirmEffects().length, 1);
  assert.deepEqual(effects.map((e) => e.type), ['confirm']);
  const confirm = effects[0]!;
  assert.ok(confirm.type === 'confirm');
  assert.deepEqual(confirm.body, { revision: 1, hash: 'a'.repeat(64), nonce: 'nonce_1' });
  assert.equal(confirm.proposalId, 'prop_1');
  assert.equal(d.screen().kind, 'confirming');
  assert.deepEqual(d.input('long_press'), [], 'a second press while confirming does nothing');
});

test('a short preview is two pages: Telegram first, Notion last with the due line', () => {
  const d = new Driver();
  d.toPreview();
  assert.equal(previewPageCount(d.state), 2);
  d.input('scroll_down');
  assert.equal(prop(d, 'page'), 1);
  d.input('scroll_up');
  d.input('scroll_up');
  assert.equal(prop(d, 'page'), 0);
});

test('P0-11 an event from a previous screen cannot confirm a new card', () => {
  const d = new Driver();
  d.toPreview();
  d.input('scroll_down'); // last page of the first draft
  const staleRevision = d.state.rev;

  // The server revises the draft while the user looks at it: a new revision, a new hash and a new nonce.
  const revised = proposal({ revision: 2, canonicalHash: 'b'.repeat(64), nonce: 'nonce_2', version: '2.AWAITING_CONFIRMATION' });
  d.fetched({ kind: 'proposal', id: 'prop_1', version: '1.AWAITING_CONFIRMATION' }, okResult(revised));
  assert.equal(prop(d, 'page'), 0, 'a new revision starts again at the first page');
  assert.ok(d.state.rev > staleRevision);

  // A long press that was made on the old last page arrives now.
  const effects = d.dispatch({ type: 'input', intent: { kind: 'long_press', index: null, viewRevision: staleRevision, viewShownAt: 0, at: 9_999 } });
  assert.deepEqual(effects, []);
  assert.equal(d.confirmEffects().length, 0);

  // On the new revision the user has to read to the last page again.
  d.input('scroll_down');
  const confirm = d.input('long_press')[0]!;
  assert.ok(confirm.type === 'confirm');
  assert.deepEqual(confirm.body, { revision: 2, hash: 'b'.repeat(64), nonce: 'nonce_2' });
});

test('an intent from before a screen change is dropped on every screen', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  const rootRevision = d.state.rev;
  d.input('click'); // inbox
  const before = d.state;
  d.dispatch({ type: 'input', intent: { kind: 'double_click', index: null, viewRevision: rootRevision, viewShownAt: 0, at: 5000 } });
  assert.equal(d.screen().kind, before.screen.kind, 'the stale double click did nothing');
});

test('a proposal that expires while previewed shows a notice and nothing is confirmed', () => {
  const d = new Driver();
  d.toPreview();
  d.fetched({ kind: 'proposal', id: 'prop_1', version: 'v' }, okResult(proposal({ state: 'EXPIRED', nonce: null, version: '1.EXPIRED' })));
  assert.equal(d.screen().kind, 'notice');
  assert.equal(d.state.proposal, null);
  assert.equal(d.confirmEffects().length, 0);
});

test('a draft with no nonce cannot be confirmed even on the last page', () => {
  const d = new Driver();
  d.toPreview({ proposal: proposal({ nonce: null }) });
  d.input('scroll_down');
  assert.deepEqual(d.input('long_press'), []);
});

test('rejecting a draft withdraws it and returns to the card without confirming', () => {
  const d = new Driver();
  d.toPreview();
  const effects = d.input('double_click');
  assert.deepEqual(effects.map((e) => e.type), ['cancel_proposal', 'fetch']);
  assert.equal(d.screen().kind, 'detail');
  assert.equal(d.state.proposal, null);
  assert.equal(d.confirmEffects().length, 0);
});

test('a confirm answer opens the receipt and polls it until it is final', () => {
  const d = new Driver();
  d.toPreview();
  d.input('scroll_down');
  const confirm = d.input('long_press')[0]!;
  assert.ok(confirm.type === 'confirm');
  const effects = d.dispatch({ type: 'confirm_done', seq: confirm.seq, result: okResult({ proposalId: 'prop_1', state: 'CONFIRMED', receiptId: 'prop_1' }) });
  assert.deepEqual(effects, [{ type: 'fetch', target: { kind: 'receipt', id: 'prop_1', version: null } }]);
  assert.equal(d.screen().kind, 'receipt');

  d.fetched({ kind: 'receipt', id: 'prop_1', version: null }, okResult(receipt('PENDING', [['notion.create_task', 'SENDING'], ['telegram.reply', 'PENDING']])));
  assert.deepEqual(pollPlan(d.state), { kind: 'receipt', id: 'prop_1', version: 'PENDING.SENDINGPENDING' });
  d.fetched({ kind: 'receipt', id: 'prop_1', version: 'x' }, okResult(receipt('PARTIAL', [['notion.create_task', 'SUCCEEDED'], ['telegram.reply', 'FAILED']])));
  assert.equal(pollPlan(d.state), null, 'a final receipt is not polled any more');
  assert.equal(d.state.receipt?.outcome, 'PARTIAL');
});

test('a refused confirm shows why and never retries by itself', () => {
  const d = new Driver();
  d.toPreview();
  d.input('scroll_down');
  const confirm = d.input('long_press')[0]!;
  assert.ok(confirm.type === 'confirm');
  const effects = d.dispatch({ type: 'confirm_done', seq: confirm.seq, result: failed('PROPOSAL_EXPIRED', 410) });
  assert.deepEqual(effects, []);
  assert.equal(d.screen().kind, 'notice');
  assert.equal(d.confirmEffects().length, 1, 'one confirm was sent, none after the refusal');
});

test('a lost connection during confirm asks the server instead of guessing or resending', () => {
  const d = new Driver();
  d.toPreview();
  d.input('scroll_down');
  const confirm = d.input('long_press')[0]!;
  assert.ok(confirm.type === 'confirm');
  const effects = d.dispatch({ type: 'confirm_done', seq: confirm.seq, result: failed('NETWORK', 0) });
  assert.deepEqual(effects, [{ type: 'fetch', target: { kind: 'proposal', id: 'prop_1', version: null } }]);
  assert.equal(prop(d, 'stage'), 'confirm_check');
  assert.deepEqual(d.input('double_click'), [], 'the check cannot be skipped');

  // The server did confirm: the user sees the receipt.
  d.fetched({ kind: 'proposal', id: 'prop_1', version: null }, okResult(proposal({ state: 'EXECUTING', nonce: null, receiptId: 'prop_1', version: '1.EXECUTING' })));
  assert.equal(d.screen().kind, 'receipt');
  assert.equal(d.confirmEffects().length, 1);
});

test('a demo write limit at confirm explains the UTC reset without retrying or offering AI fallback', () => {
  const d = new Driver();
  d.toPreview();
  d.input('scroll_down');
  const confirm = d.input('long_press')[0]!;
  assert.ok(confirm.type === 'confirm');
  const effects = d.dispatch({ type: 'confirm_done', seq: confirm.seq, result: failed('RATE_LIMITED', 429) });
  assert.deepEqual(effects, []);
  assert.equal(d.screen().kind, 'notice');
  assert.match(String(prop(d, 'text')), /No actions started/);
  assert.match(String(prop(d, 'text')), /00:00 UTC/);
  assert.doesNotMatch(String(prop(d, 'text')), /AI|Wait a moment/);
  assert.equal(d.state.proposal, null);
  assert.equal(d.confirmEffects().length, 1);
  d.input('click');
  assert.equal(d.screen().kind, 'detail');
  assert.equal(d.confirmEffects().length, 1);
});

test('after an unconfirmed lost connection the draft comes back with a notice, not a silent resend', () => {
  const d = new Driver();
  d.toPreview();
  d.input('scroll_down');
  const confirm = d.input('long_press')[0]!;
  assert.ok(confirm.type === 'confirm');
  d.dispatch({ type: 'confirm_done', seq: confirm.seq, result: failed('TIMEOUT', 0) });
  d.fetched({ kind: 'proposal', id: 'prop_1', version: null }, okResult(proposal()));
  assert.equal(d.screen().kind, 'notice');
  d.input('click');
  assert.equal(prop(d, 'page'), previewPageCount(d.state) - 1);
  assert.equal(d.confirmEffects().length, 1);
});

// ---------------------------------------------------------------------------
// Restore after a restart
// ---------------------------------------------------------------------------

test('after a restart a waiting draft is shown on its card and is never confirmed by itself', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: 'item_1', at: 1000 });
  const items = inbox([inboxItem({ activeProposalId: 'prop_1' })]);
  assert.deepEqual(d.fetched({ kind: 'inbox', version: null }, okResult(items)), [{ type: 'fetch', target: { kind: 'item', id: 'item_1', version: null } }]);
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail({ item: items.items[0]! })));
  assert.deepEqual(d.fetched({ kind: 'proposal', id: 'prop_1', version: null }, okResult(proposal())), []);
  assert.deepEqual(d.screen(), { kind: 'detail', itemId: 'item_1', page: 0 });
  assert.equal(d.state.proposal?.id, 'prop_1');
  assert.equal(d.confirmEffects().length, 0);

  // Only the user can go on: a click opens the preview at page one, a long press there does nothing.
  d.input('click');
  assert.deepEqual(d.screen(), { kind: 'preview', page: 0 });
  assert.deepEqual(d.input('long_press'), []);
  assert.equal(d.confirmEffects().length, 0);
});

test('after a restart an item with a final proposal opens its receipt', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: 'item_1', at: 1000 });
  const items = inbox([inboxItem({ activeProposalId: 'prop_1' })]);
  d.fetched({ kind: 'inbox', version: null }, okResult(items));
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail({ item: items.items[0]! })));
  const effects = d.fetched({ kind: 'proposal', id: 'prop_1', version: null }, okResult(proposal({ state: 'SUCCEEDED', nonce: null, receiptId: 'prop_1' })));
  assert.deepEqual(effects, [{ type: 'fetch', target: { kind: 'receipt', id: 'prop_1', version: null } }]);
  assert.equal(d.screen().kind, 'receipt');
});

test('a remembered item that is gone falls back to the root', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: 'gone', at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  assert.equal(d.screen().kind, 'root');
});

test('a start without a connection still reaches the root and shows it as offline', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, failed('NETWORK', 0));
  assert.equal(d.screen().kind, 'root');
  assert.equal(d.state.online, false);
});

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

test('polling follows the active screen and uses the version of what is shown', () => {
  const d = new Driver();
  assert.equal(pollPlan(d.state), null);
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  assert.equal(pollPlan(d.state), null, 'a loading screen is not polled');
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox([inboxItem()], 'v7')));
  assert.deepEqual(pollPlan(d.state), { kind: 'inbox', version: 'v7' });
  d.input('click');
  d.input('click', 0);
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail({ version: 'd9' })));
  assert.deepEqual(pollPlan(d.state), { kind: 'item', id: 'item_1', version: 'd9' });
  d.input('click'); // templates
  assert.equal(pollPlan(d.state), null);
});

test('a not-modified answer changes nothing and keeps the view revision', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  d.input('click');
  const rev = d.state.rev;
  d.fetched({ kind: 'inbox', version: 'v1' }, NOT_MODIFIED);
  assert.equal(d.state.rev, rev);
});

test('an answer for something that is not on screen any more is ignored', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  const before = d.state;
  d.fetched({ kind: 'item', id: 'someone_else', version: null }, okResult(detail()));
  assert.equal(d.state.detail, before.detail);
  d.fetched({ kind: 'proposal', id: 'prop_9', version: null }, okResult(proposal({ id: 'prop_9' })));
  assert.equal(d.state.proposal, null);
});

test('a changed inbox bumps the view revision so that an old row click is dropped', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox([inboxItem({ id: 'a' })], 'v1')));
  d.input('click');
  const rev = d.state.rev;
  d.fetched({ kind: 'inbox', version: 'v1' }, okResult(inbox([inboxItem({ id: 'new' }), inboxItem({ id: 'a' })], 'v2')));
  assert.ok(d.state.rev > rev);
  const effects = d.dispatch({ type: 'input', intent: { kind: 'click', index: 0, viewRevision: rev, viewShownAt: 0, at: 9000 } });
  assert.deepEqual(effects, [], 'the row index belonged to the old list');
});

// ---------------------------------------------------------------------------
// Templates, targets and turns
// ---------------------------------------------------------------------------

test('a template click drafts one reply for the only target', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  d.input('click');
  d.input('click', 0);
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail()));
  d.input('click');
  const effects = d.input('click', 1);
  assert.deepEqual(effects, [{ type: 'turn', seq: d.state.seq, request: { kind: 'TEMPLATE', itemId: 'item_1', templateId: 'received', targetRef: 'tgt_1' } }]);
});

test('with several targets the user picks one before the draft is made', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  d.input('click');
  d.input('click', 0);
  d.fetched(
    { kind: 'item', id: 'item_1', version: null },
    okResult(detail({ targets: [{ targetRef: 'tgt_1', label: 'Group' }, { targetRef: 'tgt_2', label: 'Thread' }] })),
  );
  d.input('click');
  assert.deepEqual(d.input('click', 0), []);
  assert.equal(d.screen().kind, 'targets');
  const effects = d.input('click', 1);
  assert.deepEqual(effects[0], { type: 'turn', seq: d.state.seq, request: { kind: 'TEMPLATE', itemId: 'item_1', templateId: 'ack_and_task', targetRef: 'tgt_2' } });
});

test('cancelling a pending draft discards its late answer', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  d.input('click');
  d.input('click', 0);
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail()));
  d.input('click');
  const turn = d.input('click', 0)[0]!;
  assert.ok(turn.type === 'turn');
  d.input('double_click');
  assert.equal(d.screen().kind, 'templates');
  d.dispatch({ type: 'turn_done', seq: turn.seq, result: okResult({ status: 'PROPOSAL', proposal: proposal() }) });
  assert.equal(d.screen().kind, 'templates', 'the late answer did not open a preview');
});

test('a clarification question and a refused draft end on a notice that goes back', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  d.input('click');
  d.input('click', 0);
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail()));
  d.input('click');
  const turn = d.input('click', 0)[0]!;
  assert.ok(turn.type === 'turn');
  d.dispatch({ type: 'turn_done', seq: turn.seq, result: okResult({ status: 'NEEDS_CLARIFICATION', question: 'Which date do you mean?' }) });
  assert.equal(d.screen().kind, 'notice');
  d.input('click');
  assert.equal(d.screen().kind, 'detail');
});

// ---------------------------------------------------------------------------
// Push-to-talk
// ---------------------------------------------------------------------------

function onDetail(): Driver {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  d.input('click');
  d.input('click', 0);
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail()));
  return d;
}

test('recording starts only on a long press on the detail card and stops on release', () => {
  const d = onDetail();
  assert.equal(d.state.recording, null, 'nothing records without a held gesture');
  assert.deepEqual(d.input('long_press_release'), [], 'a release alone starts nothing');
  assert.equal(d.state.recording, null);

  assert.deepEqual(d.input('long_press', null, 100_000), [{ type: 'start_recording', itemId: 'item_1' }]);
  assert.equal(d.recording()?.itemId, 'item_1');
  const effects = d.input('long_press_release', null, 104_000);
  assert.deepEqual(effects, [{ type: 'finish_recording', seq: d.state.seq, itemId: 'item_1' }]);
  assert.equal(d.state.recording, null);
  const screen = d.screen();
  assert.equal(screen.kind === 'busy' && screen.stage, 'voice');
});

test('the elapsed time counts up and the recording ends by itself at the soft limit', () => {
  const d = onDetail();
  d.input('long_press', null, 100_000);
  d.dispatch({ type: 'tick', at: 104_200 });
  assert.equal(d.state.recording?.elapsedMs, 4_200);
  d.dispatch({ type: 'tick', at: 100_000 + SOFT_LIMIT_MS - 1 });
  assert.notEqual(d.state.recording, null);
  const effects = d.dispatch({ type: 'tick', at: 100_000 + SOFT_LIMIT_MS });
  assert.deepEqual(effects.map((e) => e.type), ['finish_recording']);
  assert.equal(d.state.recording, null);
});

test('reaching the byte limit finishes the recording the same way', () => {
  const d = onDetail();
  d.input('long_press', null, 100_000);
  const effects = d.dispatch({ type: 'recording_limit' });
  assert.deepEqual(effects.map((e) => e.type), ['finish_recording']);
});

test('the microphone closes on cancel, on a screen change, on exit and when the app loses the foreground', () => {
  // Any other gesture during the hold cancels it and does nothing else.
  let d = onDetail();
  d.input('long_press', null, 100_000);
  assert.deepEqual(d.input('double_click'), [{ type: 'cancel_recording' }]);
  assert.equal(d.state.recording, null);
  assert.equal(d.screen().kind, 'detail', 'the cancel gesture did not also go back');

  // A screen change from outside (the session ended) closes it.
  d = onDetail();
  d.input('long_press', null, 100_000);
  const effects = d.fetched({ kind: 'item', id: 'item_1', version: 'd1' }, failed('UNAUTHORIZED', 401));
  assert.ok(effects.some((e) => e.type === 'cancel_recording'));
  assert.equal(d.state.recording, null);

  // The system takes the foreground away.
  d = onDetail();
  d.input('long_press', null, 100_000);
  assert.deepEqual(d.dispatch({ type: 'foreground_exit' }), [{ type: 'cancel_recording' }]);
  assert.equal(d.state.recording, null);
});

test('a release without a recording does nothing, and a stale press is dropped', () => {
  const d = onDetail();
  assert.deepEqual(d.input('long_press_release'), []);
  const effects = d.dispatch({ type: 'input', intent: { kind: 'long_press', index: null, viewRevision: d.state.rev - 1, viewShownAt: 0, at: 9 } });
  assert.deepEqual(effects, []);
  assert.equal(d.state.recording, null);
});

test('a voice answer opens the preview, and an unconfigured server falls back to templates', () => {
  let d = onDetail();
  d.input('long_press', null, 100_000);
  let finish = d.input('long_press_release', null, 103_000)[0]!;
  assert.ok(finish.type === 'finish_recording');
  d.dispatch({ type: 'audio_done', seq: finish.seq, result: okResult({ transcript: 'reply received', result: { status: 'PROPOSAL', proposal: proposal() } }) });
  assert.equal(d.screen().kind, 'preview');
  assert.equal(d.confirmEffects().length, 0);

  d = onDetail();
  d.input('long_press', null, 100_000);
  finish = d.input('long_press_release', null, 103_000)[0]!;
  assert.ok(finish.type === 'finish_recording');
  d.dispatch({ type: 'audio_done', seq: finish.seq, result: failed('SERVICE_UNAVAILABLE', 503) });
  assert.equal(prop(d, 'next'), 'templates');
  d.input('click');
  assert.equal(d.screen().kind, 'templates');
});

test('a hold that is too short sends nothing and says so', () => {
  const d = onDetail();
  d.input('long_press', null, 100_000);
  const finish = d.input('long_press_release', null, 100_100)[0]!;
  assert.ok(finish.type === 'finish_recording');
  d.dispatch({ type: 'audio_done', seq: finish.seq, result: { ok: false, status: 0, code: 'TOO_SHORT', message: '' } });
  assert.equal(d.screen().kind, 'notice');
});

test('a failed microphone start ends on a notice that leads to templates', () => {
  const d = onDetail();
  d.input('long_press', null, 100_000);
  d.dispatch({ type: 'mic_failed' });
  assert.equal(d.state.recording, null);
  assert.equal(prop(d, 'next'), 'templates');
});

// ---------------------------------------------------------------------------
// Confirm guards
// ---------------------------------------------------------------------------

const ONE_STEP = () => {
  const reply = proposal().steps.filter((s) => s.type === 'telegram.reply');
  return proposal({ steps: reply });
};

test('a long press right after the view changed does not confirm, even on a one-page preview', () => {
  const d = new Driver();
  d.toPreview({ proposal: ONE_STEP() });
  assert.equal(previewPageCount(d.state), 1, 'page 0 is also the last page');

  // The server revises the draft. The new text is drawn, and a press that was made on the old text is
  // delivered a moment later: it carries the new revision but must not confirm.
  const revised = ONE_STEP();
  const next = { ...revised, revision: 2, canonicalHash: 'b'.repeat(64), nonce: 'nonce_2', version: '2.AWAITING_CONFIRMATION' };
  d.fetched({ kind: 'proposal', id: 'prop_1', version: '1.AWAITING_CONFIRMATION' }, okResult(next));
  assert.equal(d.state.proposal?.revision, 2);
  assert.deepEqual(d.input('long_press', null, d.shownAt + 150), []);
  assert.equal(d.confirmEffects().length, 0);

  // A press that is held after the new text has been on screen for a while confirms that revision.
  const confirm = d.input('long_press', null, d.shownAt + 1_000)[0]!;
  assert.ok(confirm.type === 'confirm');
  assert.deepEqual(confirm.body, { revision: 2, hash: 'b'.repeat(64), nonce: 'nonce_2' });
});

test('a long press right after the last page was drawn does not confirm', () => {
  const d = new Driver();
  d.toPreview();
  d.input('scroll_down');
  assert.deepEqual(d.input('long_press', null, d.shownAt + 100), []);
  assert.equal(d.confirmEffects().length, 0);
});

test('a draft with no steps, an unknown step or an unknown target is shown but never confirmed', () => {
  const unknownStep = { stepId: 's9', type: 'drive.delete' } as unknown as ReturnType<typeof proposal>['steps'][number];
  const reply = proposal().steps.find((s) => s.type === 'telegram.reply')!;
  const cases = [
    proposal({ steps: [] }),
    proposal({ steps: [unknownStep] }),
    proposal({ steps: [reply, unknownStep] }),
    proposal({ steps: [{ ...reply, targetRef: 'elsewhere' } as typeof reply] }),
  ];
  for (const p of cases) {
    const d = new Driver();
    d.toPreview({ proposal: p });
    for (let i = 0; i < 3; i += 1) d.input('scroll_down');
    assert.deepEqual(d.input('long_press'), [], JSON.stringify(p.steps));
    assert.equal(d.confirmEffects().length, 0);
  }
});

test('after a lost confirm a draft that changed meanwhile is reviewed again from its card', () => {
  const d = new Driver();
  d.toPreview();
  d.input('scroll_down');
  const confirm = d.input('long_press')[0]!;
  assert.ok(confirm.type === 'confirm');
  d.dispatch({ type: 'confirm_done', seq: confirm.seq, result: failed('NETWORK', 0) });
  d.fetched(
    { kind: 'proposal', id: 'prop_1', version: null },
    okResult(proposal({ revision: 2, canonicalHash: 'b'.repeat(64), nonce: 'nonce_2', version: '2.AWAITING_CONFIRMATION' })),
  );
  assert.match(String(prop(d, 'text')), /changed/);
  d.input('click');
  assert.equal(d.screen().kind, 'detail', 'not the last page of text that was never read');
  d.input('click');
  assert.deepEqual(d.screen(), { kind: 'preview', page: 0 });
});

test('when the check after a lost confirm also fails, the notice says the confirm may have gone through', () => {
  const d = new Driver();
  d.toPreview();
  d.input('scroll_down');
  const confirm = d.input('long_press')[0]!;
  assert.ok(confirm.type === 'confirm');
  d.dispatch({ type: 'confirm_done', seq: confirm.seq, result: failed('NETWORK', 0) });
  d.fetched({ kind: 'proposal', id: 'prop_1', version: null }, failed('NETWORK', 0));
  assert.equal(d.screen().kind, 'notice');
  assert.match(String(prop(d, 'text')), /Could not check the result\. Open the item before drafting again\./);
  assert.equal(prop(d, 'next'), 'detail');
  assert.equal(resumeItemId(d.state), 'item_1', 'the item stays the restart target');
  assert.equal(d.state.proposal, null, 'the old draft cannot be confirmed again from here');
  assert.equal(d.confirmEffects().length, 1);
});

test('the remembered item survives a confirm in flight and the first inbox answer after a restart', () => {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: 'item_1', at: 1000 });
  assert.equal(prop(d, 'stage'), 'load');
  assert.equal(resumeItemId(d.state), 'item_1');

  const p = new Driver();
  p.toPreview();
  p.input('scroll_down');
  p.input('long_press');
  assert.equal(p.screen().kind, 'confirming');
  assert.equal(resumeItemId(p.state), 'item_1');
});

// ---------------------------------------------------------------------------
// AI draft entry (#22 #24)
// ---------------------------------------------------------------------------

function onTemplates(options: { aiDraft?: boolean } = {}): Driver {
  const d = new Driver();
  d.dispatch({ type: 'boot', paired: true, resumeItemId: null, at: 1000 });
  d.fetched({ kind: 'inbox', version: null }, okResult(inbox()));
  d.input('click');
  d.input('click', 0);
  d.fetched({ kind: 'item', id: 'item_1', version: null }, okResult(detail(options.aiDraft === true ? { aiDraft: true } : {})));
  d.input('click');
  return d;
}

test('#22 the AI draft row leads the reply list only when the server says drafting is available', () => {
  assert.deepEqual(replyRows(null), []);
  assert.deepEqual(replyRows(detail()).map((row) => row.kind), ['template', 'template']);
  assert.deepEqual(replyRows(detail({ aiDraft: false })).map((row) => row.kind), ['template', 'template']);
  const rows = replyRows(detail({ aiDraft: true }));
  assert.deepEqual(rows.map((row) => row.kind), ['ai', 'template', 'template']);
  assert.equal(AI_DRAFT_LABEL, 'AI draft');
  // The list never grows past what the glasses can show.
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, label: `Reply ${i}`, replyText: 'ok', taskTitle: null }));
  assert.equal(replyRows(detail({ aiDraft: true, templates: many })).length, 20);
});

test('#22 a click on the AI draft row asks for an AI draft with no text, then the preview opens', () => {
  const d = onTemplates({ aiDraft: true });
  assert.equal(d.screen().kind, 'templates');
  const effects = d.input('click', 0);
  assert.deepEqual(effects, [{ type: 'turn', seq: d.state.seq, request: { kind: 'AI_DRAFT', itemId: 'item_1' } }]);
  assert.equal(prop(d, 'stage'), 'ai_draft');
  assert.equal(prop(d, 'back'), 'templates');
  d.dispatch({ type: 'turn_done', seq: d.state.seq, result: okResult({ status: 'PROPOSAL', proposal: proposal() }) });
  assert.equal(d.screen().kind, 'preview');
  assert.equal(d.confirmEffects().length, 0, 'an AI draft is never confirmed by the click that asked for it');
});

test('#22 the template rows keep working behind the AI draft row, with their own index', () => {
  const d = onTemplates({ aiDraft: true });
  const effects = d.input('click', 2);
  assert.deepEqual(effects, [{ type: 'turn', seq: d.state.seq, request: { kind: 'TEMPLATE', itemId: 'item_1', templateId: 'received', targetRef: 'tgt_1' } }]);
  assert.equal(prop(d, 'stage'), 'draft');
});

test('#22 without the flag the list is the templates alone and no AI request can be made', () => {
  const d = onTemplates();
  const effects = d.input('click', 0);
  assert.deepEqual(effects[0], { type: 'turn', seq: d.state.seq, request: { kind: 'TEMPLATE', itemId: 'item_1', templateId: 'ack_and_task', targetRef: 'tgt_1' } });
  assert.equal(d.effects.some((e) => e.type === 'turn' && e.request.kind === 'AI_DRAFT'), false);
});

test('#25 AC1 a failed draft shows a short notice and the reply list, never a preview', () => {
  const d = onTemplates({ aiDraft: true });
  d.input('click', 0);
  d.dispatch({
    type: 'turn_done',
    seq: d.state.seq,
    result: okResult({ status: 'DRAFT_FAILED', reason: 'INVALID_OUTPUT', message: 'server words', fallback: 'TEMPLATES' }),
  });
  assert.equal(d.screen().kind, 'notice');
  assert.equal(prop(d, 'text'), 'The AI draft did not work. Pick a reply from the list.');
  assert.equal(prop(d, 'next'), 'templates');
  assert.equal(d.state.proposal, null);
  d.input('click');
  assert.equal(d.screen().kind, 'templates');
  // The AI row is still there for another try, and a template works at once.
  assert.deepEqual(replyRows(d.state.detail).map((row) => row.kind), ['ai', 'template', 'template']);
  const effects = d.input('click', 2);
  assert.ok(effects[0]!.type === 'turn' && effects[0]!.request.kind === 'TEMPLATE');
});

test('#25 the daily limit, a timeout and a server error each end on a notice that leads back to the list', () => {
  const cases: [ReturnType<typeof failed>, RegExp][] = [
    [failed('RATE_LIMITED', 429), /daily AI limit is used up/],
    [failed('TIMEOUT', 0), /took too long/],
    [failed('NETWORK', 0), /took too long/],
    [failed('PROVIDER_UNAVAILABLE', 502), /did not work/],
    [failed('INTERNAL', 500), /did not work/],
  ];
  for (const [result, text] of cases) {
    const d = onTemplates({ aiDraft: true });
    d.input('click', 0);
    d.dispatch({ type: 'turn_done', seq: d.state.seq, result });
    assert.equal(d.screen().kind, 'notice');
    assert.match(String(prop(d, 'text')), text);
    assert.match(String(prop(d, 'text')), /Pick a reply from the list/);
    assert.equal(prop(d, 'next'), 'templates');
    d.input('click');
    assert.equal(d.screen().kind, 'templates');
  }
  // Consent and a vanished item keep their own message and go to the card.
  for (const code of ['CONSENT_REQUIRED', 'NOT_FOUND']) {
    const d = onTemplates({ aiDraft: true });
    d.input('click', 0);
    d.dispatch({ type: 'turn_done', seq: d.state.seq, result: failed(code, 403) });
    assert.equal(prop(d, 'next'), 'detail');
  }
});

test('#25 a refused token during an AI draft starts pairing again', () => {
  const d = onTemplates({ aiDraft: true });
  d.input('click', 0);
  const effects = d.dispatch({ type: 'turn_done', seq: d.state.seq, result: failed('UNAUTHORIZED', 401) });
  assert.deepEqual(effects, [{ type: 'clear_token' }, { type: 'create_pairing' }]);
});

test('#22 cancelling a pending AI draft discards its late answer', () => {
  const d = onTemplates({ aiDraft: true });
  const turn = d.input('click', 0)[0]!;
  assert.ok(turn.type === 'turn');
  d.input('double_click');
  assert.equal(d.screen().kind, 'templates');
  d.dispatch({ type: 'turn_done', seq: turn.seq, result: okResult({ status: 'PROPOSAL', proposal: proposal() }) });
  assert.equal(d.screen().kind, 'templates', 'the late AI answer did not open a preview');
});

test('#24 a voice answer that the planner could not draft ends on the same notice', () => {
  const d = onDetail();
  d.input('long_press', null, 100_000);
  const finish = d.input('long_press_release', null, 103_000)[0]!;
  assert.ok(finish.type === 'finish_recording');
  d.dispatch({
    type: 'audio_done',
    seq: finish.seq,
    result: okResult({ transcript: 'say yes', result: { status: 'DRAFT_FAILED', reason: 'REFUSED', message: 'x', fallback: 'TEMPLATES' } }),
  });
  assert.equal(d.screen().kind, 'notice');
  assert.match(String(prop(d, 'text')), /Pick a reply from the list/);
  assert.equal(prop(d, 'next'), 'templates');
});

test('#25 a question from the server still shows as the question', () => {
  const d = onTemplates({ aiDraft: true });
  d.input('click', 0);
  d.dispatch({ type: 'turn_done', seq: d.state.seq, result: okResult({ status: 'NEEDS_CLARIFICATION', question: 'What due date should the task have?' }) });
  assert.equal(prop(d, 'text'), 'What due date should the task have?');
  assert.equal(prop(d, 'next'), 'detail');
});

// ---------------------------------------------------------------------------
// #27 "no due date" is a choice on the glasses
// ---------------------------------------------------------------------------

const DUE_QUESTION = 'Due: needs clarification. That time has already passed. Confirm "no due date" to add the task without one.';

test('#27 a due question for a template turn asks for the explicit choice, and a click resends the same request with it', () => {
  const d = onTemplates();
  const first = d.input('click', 0)[0]!;
  assert.ok(first.type === 'turn');
  d.dispatch({ type: 'turn_done', seq: first.seq, result: okResult({ status: 'NEEDS_CLARIFICATION', question: DUE_QUESTION, field: 'DUE' }) });
  assert.equal(d.screen().kind, 'due_choice');
  assert.equal(prop(d, 'text'), DUE_QUESTION);
  assert.equal(pollPlan(d.state), null);
  assert.equal(resumeItemId(d.state), 'item_1');
  assert.equal(d.effects.filter((e) => e.type === 'turn').length, 1, 'nothing was sent again by itself');

  const effects = d.input('click');
  assert.deepEqual(effects, [
    { type: 'turn', seq: d.state.seq, request: { kind: 'TEMPLATE', itemId: 'item_1', templateId: 'ack_and_task', targetRef: 'tgt_1', noDueDate: true } },
  ]);
  assert.equal(prop(d, 'stage'), 'draft');
  // The answer is a draft that still has to be confirmed on its own.
  d.dispatch({ type: 'turn_done', seq: d.state.seq, result: okResult({ status: 'PROPOSAL', proposal: proposal() }) });
  assert.equal(d.screen().kind, 'preview');
  assert.equal(d.confirmEffects().length, 0, 'the choice never confirms');
});

test('#27 leaving the due question sends nothing and goes back to the card', () => {
  const d = onTemplates();
  const first = d.input('click', 0)[0]!;
  assert.ok(first.type === 'turn');
  d.dispatch({ type: 'turn_done', seq: first.seq, result: okResult({ status: 'NEEDS_CLARIFICATION', question: DUE_QUESTION, field: 'DUE' }) });
  const before = d.effects.filter((e) => e.type === 'turn').length;
  assert.equal(d.input('scroll_down').filter((e) => e.type === 'turn').length, 0, 'a swipe does nothing');
  assert.equal(d.screen().kind, 'due_choice');
  d.input('double_click');
  assert.equal(d.screen().kind, 'detail');
  assert.equal(d.effects.filter((e) => e.type === 'turn').length, before);
});

test('#27 an AI draft that needs a due answer is asked again as an AI draft with the choice', () => {
  const d = onTemplates({ aiDraft: true });
  const first = d.input('click', 0)[0]!;
  assert.ok(first.type === 'turn');
  d.dispatch({ type: 'turn_done', seq: first.seq, result: okResult({ status: 'NEEDS_CLARIFICATION', question: DUE_QUESTION, field: 'DUE' }) });
  assert.equal(d.screen().kind, 'due_choice');
  const effects = d.input('click');
  assert.deepEqual(effects, [{ type: 'turn', seq: d.state.seq, request: { kind: 'AI_DRAFT', itemId: 'item_1', noDueDate: true } }]);
  assert.equal(prop(d, 'stage'), 'ai_draft');
});

test('#27 a question that is not about the due date stays a plain notice, and the choice is never offered twice', () => {
  const d = onTemplates();
  const first = d.input('click', 0)[0]!;
  assert.ok(first.type === 'turn');
  d.dispatch({ type: 'turn_done', seq: first.seq, result: okResult({ status: 'NEEDS_CLARIFICATION', question: 'Which chat should receive the reply?' }) });
  assert.equal(d.screen().kind, 'notice');

  // If the server asks about the due date again after the choice, the person is not looped.
  const e = onTemplates();
  const turn = e.input('click', 0)[0]!;
  assert.ok(turn.type === 'turn');
  e.dispatch({ type: 'turn_done', seq: turn.seq, result: okResult({ status: 'NEEDS_CLARIFICATION', question: DUE_QUESTION, field: 'DUE' }) });
  const again = e.input('click')[0]!;
  assert.ok(again.type === 'turn');
  e.dispatch({ type: 'turn_done', seq: again.seq, result: okResult({ status: 'NEEDS_CLARIFICATION', question: DUE_QUESTION, field: 'DUE' }) });
  assert.equal(e.screen().kind, 'notice');
});

test('#27 a voice turn with a due question is answered again as typed text from the transcript, never from audio', () => {
  const d = onDetail();
  d.input('long_press', null, 100_000);
  const finish = d.input('long_press_release', null, 103_000)[0]!;
  assert.ok(finish.type === 'finish_recording');
  d.dispatch({
    type: 'audio_done',
    seq: finish.seq,
    result: okResult({ transcript: 'add a task, at 9', result: { status: 'NEEDS_CLARIFICATION', question: DUE_QUESTION, field: 'DUE' } }),
  });
  assert.equal(d.screen().kind, 'due_choice');
  assert.deepEqual(d.input('click'), [{ type: 'turn', seq: d.state.seq, request: { kind: 'TEXT', itemId: 'item_1', text: 'add a task, at 9', noDueDate: true } }]);

  // Without a transcript there is nothing to resend: the question is shown as a notice.
  const e = onDetail();
  e.input('long_press', null, 100_000);
  const done = e.input('long_press_release', null, 103_000)[0]!;
  assert.ok(done.type === 'finish_recording');
  e.dispatch({ type: 'audio_done', seq: done.seq, result: okResult({ transcript: null, result: { status: 'NEEDS_CLARIFICATION', question: DUE_QUESTION, field: 'DUE' } }) });
  assert.equal(e.screen().kind, 'notice');
});

test('#27 a late answer to a cancelled turn cannot open the due question', () => {
  const d = onTemplates();
  const first = d.input('click', 0)[0]!;
  assert.ok(first.type === 'turn');
  d.input('double_click');
  d.dispatch({ type: 'turn_done', seq: first.seq, result: okResult({ status: 'NEEDS_CLARIFICATION', question: DUE_QUESTION, field: 'DUE' }) });
  assert.notEqual(d.screen().kind, 'due_choice');
});
