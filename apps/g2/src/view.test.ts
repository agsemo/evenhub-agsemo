import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProposalDto } from '../../../contracts/api.types.ts';
import { initialState } from './machine.ts';
import type { AppState, Screen } from './machine.ts';
import { detailPages, previewPages } from './pages.ts';
import { MAX_TEXT_BYTES, countLines, utf8Length } from './text.ts';
import { detail, inbox, inboxItem, proposal, receipt } from './testkit.ts';
import { buildView } from './view.ts';
import type { ViewSpec } from './view.ts';

const ALLOWED_SYMBOLS = new Set(['●', '○', '■', '□', '▶', '◀', '━', '·']);

function at(screen: Screen, extra: Partial<AppState> = {}): AppState {
  return { ...initialState(), screen, ...extra };
}

function allText(view: ViewSpec): string[] {
  return [...view.texts.map((t) => t.content), ...(view.list?.items ?? [])];
}

const noSpace = (s: string): string => s.replace(/\s+/g, '');

const LONG_REPLY = `${Array.from({ length: 30 }, (_, i) => `Sentence number ${i + 1} of the reply.`).join(' ')}\n\nSent by agsemo, approved by Demo Owner`;

test('P0-11 the preview carries the target, the exact reply with attribution, the task title and the due line', () => {
  const p = proposal();
  const pages = previewPages(p);
  const text = pages.map((page) => page.body).join('\n');
  assert.match(text, /To: Demo Group/);
  assert.ok(text.includes('Got it. I will take care of this.\n\nSent by agsemo, approved by Demo Owner'), 'exact reply text');
  assert.ok(text.includes('Task: Follow up: Please send the Orion demo by 16:00 today.'));
  assert.ok(text.includes('Due: Nov 27, 2026, 16:00 UTC+01:00 (Europe/Berlin)'), 'the server due label is used as given');
  assert.deepEqual(pages.map((page) => page.title), ['Telegram', 'Notion']);
});

test('a proposal without a due date says so on the last page', () => {
  const base = proposal();
  const noDue: ProposalDto = {
    ...proposal(),
    steps: base.steps.map((s) => (s.type === 'notion.create_task' ? { ...s, due: null } : s)),
  };
  delete noDue.dueLabel;
  const pages = previewPages(noDue);
  assert.match(pages[pages.length - 1]!.body, /No due date will be set/);
});

test('without a server due label the client states the due date with its zone', () => {
  const p = proposal();
  delete p.dueLabel;
  const last = previewPages(p).at(-1)!.body;
  assert.match(last, /Due: Nov 27, 2026, 16:00 UTC\+01:00 \(Europe\/Berlin\)/);
});

test('P0-11 nothing required is hidden: long text is split into pages by byte size and every page fits', () => {
  const base = proposal();
  const longTitle = `Follow up: ${'a long task title '.repeat(25)}`.trim();
  const p = proposal({
    steps: base.steps.map((s) =>
      s.type === 'telegram.reply' ? { ...s, text: LONG_REPLY } : { ...s, title: longTitle },
    ),
  });
  const pages = previewPages(p);
  assert.ok(pages.length >= 4);
  for (const page of pages) {
    assert.ok(utf8Length(page.body) <= MAX_TEXT_BYTES, 'page over 999 bytes');
    assert.ok(countLines(page.body) <= 6, 'page taller than the box');
  }
  const telegram = noSpace(pages.filter((page) => page.title === 'Telegram').map((page) => page.body).join(''));
  assert.ok(telegram.includes(noSpace(LONG_REPLY)), 'the whole reply is on the Telegram pages');
  const notion = noSpace(pages.filter((page) => page.title === 'Notion').map((page) => page.body).join(''));
  assert.ok(notion.includes(noSpace(longTitle)));
  assert.ok(notion.includes(noSpace('Due: Nov 27, 2026, 16:00 UTC+01:00 (Europe/Berlin)')), 'the due line is not cut');
});

test('multi-byte reply text is split by bytes and not cut inside a character', () => {
  const base = proposal();
  const reply = `${'Привет, мир. '.repeat(60)}\n\nSent by agsemo`;
  const p = proposal({ steps: base.steps.map((s) => (s.type === 'telegram.reply' ? { ...s, text: reply } : s)) });
  for (const page of previewPages(p)) assert.ok(utf8Length(page.body) <= MAX_TEXT_BYTES);
});

test('the footer offers the confirm gesture on the last preview page only', () => {
  const p = proposal({ steps: proposal().steps.map((s) => (s.type === 'telegram.reply' ? { ...s, text: LONG_REPLY } : s)) });
  const count = previewPages(p).length;
  for (let page = 0; page < count; page += 1) {
    const view = buildView(at({ kind: 'preview', page }, { proposal: p }));
    const footer = view.texts.find((t) => t.name === 'ftr')!.content;
    assert.equal(footer.includes('Hold to confirm'), page === count - 1, `page ${page + 1}/${count}`);
    const header = view.texts.find((t) => t.name === 'hdr')!.content;
    assert.match(header, new RegExp(`^Review ${page + 1}/${count} · `));
  }
});

test('a draft that cannot be confirmed does not offer the gesture', () => {
  const p = proposal({ nonce: null });
  const view = buildView(at({ kind: 'preview', page: 1 }, { proposal: p }));
  assert.ok(!view.texts.some((t) => t.content.includes('Hold to confirm')));
});

test('a PARTIAL receipt shows one status per write', () => {
  const state = at({ kind: 'receipt', receiptId: 'prop_1' }, {
    receipt: receipt('PARTIAL', [['notion.create_task', 'SUCCEEDED'], ['telegram.reply', 'FAILED']]),
  });
  const lines = buildView(state).texts.find((t) => t.name === 'body')!.content.split('\n');
  assert.ok(lines.includes('Notion: created'));
  assert.ok(lines.includes('Telegram: failed'));
});

test('an UNKNOWN receipt says the Telegram result is unknown and not to retry', () => {
  const state = at({ kind: 'receipt', receiptId: 'prop_1' }, {
    receipt: receipt('UNKNOWN', [['notion.create_task', 'SUCCEEDED'], ['telegram.reply', 'UNKNOWN']]),
  });
  const lines = buildView(state).texts.find((t) => t.name === 'body')!.content.split('\n');
  assert.ok(lines.includes('Telegram result unknown. Do not retry yet.'));
  assert.ok(lines.includes('Notion: created'));
});

test('#17 a receipt shows the provider reference of each write that went through', () => {
  const r = receipt('PARTIAL', [['notion.create_task', 'SUCCEEDED'], ['telegram.reply', 'FAILED']]);
  r.steps[0]!.providerRef = '1a2b3c4d-5e6f-4a1b-9c2d-0123456789ab';
  r.steps[1]!.providerRef = '777';
  const lines = buildView(at({ kind: 'receipt', receiptId: 'prop_1' }, { receipt: r })).texts.find((t) => t.name === 'body')!.content.split('\n');
  assert.ok(lines.includes('Notion: created · page 1a2b3c4d'));
  assert.ok(lines.includes('Telegram: failed'));
  const ok = receipt('SUCCEEDED', [['notion.create_task', 'SUCCEEDED'], ['telegram.reply', 'SUCCEEDED']]);
  ok.steps[0]!.providerRef = '1a2b3c4d-5e6f-4a1b-9c2d-0123456789ab';
  ok.steps[1]!.providerRef = '512';
  const body = buildView(at({ kind: 'receipt', receiptId: 'p' }, { receipt: ok })).texts.find((t) => t.name === 'body')!.content;
  assert.equal(body, '● Done\nNotion: created · page 1a2b3c4d\nTelegram: sent · msg 512');
  const odd = receipt('SUCCEEDED', [['notion.create_task', 'SUCCEEDED']]);
  odd.steps[0]!.providerRef = 'text with spaces';
  assert.match(buildView(at({ kind: 'receipt', receiptId: 'p' }, { receipt: odd })).texts.find((t) => t.name === 'body')!.content, /Notion: created$/m);
});

test('a successful receipt and the states in between read clearly', () => {
  const body = (outcome: Parameters<typeof receipt>[0], steps: Parameters<typeof receipt>[1]) =>
    buildView(at({ kind: 'receipt', receiptId: 'p' }, { receipt: receipt(outcome, steps) })).texts.find((t) => t.name === 'body')!.content;
  assert.equal(body('SUCCEEDED', [['notion.create_task', 'SUCCEEDED'], ['telegram.reply', 'SUCCEEDED']]), '● Done\nNotion: created\nTelegram: sent');
  assert.equal(body('FAILED', [['notion.create_task', 'FAILED'], ['telegram.reply', 'SKIPPED']]), '■ Failed\nNotion: failed\nTelegram: skipped');
  assert.match(body('PENDING', [['notion.create_task', 'SENDING'], ['telegram.reply', 'PENDING']]), /Notion: sending\nTelegram: waiting/);
  assert.match(buildView(at({ kind: 'receipt', receiptId: 'p' })).texts[1]!.content, /Waiting for the server/);
});

test('the detail card has at most two main lines, then the due date and the source', () => {
  const long = 'Please send the Orion demo by four and also double check every attachment before it goes out to the customer. '.repeat(3);
  const d = detail({ item: inboxItem({ summary: long }) });
  const pages = detailPages(d, false);
  const card = pages[0]!.body.split('\n');
  assert.equal(card.length, 3, 'summary, due, source');
  assert.ok(countLines(card[0]!) <= 2);
  assert.match(card[1]!, /^Due: Nov 27, 16:00 UTC\+01:00$/);
  assert.equal(card[2], 'From: Demo Group');
  assert.ok(pages.some((p) => p.title === 'Full request'), 'the clipped text stays reachable');
});

test('the detail card shows related Notion tasks and every notion state', () => {
  const ok = detailPages(detail(), false);
  const tasks = ok.find((p) => p.title === 'Related tasks')!;
  assert.match(tasks.body, /Prepare Orion demo/);
  assert.match(tasks.body, /In progress, due Nov 27, 15:00 UTC\+01:00/);
  assert.match(detailPages(detail({ notionTasks: [] }), false).find((p) => p.title === 'Related tasks')!.body, /No related open tasks/);
  assert.match(detailPages(detail({ notionContextStatus: 'UNAVAILABLE', notionTasks: [] }), false).find((p) => p.title === 'Related tasks')!.body, /unavailable/);
  assert.match(detailPages(detail({ notionContextStatus: 'DISABLED', notionTasks: [] }), false).find((p) => p.title === 'Related tasks')!.body, /not connected/);
  assert.match(detailPages(detail(), true)[0]!.body, /Draft waiting/);
  assert.match(detailPages(detail({ item: inboxItem({ dueAt: null }) }), false)[0]!.body, /No due date/);
});

test('P0-11 the recording indicator reads REC 0:04 on the card while held', () => {
  const state = at({ kind: 'detail', itemId: 'item_1', page: 0 }, {
    detail: detail(),
    recording: { itemId: 'item_1', startedAt: 0, elapsedMs: 4_300 },
  });
  const footer = buildView(state).texts.find((t) => t.name === 'ftr')!.content;
  assert.ok(footer.startsWith('● REC 0:04'));
});

test('the inbox is an SDK list with one short line per item and at most twenty rows', () => {
  const items = Array.from({ length: 25 }, (_, i) => inboxItem({ id: `i${i}`, summary: `Request number ${i} ${'with a rather long description '.repeat(4)}`, activeProposalId: i === 1 ? 'p' : null }));
  const view = buildView(at({ kind: 'inbox' }, { inbox: inbox(items) }));
  assert.ok(view.list !== null);
  assert.equal(view.list.items.length, 20);
  assert.equal(view.capture.kind, 'list');
  assert.equal(view.capture.itemCount, 20);
  assert.ok(view.list.items.every((item) => utf8Length(item) <= 63 && !item.includes('\n')));
  assert.ok(view.list.items[0]!.startsWith('○ '));
  assert.ok(view.list.items[1]!.startsWith('● '), 'an item with a draft is marked');
});

test('an empty inbox is a text screen that still captures input', () => {
  const view = buildView(at({ kind: 'inbox' }, { inbox: inbox([]) }));
  assert.equal(view.list, null);
  assert.equal(view.capture.kind, 'text');
});

test('the pairing screen shows the 8-character code and a countdown', () => {
  const state = at(
    { kind: 'pairing', phase: 'waiting', code: 'ABCD2345', sessionId: 'ps', expiresAtMs: 300_000, pollMs: 2000 },
    { now: 120_000 },
  );
  const body = buildView(state).texts.find((t) => t.name === 'body')!.content;
  assert.match(body, /\/pair ABCD2345/);
  assert.match(body, /expires in 3:00/);
});

test('every text of every screen is within 999 bytes and uses only the allowed symbols', () => {
  const p = proposal();
  const screens: AppState[] = [
    at({ kind: 'boot' }),
    at({ kind: 'pairing', phase: 'creating', code: null, sessionId: null, expiresAtMs: null, pollMs: 2000 }),
    at({ kind: 'pairing', phase: 'waiting', code: 'ABCD2345', sessionId: 's', expiresAtMs: 5000, pollMs: 2000 }, { now: 0 }),
    at({ kind: 'pairing', phase: 'expired', code: null, sessionId: null, expiresAtMs: null, pollMs: 2000 }),
    at({ kind: 'pairing', phase: 'failed', code: null, sessionId: null, expiresAtMs: null, pollMs: 2000 }),
    at({ kind: 'root' }, { inbox: inbox([inboxItem(), inboxItem({ id: 'b', activeProposalId: 'p' })]) }),
    at({ kind: 'root' }, { online: false }),
    at({ kind: 'inbox' }, { inbox: inbox() }),
    at({ kind: 'inbox' }, { inbox: null, online: false }),
    at({ kind: 'detail', itemId: 'item_1', page: 0 }, { detail: detail() }),
    at({ kind: 'detail', itemId: 'item_1', page: 1 }, { detail: detail(), proposal: p }),
    at({ kind: 'detail', itemId: 'item_1', page: 2 }, { detail: detail() }),
    at({ kind: 'templates', itemId: 'item_1' }, { detail: detail() }),
    at({ kind: 'targets', itemId: 'item_1', templateId: 'x' }, { detail: detail() }),
    at({ kind: 'busy', seq: 1, stage: 'draft', label: 'Drafting reply...', back: 'templates', itemId: 'item_1' }),
    at({ kind: 'preview', page: 0 }, { proposal: p }),
    at({ kind: 'preview', page: 1 }, { proposal: p }),
    at({ kind: 'confirming', seq: 1 }),
    at({ kind: 'receipt', receiptId: 'p' }),
    at({ kind: 'notice', text: 'The draft expired. Pick a reply again.', next: 'detail', itemId: 'item_1' }),
    at({
      kind: 'due_choice',
      text: 'Due: needs clarification. The time of day is ambiguous. Confirm "no due date" to add the task without one.',
      itemId: 'item_1',
      request: { kind: 'AI_DRAFT', itemId: 'item_1' },
    }),
    at({ kind: 'detail', itemId: 'item_1', page: 0 }, {
      detail: detail({ item: inboxItem({ dueStatus: 'SET', dueLabel: 'Due: Nov 27, 2026, 16:00 UTC+01:00 (America/Argentina/ComodRivadavia)' }) }),
      proposal: p,
    }),
  ];
  for (const state of screens) {
    const view = buildView(state);
    for (const text of allText(view)) {
      assert.ok(utf8Length(text) <= MAX_TEXT_BYTES, `${state.screen.kind}: over the byte limit`);
      assert.ok(!text.includes('✓') && !text.includes('✔'), 'no check mark');
      for (const ch of text) {
        assert.ok(ch.codePointAt(0)! < 0x80 || ALLOWED_SYMBOLS.has(ch), `${state.screen.kind}: symbol ${JSON.stringify(ch)} is not in the design set`);
      }
    }
    for (const box of view.texts) {
      if (box.name !== 'body') assert.equal(countLines(box.content), 1, `${state.screen.kind}: ${box.name} must be one line`);
      else assert.ok(countLines(box.content) <= 6, `${state.screen.kind}: body taller than the box`);
    }
    assert.equal(view.texts.filter((t) => t.capture).length + (view.list === null ? 0 : 1), 1, 'exactly one capturing container');
  }
});

test('inbox rows of Cyrillic, CJK and astral summaries stay within 63 bytes', () => {
  const summaries = ['Пожалуйста, отправьте демонстрацию Orion клиенту сегодня до шестнадцати часов', '请在今天下午四点之前把演示发给客户并确认所有附件', '😀 '.repeat(40)];
  const items = summaries.map((summary, i) => inboxItem({ id: `i${i}`, summary }));
  const view = buildView(at({ kind: 'inbox' }, { inbox: inbox(items) }));
  assert.equal(view.list!.items.length, 3);
  assert.ok(view.list!.items.every((item) => utf8Length(item) <= 63));
});

test('the inbox header says how many rows are not shown', () => {
  const items = Array.from({ length: 27 }, (_, i) => inboxItem({ id: `i${i}` }));
  const view = buildView(at({ kind: 'inbox' }, { inbox: inbox(items) }));
  assert.match(view.texts.find((t) => t.name === 'hdr')!.content, /inbox 20 \(7 more\)/);
});

test('reply and target lists show at most twenty rows', () => {
  const templates = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, label: `Reply ${i}`, replyText: 'ok', taskTitle: null }));
  const targets = Array.from({ length: 30 }, (_, i) => ({ targetRef: `tg${i}`, label: `Group ${i}` }));
  const d = detail({ templates, targets });
  assert.equal(buildView(at({ kind: 'templates', itemId: 'item_1' }, { detail: d })).list!.items.length, 20);
  assert.equal(buildView(at({ kind: 'targets', itemId: 'item_1', templateId: 't0' }, { detail: d })).list!.items.length, 20);
});

test('a draft with no steps, an unknown step or an unknown target builds a view and says it cannot be confirmed', () => {
  const reply = proposal().steps.find((s) => s.type === 'telegram.reply')!;
  const unknown = { stepId: 's9', type: 'drive.delete' } as unknown as typeof reply;
  const cases = [proposal({ steps: [] }), proposal({ steps: [unknown] }), proposal({ steps: [reply, unknown] }), proposal({ steps: [{ ...reply, targetRef: 'elsewhere' } as typeof reply] })];
  for (const p of cases) {
    const pages = previewPages(p);
    assert.ok(pages.length >= 1);
    const view = buildView(at({ kind: 'preview', page: pages.length - 1 }, { proposal: p }));
    assert.equal(view.texts.find((t) => t.name === 'ftr')!.content, 'This draft cannot be confirmed.');
    const tooFar = buildView(at({ kind: 'preview', page: 9 }, { proposal: p }));
    assert.ok(tooFar.texts.length > 0);
  }
  assert.match(previewPages(proposal({ steps: [] }))[0]!.body, /empty/);
});

// --- AI draft entry (#22 #24) -----------------------------------------------------------------------------------

test('#22 the reply list starts with an AI draft row only when the server offers drafting', () => {
  const plain = buildView(at({ kind: 'templates', itemId: 'item_1' }, { detail: detail() }));
  assert.deepEqual(plain.list!.items, ['Got it, add a task', 'Received']);
  const withAi = buildView(at({ kind: 'templates', itemId: 'item_1' }, { detail: detail({ aiDraft: true }) }));
  assert.deepEqual(withAi.list!.items, ['AI draft', 'Got it, add a task', 'Received']);
  const off = buildView(at({ kind: 'templates', itemId: 'item_1' }, { detail: detail({ aiDraft: false }) }));
  assert.deepEqual(off.list!.items, ['Got it, add a task', 'Received']);
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `t${i}`, label: `Reply ${i}`, replyText: 'ok', taskTitle: null }));
  assert.equal(buildView(at({ kind: 'templates', itemId: 'item_1' }, { detail: detail({ aiDraft: true, templates: many }) })).list!.items.length, 20);
});

test('#22 the AI drafting screen can be cancelled and the notice after a failure is short and plain', () => {
  const busy = buildView(at({ kind: 'busy', seq: 1, stage: 'ai_draft', label: 'AI is drafting...', back: 'templates', itemId: 'item_1' }));
  assert.ok(allText(busy).some((text) => text.includes('AI is drafting...')));
  assert.ok(allText(busy).some((text) => text.includes('Double click: cancel')));
  const notice = buildView(at({ kind: 'notice', text: 'The AI draft did not work. Pick a reply from the list.', next: 'templates', itemId: 'item_1' }));
  for (const text of allText(notice)) {
    assert.ok(utf8Length(text) <= MAX_TEXT_BYTES);
    for (const char of text) assert.ok(char.codePointAt(0)! < 0x2500 || ALLOWED_SYMBOLS.has(char), `unexpected symbol ${char}`);
  }
});

test('#25 AC3 the preview of an AI draft opens with a page that says so and lists each claim and its source', () => {
  const draft: ProposalDto = {
    ...proposal(),
    draft: {
      source: 'AI',
      claims: [
        { text: 'The checklist is wanted by Friday', evidenceRef: 'ev_1', assumption: false },
        { text: 'The demo is ready to send', evidenceRef: null, assumption: true },
      ],
    },
  };
  const pages = previewPages(draft);
  assert.deepEqual(pages.map((page) => page.title), ['AI draft', 'Telegram', 'Notion']);
  assert.match(pages[0]!.body, /Written by AI\. Read every line before you confirm\./);
  assert.match(pages[0]!.body, /The checklist is wanted by Friday\s+from the request/);
  assert.match(pages[0]!.body, /The demo is ready to send\s+assumption, no source/);
  // The last page is still the one that holds the due line, so the confirm rule is unchanged.
  assert.match(pages.at(-1)!.body, /Due: /);
  // A template draft has no such page.
  assert.deepEqual(previewPages(proposal()).map((page) => page.title), ['Telegram', 'Notion']);
});

test('#27 the card shows the due line the server built, with the year and the zone', () => {
  const label = 'Due: Nov 27, 2026, 16:00 UTC+01:00 (Europe/Berlin)';
  const card = detailPages(detail({ item: inboxItem({ dueStatus: 'SET', dueLabel: label }) }), false)[0]!.body.split('\n');
  assert.equal(card[1], label);
});

test('#27 an item whose due needs clarification says so on the card, never "No due date"', () => {
  const asked = detail({ item: inboxItem({ dueAt: null, dueStatus: 'NEEDS_CLARIFICATION', dueLabel: 'Due: needs clarification' }) });
  const body = detailPages(asked, false)[0]!.body;
  assert.match(body, /Due: needs clarification/);
  assert.doesNotMatch(body, /No due date/);
  // An older server that sends only the status gets the same line.
  const older = detail({ item: inboxItem({ dueAt: null, dueStatus: 'NEEDS_CLARIFICATION' }) });
  assert.match(detailPages(older, false)[0]!.body, /Due: needs clarification/);
  // A server that confirms there is none keeps its words.
  const none = detail({ item: inboxItem({ dueAt: null, dueStatus: 'NONE', dueLabel: 'No due date' }) });
  assert.match(detailPages(none, false)[0]!.body, /No due date/);
});

test('#27 the due question screen offers the explicit choice and a way back', () => {
  const view = buildView(
    at({
      kind: 'due_choice',
      text: 'Due: needs clarification. That time has already passed. Confirm "no due date" to add the task without one.',
      itemId: 'item_1',
      request: { kind: 'TEMPLATE', itemId: 'item_1', templateId: 'ack_and_task' },
    }),
  );
  const texts = allText(view);
  assert.ok(texts.some((text) => text.includes('Due: needs clarification')));
  assert.ok(texts.some((text) => text.includes('Click: no due date')));
  assert.ok(texts.some((text) => text.includes('Double click: back')));
});
