import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CreateStartUpPageContainer, RebuildPageContainer, TextContainerUpgrade } from '@evenrealities/even_hub_sdk';
import { FakeBridge } from './fakes.ts';
import { initialState } from './machine.ts';
import type { AppState, Screen } from './machine.ts';
import { createRenderer } from './render.ts';
import { detail, inbox, inboxItem, proposal } from './testkit.ts';
import { buildView } from './view.ts';

const quiet = (): void => undefined;

function at(screen: Screen, extra: Partial<AppState> = {}): AppState {
  return { ...initialState(), screen, ...extra };
}

const root = (n: number) => at({ kind: 'root' }, { inbox: inbox(Array.from({ length: n }, (_, i) => inboxItem({ id: `i${i}` }))) });
const listScreen = at({ kind: 'inbox' }, { inbox: inbox() });
const detailScreen = (page: number) => at({ kind: 'detail', itemId: 'item_1', page }, { detail: detail() });

test('the startup page is created once and later screens do not create it again', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  await renderer.show(buildView(at({ kind: 'boot' })), 0);
  await renderer.show(buildView(root(1)), 1);
  await renderer.show(buildView(listScreen), 2);
  assert.equal(bridge.count('create'), 1);
});

test('text that changes inside one structure goes through textContainerUpgrade, not a rebuild', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  await renderer.show(buildView(detailScreen(0)), 1);
  const rebuilds = bridge.count('rebuild');
  await renderer.show(buildView(detailScreen(1)), 2);
  await renderer.show(buildView(detailScreen(2)), 3);
  assert.equal(bridge.count('rebuild'), rebuilds, 'paging a card never rebuilds the page');
  assert.ok(bridge.count('upgrade') >= 4);
  assert.match(bridge.header(), /Evidence/);
});

test('an unchanged view makes no bridge call at all', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  const view = buildView(root(1));
  await renderer.show(view, 1);
  const before = bridge.calls.length;
  await renderer.show(buildView(root(1)), 1);
  await renderer.show(buildView(root(1)), 2);
  assert.equal(bridge.calls.length, before);
  assert.equal(renderer.expected().revision, 2, 'but the revision on screen still follows');
});

test('a different structure is a rebuild with fresh container names', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  await renderer.show(buildView(root(1)), 1);
  const firstCapture = renderer.expected().capture!;
  await renderer.show(buildView(listScreen), 2);
  assert.equal(bridge.count('rebuild'), 1);
  const listCapture = renderer.expected().capture!;
  assert.equal(listCapture.kind, 'list');
  assert.notEqual(listCapture.name, firstCapture.name);
  await renderer.show(buildView(root(1)), 3);
  assert.equal(bridge.count('rebuild'), 2);
  assert.notEqual(renderer.expected().capture!.name, firstCapture.name, 'a page that comes back still has new names');
});

test('changed list rows are a structure change because lists cannot be updated in place', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  await renderer.show(buildView(at({ kind: 'inbox' }, { inbox: inbox([inboxItem({ id: 'a', summary: 'One' })], 'v1') })), 1);
  await renderer.show(buildView(at({ kind: 'inbox' }, { inbox: inbox([inboxItem({ id: 'a', summary: 'Two' })], 'v2') })), 2);
  assert.equal(bridge.count('rebuild'), 1);
  assert.match(bridge.list[0]!, /Two/);
});

test('every page has exactly one capturing container, unique ids and names of at most 16 characters', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  const states = [at({ kind: 'boot' }), root(1), listScreen, detailScreen(0), at({ kind: 'preview', page: 0 }, { proposal: proposal() })];
  for (const [i, state] of states.entries()) {
    await renderer.show(buildView(state), i);
    const last = bridge.calls.filter((c) => c.method === 'create' || c.method === 'rebuild').at(-1)!.detail as CreateStartUpPageContainer | RebuildPageContainer;
    const containers = [...(last.textObject ?? []), ...(last.listObject ?? [])];
    assert.equal(last.containerTotalNum, containers.length);
    assert.equal(containers.filter((c) => c.isEventCapture === 1).length, 1);
    assert.equal(new Set(containers.map((c) => c.containerID)).size, containers.length);
    assert.equal(new Set(containers.map((c) => c.containerName)).size, containers.length);
    assert.ok(containers.every((c) => (c.containerName ?? '').length <= 16 && (c.containerID ?? 0) >= 1));
    assert.ok((last.textObject ?? []).length <= 8);
  }
});

test('no input is accepted while a rebuild is in flight, and the new page is expected afterwards', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  await renderer.show(buildView(root(1)), 1);
  let open!: () => void;
  bridge.rebuildGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const shown = renderer.show(buildView(listScreen), 2);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(renderer.expected().capture, null);
  assert.equal(renderer.expected().revision, 1);
  open();
  await shown;
  assert.equal(renderer.expected().revision, 2);
  assert.equal(renderer.expected().capture?.kind, 'list');
});

test('a timed-out rebuild quarantines input and ignores its late completion without overlapping another draw', async () => {
  const bridge = new FakeBridge();
  const logs: string[] = [];
  const renderer = createRenderer(bridge, (message) => logs.push(message), () => 100, 15);
  await renderer.show(buildView(root(1)), 1);
  let release!: () => void;
  bridge.rebuildGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const inFlight = renderer.show(buildView(listScreen), 2);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(renderer.failed(), true);
  assert.equal(renderer.stalled(), true);
  assert.equal(renderer.expected().capture, null, 'events from the old page cannot be accepted');
  assert.equal(renderer.expected().revision, 1, 'a pending draw never publishes the new revision');
  const rebuildsAtTimeout = bridge.count('rebuild');

  await renderer.show(buildView(detailScreen(0)), 3);
  assert.equal(bridge.count('rebuild'), rebuildsAtTimeout, 'the quarantined renderer never overlaps another bridge draw');
  release();
  await inFlight;
  await new Promise((resolve) => setTimeout(resolve, 5));

  assert.equal(bridge.capture?.kind, 'list', 'the fake host may apply the late operation');
  assert.equal(renderer.expected().capture, null, 'late completion does not restore input capture');
  assert.equal(renderer.expected().revision, 1, 'late completion does not publish stale revision 2');
  assert.equal(renderer.stalled(), true);
  assert.equal(bridge.count('rebuild'), rebuildsAtTimeout);
  assert.ok(logs.some((message) => message.includes('late render bridge completion ignored: rebuildPageContainer')));
});

test('the revision on screen changes only after the text really reached the glasses', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  await renderer.show(buildView(detailScreen(0)), 1);
  const slow = new Promise<void>((resolve) => setTimeout(resolve, 20));
  const original = bridge.textContainerUpgrade.bind(bridge);
  bridge.textContainerUpgrade = async (upgrade: TextContainerUpgrade) => {
    await slow;
    return original(upgrade);
  };
  const shown = renderer.show(buildView(detailScreen(1)), 2);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(renderer.expected().revision, 1);
  await shown;
  assert.equal(renderer.expected().revision, 2);
});

test('rapid changes are coalesced and the last view wins', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  await renderer.show(buildView(root(1)), 1);
  await Promise.all([
    renderer.show(buildView(detailScreen(0)), 2),
    renderer.show(buildView(listScreen), 3),
    renderer.show(buildView(root(2)), 4),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(renderer.expected().revision, 4);
  assert.match(bridge.body(), /2 open items/);
});

test('a refused rebuild keeps the old revision, reports failure and is retried', async () => {
  const bridge = new FakeBridge();
  const logs: string[] = [];
  const renderer = createRenderer(bridge, (m) => logs.push(m));
  await renderer.show(buildView(root(1)), 1);
  bridge.rebuildResult = false;
  await renderer.show(buildView(listScreen), 2);
  assert.equal(renderer.failed(), true);
  assert.equal(renderer.expected().revision, 1, 'input stays tied to the page that is really shown');
  assert.ok(renderer.expected().capture !== null);
  assert.ok(logs.some((l) => l.includes('rebuildPageContainer returned false')));

  bridge.rebuildResult = true;
  await renderer.retry();
  assert.equal(renderer.failed(), false);
  assert.equal(renderer.expected().revision, 2);
});

test('a startup page that is refused is reported and nothing is accepted', async () => {
  const bridge = new FakeBridge();
  bridge.createResult = 1;
  bridge.rebuildResult = false;
  const renderer = createRenderer(bridge, quiet);
  await renderer.show(buildView(at({ kind: 'boot' })), 0);
  assert.equal(renderer.failed(), true);
  assert.equal(renderer.expected().capture, null);
});

test('text over 999 bytes never reaches the bridge', async () => {
  const bridge = new FakeBridge();
  const renderer = createRenderer(bridge, quiet);
  const huge = { ...buildView(at({ kind: 'notice', text: 'x', next: 'root', itemId: null })) };
  huge.texts = huge.texts.map((t) => (t.name === 'body' ? { ...t, content: 'y'.repeat(2000) } : t));
  await renderer.show(huge, 1);
  assert.ok(Buffer.byteLength(bridge.body()) <= 999);
});

test('a refused startup page is replaced by a rebuild and then counts as created', async () => {
  const bridge = new FakeBridge();
  bridge.createResult = 1;
  const renderer = createRenderer(bridge, quiet);
  await renderer.show(buildView(at({ kind: 'boot' })), 0);
  assert.equal(renderer.failed(), false);
  assert.notEqual(renderer.expected().capture, null);
  await renderer.show(buildView(root(1)), 1);
  assert.equal(bridge.count('create'), 1, 'later screens do not try to create it again');
});

test('the draw time of a revision moves only when the revision does', async () => {
  const bridge = new FakeBridge();
  let clock = 100;
  const renderer = createRenderer(bridge, quiet, () => clock);
  await renderer.show(buildView(detailScreen(0)), 1);
  assert.equal(renderer.expected().shownAt, 100);
  clock = 500;
  await renderer.show(buildView(detailScreen(0)), 1);
  assert.equal(renderer.expected().shownAt, 100, 'the same revision drawn again keeps its time');
  await renderer.show(buildView(detailScreen(1)), 2);
  assert.equal(renderer.expected().shownAt, 500);
  clock = 900;
  await renderer.show(buildView(listScreen), 3);
  assert.equal(renderer.expected().shownAt, 900, 'a rebuild stamps the new page');
});
