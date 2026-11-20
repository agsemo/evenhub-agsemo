import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ActionProposal } from '../../../contracts/agsemo.types.ts';
import { canonicalHash, canonicalize, computeProposalHash, proposalCanonicalForm, sealProposal, toUtcIso } from './canonical.ts';

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../../fixtures/proposals/valid/notion-and-telegram.json', import.meta.url)), 'utf8'),
) as ActionProposal;

test('canonical form sorts keys at every depth and has no whitespace', () => {
  assert.equal(canonicalize({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
});

test('hash is stable under key reordering', () => {
  const a = { x: 1, y: { p: 'q', r: [1, 2] }, z: true };
  const b = { z: true, y: { r: [1, 2], p: 'q' }, x: 1 };
  assert.equal(canonicalHash(a), canonicalHash(b));
});

test('hash is stable under Unicode normalization of values and keys', () => {
  const composed = { 'café': 'naïve é' };
  const decomposed = { 'café': 'naïve é' };
  assert.equal(canonicalHash(composed), canonicalHash(decomposed));
  assert.equal(canonicalize(decomposed), canonicalize(composed));
});

test('Dates render as UTC ISO timestamps', () => {
  assert.equal(canonicalize({ at: new Date('2026-11-27T16:00:00+01:00') }), '{"at":"2026-11-27T15:00:00.000Z"}');
  assert.equal(toUtcIso('2026-11-27T16:00:00+01:00'), '2026-11-27T15:00:00.000Z');
});

test('hash changes when any field changes', () => {
  const base = computeProposalHash(fixture);
  const edits: ((p: ActionProposal) => void)[] = [
    (p) => { p.id = 'prop_other'; },
    (p) => { p.ownerId = 'prn_other'; },
    (p) => { p.workspaceId = 'ws_other'; },
    (p) => { p.revision += 1; },
    (p) => { p.createdAt = '2026-11-25T10:00:00.001Z'; },
    (p) => { p.expiresAt = '2026-11-25T10:02:00.001Z'; },
    (p) => { p.policyVersion = 'work-p0-2'; },
    (p) => { p.workItemId = 'wi_other'; },
    (p) => { p.sourceRevisions[0]!.revision += 1; },
    (p) => { p.resolvedTargets[0]!.chatId = '-1001234567891'; },
    (p) => { p.resolvedTargets[0]!.threadId = null; },
    (p) => { (p.steps[0] as { title: string }).title += '!'; },
    (p) => { (p.steps[0] as { due: { at: string } }).due.at = '2026-11-27T15:00:00.001Z'; },
    (p) => { (p.steps[1] as { text: string }).text += ' '; },
    (p) => { (p.steps[1] as { targetRef: string }).targetRef = 'tgt_other'; },
  ];
  for (const [index, edit] of edits.entries()) {
    const copy = structuredClone(fixture);
    edit(copy);
    assert.notEqual(computeProposalHash(copy), base, `edit ${index} did not change the hash`);
  }
});

test('proposal hash ignores canonicalHash itself and uses the fixed step order', () => {
  const swapped = structuredClone(fixture);
  swapped.steps.reverse();
  assert.equal(computeProposalHash(swapped), computeProposalHash(fixture));
  assert.equal(computeProposalHash({ ...fixture, canonicalHash: 'x' }), computeProposalHash(fixture));
  const { canonicalHash: _hash, ...snapshot } = fixture;
  assert.equal(sealProposal(snapshot).canonicalHash, fixture.canonicalHash);
});

const FIXTURE_CANONICAL =
  '{"createdAt":"2026-11-25T10:00:00.000Z","expiresAt":"2026-11-25T10:02:00.000Z","id":"prop_demo_0001","ownerId":"prn_demo_owner","policyVersion":"work-p0-1","resolvedTargets":[{"chatId":"-1001234567890","kind":"telegram_chat","label":"Orion team / handoff","replyToMessageId":"42","targetRef":"tgt_demo_group","threadId":"77"}],"revision":1,"sourceRevisions":[{"externalId":"-1001234567890:42","revision":1,"source":"telegram"}],"steps":[{"due":{"at":"2026-11-27T15:00:00.000Z","timezone":"Europe/Berlin"},"project":"Orion","requestId":"req_demo_0001","sourceUrl":"https://t.me/c/1234567890/42","stepId":"step_notion_1","title":"Send the Orion demo","type":"notion.create_task"},{"attribution":"Sent by the agsemo bot on approval of Demo Owner.","stepId":"step_telegram_1","targetRef":"tgt_demo_group","text":"I will send the demo at 16:00.\\n\\nSent by the agsemo bot on approval of Demo Owner.","type":"telegram.reply"}],"workItemId":"wi_demo_0001","workspaceId":"ws_demo"}';

test('golden vectors: the canonical string and SHA-256 are pinned as literals', () => {
  assert.equal(proposalCanonicalForm(fixture), FIXTURE_CANONICAL);
  // Verified outside this code base with `printf '%s' <canonical> | shasum -a 256`.
  assert.equal(computeProposalHash(fixture), 'da54d20ad4c7a7ccde1565f1826bb2128dbf5dbae05b5ebec0342e5c30a98c27');
  assert.equal(fixture.canonicalHash, 'da54d20ad4c7a7ccde1565f1826bb2128dbf5dbae05b5ebec0342e5c30a98c27');

  const unicode = { 'é': 'ñ', b: [1, { z: null, a: true }], a: '\u{1F600}', 'éx': 'é' };
  assert.equal(canonicalize(unicode), '{"a":"😀","b":[1,{"a":true,"z":null}],"é":"ñ","éx":"é"}');
  assert.equal(canonicalHash(unicode), '43dc5c2506a90a4f76c7c5eb213b43db50910b09a73d1a80e75ff4f5d78bd85c');

  assert.equal(canonicalize({ b: 2, a: 1, ab: 3, B: 0 }), '{"B":0,"a":1,"ab":3,"b":2}');
  assert.equal(canonicalHash({}), '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
  assert.equal(canonicalHash({ a: 1, b: [] }), 'f87e4099e9be5e75094e0a4f46d3dc18a9c37429314a5a2490fb78d31e7e170c');
});

function leafPaths(value: unknown, path: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(value)) return value.flatMap((item, index) => leafPaths(item, [...path, index]));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).flatMap(([key, item]) => leafPaths(item, [...path, key]));
  }
  return [path];
}

test('hash changes when any single field of the fixture changes', () => {
  const base = computeProposalHash(fixture);
  const paths = leafPaths(fixture).filter((path) => path.join('.') !== 'canonicalHash');
  assert.ok(paths.length >= 30);
  for (const path of paths) {
    const copy = structuredClone(fixture) as unknown as Record<string | number, unknown>;
    let parent = copy;
    for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
    const last = path[path.length - 1]!;
    const current = parent[last];
    parent[last] = typeof current === 'number' ? current + 1 : typeof current === 'string' ? `${current}x` : current === null ? 'x' : current;
    assert.notEqual(computeProposalHash(copy as never), base, `changing ${path.join('.')} did not change the hash`);
  }
});

test('an own __proto__ key is data: objects that differ there do not collide', () => {
  const one = JSON.parse('{"a":1,"__proto__":{"x":1}}') as unknown;
  const two = JSON.parse('{"a":1,"__proto__":{"x":2}}') as unknown;
  assert.equal(canonicalize(one), '{"__proto__":{"x":1},"a":1}');
  assert.notEqual(canonicalize(one), canonicalize(two));
  assert.notEqual(canonicalHash(one), canonicalHash(two));
  assert.notEqual(canonicalHash(one), canonicalHash({ a: 1 }));
});

test('rejects values that have no canonical form', () => {
  assert.throws(() => canonicalize({ n: Number.NaN }), TypeError);
  assert.throws(() => canonicalize({ f: () => 1 }), TypeError);
  assert.throws(() => canonicalize([undefined]), TypeError);
  assert.throws(() => canonicalize({ 'é': 1, 'é': 2 }), TypeError);
});
