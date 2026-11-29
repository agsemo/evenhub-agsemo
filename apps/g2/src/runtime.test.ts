import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OsEventTypeList, evenHubEventFromJson } from '@evenrealities/even_hub_sdk';
import { inspectWav } from '../../../src/agsemo/packs/work/audio.ts';
import { createApi } from './api.ts';
import { FakeBridge, FakeServer } from './fakes.ts';
import { createMic } from './mic.ts';
import type { Mic } from './mic.ts';
import { createRuntime } from './runtime.ts';
import type { Runtime, TokenRef } from './runtime.ts';
import { SOFT_LIMIT_MS } from './recording.ts';
import { createSessionStore } from './storage.ts';
import { proposal, receipt } from './testkit.ts';

interface Rig {
  bridge: FakeBridge;
  server: FakeServer;
  runtime: Runtime;
  token: TokenRef;
  logs: string[];
  clock: { now: number };
}

function rig(options: { bridge?: FakeBridge; server?: FakeServer; token?: string | null; resume?: string | null; mic?: (bridge: FakeBridge) => Mic; renderTimeoutMs?: number; onRenderStall?: () => void } = {}): Rig {
  const bridge = options.bridge ?? new FakeBridge();
  const server = options.server ?? new FakeServer();
  const clock = { now: 1_000_000 };
  const token: TokenRef = { value: null };
  const logs: string[] = [];
  const store = createSessionStore(bridge, () => clock.now);
  if (options.token !== undefined && options.token !== null) bridge.storage.set('agsemo.session', JSON.stringify({ t: options.token, e: clock.now + 3_600_000 }));
  if (options.resume !== undefined && options.resume !== null) bridge.storage.set('agsemo.resume', options.resume);
  const api = createApi({ base: 'http://api.test', fetch: server.fetch, getToken: () => token.value });
  const runtime = createRuntime({ bridge, api, store, mic: options.mic === undefined ? createMic(bridge) : options.mic(bridge), token, now: () => clock.now, log: (m) => logs.push(m), renderTimeoutMs: options.renderTimeoutMs, onRenderStall: options.onRenderStall });
  return { bridge, server, runtime, token, logs, clock };
}

/** Delivers an event and lets every request and draw that follows finish. */
async function send(r: Rig, event: Parameters<Runtime['onEvent']>[0], advanceMs = 1_000): Promise<void> {
  r.clock.now += advanceMs;
  r.runtime.onEvent(event);
  await r.runtime.idle();
}

async function poll(r: Rig): Promise<void> {
  await r.runtime.pollOnce();
  await r.runtime.idle();
}

async function start(r: Rig): Promise<void> {
  await r.runtime.start();
  await r.runtime.idle();
}

/** Boots a paired device and walks to the first preview page. */
async function toPreview(r: Rig): Promise<void> {
  await start(r);
  await send(r, r.bridge.click()); // root -> inbox
  await send(r, r.bridge.listClick(0)); // open the first item
  await send(r, r.bridge.click()); // detail -> templates
  await send(r, r.bridge.listClick(0)); // draft with the first template
}

const LONG_PRESS = (b: FakeBridge) => b.sys(OsEventTypeList.LONG_PRESS_EVENT);
const RELEASE = (b: FakeBridge) => b.sys(OsEventTypeList.LONG_PRESS_RELEASE_EVENT);

// ---------------------------------------------------------------------------

test('pairing: the code is shown, the poll secret authorizes the poll, the token is stored and never leaves the header', async () => {
  const r = rig();
  await start(r);
  assert.match(r.bridge.body(), /\/pair ABCD2345/);
  assert.equal(r.token.value, null);

  await poll(r);
  assert.match(r.bridge.body(), /\/pair ABCD2345/, 'still waiting');
  r.server.pairingReady = true;
  await poll(r);
  assert.equal(r.token.value, r.server.deviceToken);
  const stored = JSON.parse(r.bridge.storage.get('agsemo.session')!) as { t: string };
  assert.equal(stored.t, r.server.deviceToken, 'saved with the bridge storage');
  assert.match(r.bridge.body(), /Paired/);

  const pollRequests = r.server.requests.filter((q) => q.path === '/v1/pairing/sessions/ps_1');
  assert.ok(pollRequests.every((q) => q.headers.Authorization === `Bearer ${r.server.pollSecret}`));
  // The token is in no URL, no log line and no text on the glasses.
  assert.ok(r.server.requests.every((q) => !q.path.includes(r.server.deviceToken)));
  assert.ok(r.logs.every((l) => !l.includes(r.server.deviceToken) && !l.includes(r.server.pollSecret)));
  assert.ok(!r.bridge.screenText().includes(r.server.deviceToken));
});

test('P0-11 the whole loop by gestures: click opens the item, scroll pages the preview, long press on the last page confirms once', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await toPreview(r);
  assert.match(r.bridge.header(), /^Review 1\/2 · Telegram/);
  assert.match(r.bridge.body(), /To: Demo Group/);
  assert.match(r.bridge.body(), /approved by Demo Owner/, 'the attribution is part of the exact text');
  assert.equal(r.server.confirmed.length, 0, 'drafting wrote nothing');

  await send(r, r.bridge.click()); // a click moves to the next page and never confirms
  assert.match(r.bridge.header(), /^Review 2\/2 · Notion/);
  assert.match(r.bridge.body(), /Task: Follow up/);
  assert.match(r.bridge.body(), /Due: Nov 27, 2026, 16:00 UTC\+01:00 \(Europe\/Berlin\)/);
  assert.match(r.bridge.footer(), /Hold to confirm/);
  await send(r, r.bridge.click());
  await send(r, r.bridge.click());
  assert.equal(r.server.confirmed.length, 0, 'clicks never confirm');

  await send(r, LONG_PRESS(r.bridge), 1_000);
  assert.equal(r.server.confirmed.length, 1);
  assert.deepEqual(r.server.confirmed[0], { revision: 1, hash: 'a'.repeat(64), nonce: 'nonce_1' });

  // A repeated press while the receipt is up confirms nothing more.
  await send(r, LONG_PRESS(r.bridge), 1_000);
  assert.equal(r.server.confirmed.length, 1);
  assert.match(r.bridge.body(), /Notion: created/);
});

test('P0-11 a long press on the first preview page does not confirm', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await toPreview(r);
  await send(r, LONG_PRESS(r.bridge), 1_000);
  assert.equal(r.server.confirmed.length, 0);
  assert.equal(r.bridge.count('shutdown'), 0);
});

test('P0-11 a long press that follows a click within 400 ms is the tail of that click and confirms nothing', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await toPreview(r);
  // Click to the last page, then a stray long press 100 ms later.
  await send(r, r.bridge.click(), 1_000);
  assert.match(r.bridge.footer(), /Hold to confirm/);
  await send(r, LONG_PRESS(r.bridge), 100);
  assert.equal(r.server.confirmed.length, 0);
  await send(r, RELEASE(r.bridge), 500);
  // A deliberate press later does confirm.
  await send(r, LONG_PRESS(r.bridge), 1_000);
  assert.equal(r.server.confirmed.length, 1);
});

test('P0-11 PARTIAL and UNKNOWN receipts show a status for each write', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  r.server.nextReceipt = receipt('PARTIAL', [['notion.create_task', 'SUCCEEDED'], ['telegram.reply', 'FAILED']]);
  await toPreview(r);
  await send(r, r.bridge.click());
  await send(r, LONG_PRESS(r.bridge), 1_000);
  assert.deepEqual(r.bridge.body().split('\n'), ['■ Partly done', 'Notion: created', 'Telegram: failed']);

  const u = rig({ token: 'dev_token_for_tests_only' });
  u.server.nextReceipt = receipt('UNKNOWN', [['notion.create_task', 'SUCCEEDED'], ['telegram.reply', 'UNKNOWN']]);
  await toPreview(u);
  await send(u, u.bridge.click());
  await send(u, LONG_PRESS(u.bridge), 1_000);
  assert.ok(u.bridge.body().split('\n').includes('Telegram result unknown. Do not retry yet.'));
});

test('a stalled receipt-to-inbox draw shows recovery before requesting host exit and ignores late completion and stale gestures', async () => {
  let recoveries = 0;
  let shutdownsAtRecovery = -1;
  let r!: Rig;
  r = rig({ token: 'dev_token_for_tests_only', renderTimeoutMs: 20, onRenderStall: () => {
    recoveries += 1;
    shutdownsAtRecovery = r.bridge.count('shutdown');
  } });
  await toPreview(r);
  await send(r, r.bridge.click());
  await send(r, LONG_PRESS(r.bridge), 1_000);
  assert.equal(r.server.confirmed.length, 1, 'the original confirmed write happened once');
  assert.equal(r.runtime.state().screen.kind, 'receipt');
  const receiptRevision = r.runtime.state().rev;
  const oldReceiptContainer = r.bridge.capture!;

  let releaseDraw!: () => void;
  r.bridge.rebuildGate = new Promise<void>((resolve) => {
    releaseDraw = resolve;
  });
  await send(r, r.bridge.click());
  assert.equal(r.runtime.state().screen.kind, 'inbox', 'the app state moved on while the bridge rebuild remained pending');
  assert.ok(r.runtime.state().rev > receiptRevision);
  r.bridge.shutDownPageContainer = async (mode) => {
    r.bridge.calls.push({ method: 'shutdown', detail: mode });
    throw new Error('simulated shutdown rejection');
  };

  r.runtime.onEvent(r.bridge.scrollOn(oldReceiptContainer, 'down'));
  r.runtime.onEvent(LONG_PRESS(r.bridge));
  r.runtime.tick();
  await r.runtime.idle();
  assert.equal(recoveries, 1, 'visible recovery is notified before the host exit request');
  assert.equal(shutdownsAtRecovery, 0, 'the WebView fallback is installed before the rejected host exit request');
  assert.equal(r.bridge.capture?.name, oldReceiptContainer.name, 'the fake host still displays its old page before the late bridge response');
  assert.equal(r.runtime.state().screen.kind, 'inbox');
  assert.equal(r.server.confirmed.length, 1, 'stale preview gestures cannot repeat the confirmed write');
  assert.equal(r.server.count('POST', '/v1/proposals/prop_1/confirm'), 1);
  assert.equal(r.bridge.count('shutdown'), 1, 'a stalled draw requests one host exit');
  assert.ok(r.logs.includes('render stalled; requesting host exit'));

  const rebuildsAtFailure = r.bridge.count('rebuild');
  releaseDraw();
  await new Promise((resolve) => setTimeout(resolve, 10));
  r.runtime.tick();
  await r.runtime.idle();
  assert.equal(recoveries, 1, 'the recovery UI is shown only once');
  assert.equal(r.runtime.state().screen.kind, 'inbox');
  assert.equal(r.bridge.count('rebuild'), rebuildsAtFailure, 'late completion does not start another draw or publish an expected view');
  assert.equal(r.bridge.capture?.kind, 'list', 'the fake host applied the late rebuild, but renderer remains quarantined');
  assert.equal(r.bridge.count('shutdown'), 1, 'late completion does not request repeated restarts');
  assert.equal(r.server.confirmed.length, 1);
  assert.equal(r.server.count('POST', '/v1/proposals/prop_1/confirm'), 1);
});

test('P0-11 root double click shows the system exit dialog and deeper screens go back', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await start(r);
  await send(r, r.bridge.click());
  assert.match(r.bridge.header(), /inbox/);
  await send(r, r.bridge.sys(OsEventTypeList.DOUBLE_CLICK_EVENT));
  assert.match(r.bridge.header(), /ready/, 'back to the root');
  assert.equal(r.bridge.count('shutdown'), 0);
  await send(r, r.bridge.sys(OsEventTypeList.DOUBLE_CLICK_EVENT));
  assert.deepEqual(r.bridge.calls.filter((c) => c.method === 'shutdown').map((c) => c.detail), [1]);
});

test('an event from the container of the previous page is ignored', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await start(r);
  const oldPage = r.bridge.capture!;
  await send(r, r.bridge.click()); // root -> inbox: a new page with new container names
  assert.notEqual(r.bridge.capture!.name, oldPage.name);
  const before = r.bridge.header();
  await send(r, r.bridge.scrollOn(oldPage, 'down'));
  assert.equal(r.bridge.header(), before);
  assert.ok(r.logs.some((l) => l.includes('another container')));
});

test('after a WebView restart the waiting draft is shown again and is never confirmed by itself', async () => {
  const first = rig({ token: 'dev_token_for_tests_only' });
  await toPreview(first);
  assert.equal(first.bridge.storage.get('agsemo.resume'), 'item_1', 'the open item is remembered');

  // New WebView: fresh runtime, same bridge storage and same server.
  const second = rig({ bridge: first.bridge, server: first.server });
  second.bridge.calls = [];
  await start(second);
  assert.match(second.bridge.body(), /Draft waiting/, 'the card of the item with its waiting draft');
  assert.equal(second.server.confirmed.length, 0);
  await send(second, second.bridge.click());
  assert.match(second.bridge.header(), /^Review 1\//, 'a click only reopens the preview');
  await send(second, LONG_PRESS(second.bridge), 1_000);
  assert.equal(second.server.confirmed.length, 0, 'a long press on the first page confirms nothing');
});

test('after a restart a confirmed draft shows its receipt', async () => {
  const first = rig({ token: 'dev_token_for_tests_only' });
  await toPreview(first);
  await send(first, first.bridge.click());
  await send(first, LONG_PRESS(first.bridge), 1_000);
  assert.equal(first.server.confirmed.length, 1);

  const second = rig({ bridge: first.bridge, server: first.server });
  await start(second);
  assert.match(second.bridge.body(), /Notion: created/);
  assert.equal(second.server.confirmed.length, 1, 'no second confirm');
});

test('polling uses the version of the active screen and a 304 changes nothing', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await start(r);
  const renders = r.bridge.calls.length;
  await poll(r);
  await poll(r);
  const inboxCalls = r.server.requests.filter((q) => q.path === '/v1/inbox');
  assert.ok(inboxCalls.length >= 3);
  assert.equal(inboxCalls[0]!.headers['If-None-Match'], undefined, 'the first load has no version');
  assert.ok(inboxCalls.slice(1).every((q) => q.headers['If-None-Match'] === '"v1."'), 'later polls send the version they hold');
  assert.equal(r.bridge.calls.length, renders, 'an unchanged answer draws nothing');
  assert.equal(r.runtime.pollDelay(), 2000);
});

test('polling follows the screen: the detail card polls its item, the template list polls nothing', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await start(r);
  await send(r, r.bridge.click());
  await send(r, r.bridge.listClick(0));
  const items = () => r.server.count('GET', '/v1/items/item_1');
  const afterOpen = items();
  await poll(r);
  assert.equal(items(), afterOpen + 1);
  assert.equal(r.server.requests.at(-1)!.headers['If-None-Match'], '"d1."');
  await send(r, r.bridge.click()); // templates
  const requests = r.server.requests.length;
  await poll(r);
  assert.equal(r.server.requests.length, requests, 'no request on a screen that does not change by itself');
});

test('a 401 clears the stored token and starts pairing', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await start(r);
  r.server.rejectToken = true;
  await poll(r);
  assert.equal(r.token.value, null);
  assert.equal(r.bridge.storage.get('agsemo.session'), '');
  assert.match(r.bridge.body(), /\/pair ABCD2345/);
});

test('a server that is down leaves the root usable and marked offline', async () => {
  const bridge = new FakeBridge();
  const server = new FakeServer();
  server.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  const r = rig({ bridge, server, token: 'dev_token_for_tests_only' });
  await start(r);
  assert.match(r.bridge.header(), /offline/);
  assert.match(r.bridge.body(), /Server not reachable/);
});

// ---------------------------------------------------------------------------
// Push-to-talk
// ---------------------------------------------------------------------------

async function toDetail(r: Rig): Promise<void> {
  await start(r);
  await send(r, r.bridge.click());
  await send(r, r.bridge.listClick(0));
  assert.match(r.bridge.header(), /Request 1\//);
}

test('push-to-talk: a long press opens the glasses microphone, frames are collected, release uploads a WAV', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await toDetail(r);
  assert.equal(r.bridge.count('mic_on'), 0, 'nothing records without a held gesture');

  await send(r, LONG_PRESS(r.bridge), 1_000);
  assert.deepEqual(r.bridge.calls.filter((c) => c.method === 'mic_on').map((c) => c.detail), ['glasses']);
  assert.equal(r.bridge.micOpen, true);

  // Five frames of 100 ms, then a tick so that the indicator is drawn.
  for (let i = 0; i < 5; i += 1) await send(r, r.bridge.audio(3200), 1_300);
  r.runtime.tick();
  await r.runtime.idle();
  assert.match(r.bridge.footer(), /^● REC 0:0[5-7]/);

  await send(r, RELEASE(r.bridge), 100);
  assert.equal(r.bridge.micOpen, false, 'released: the microphone is closed');
  assert.equal(r.server.audioTurns.length, 1);
  const upload = r.server.audioTurns[0]!;
  assert.equal(upload.mimeType, 'audio/wav');
  const wav = Uint8Array.from(Buffer.from(upload.audioBase64, 'base64'));
  assert.deepEqual(inspectWav(wav), { ok: true, pcmBytes: 5 * 3200 });
  assert.match(r.bridge.header(), /^Review 1\//, 'the answer is a draft to preview');
  assert.equal(r.server.confirmed.length, 0);

  const upRequest = r.server.requests.find((q) => q.path === '/v1/audio-turns')!;
  assert.equal(upRequest.headers.Authorization, 'Bearer dev_token_for_tests_only');
  assert.ok(r.logs.every((l) => !l.includes(upload.audioBase64.slice(0, 40))), 'raw audio is not logged');
  assert.ok(r.logs.every((l) => !/\d+,\d+,\d+/.test(l)), 'no sample dump in the logs');
});

test('push-to-talk ends by itself at the soft limit and sends what was heard', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await toDetail(r);
  await send(r, LONG_PRESS(r.bridge), 1_000);
  await send(r, r.bridge.audio(32_000), 100);
  r.clock.now += SOFT_LIMIT_MS;
  r.runtime.tick();
  await r.runtime.idle();
  assert.equal(r.bridge.micOpen, false);
  assert.equal(r.server.audioTurns.length, 1);
  // The release that follows is harmless.
  await send(r, RELEASE(r.bridge), 100);
  assert.equal(r.server.audioTurns.length, 1);
});

test('push-to-talk stops at 480000 bytes whatever the clock says and never uploads more', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await toDetail(r);
  await send(r, LONG_PRESS(r.bridge), 1_000);
  for (let i = 0; i < 160; i += 1) r.runtime.onEvent(r.bridge.audio(3200));
  await r.runtime.idle();
  assert.equal(r.bridge.micOpen, false, 'closed at the byte limit');
  assert.equal(r.server.audioTurns.length, 1);
  const wav = Uint8Array.from(Buffer.from(r.server.audioTurns[0]!.audioBase64, 'base64'));
  assert.deepEqual(inspectWav(wav), { ok: true, pcmBytes: 480_000 });
});

test('the microphone is closed and nothing is uploaded on cancel, on exit and when the app loses the foreground', async () => {
  // Cancel by another gesture during the hold.
  let r = rig({ token: 'dev_token_for_tests_only' });
  await toDetail(r);
  await send(r, LONG_PRESS(r.bridge), 1_000);
  await send(r, r.bridge.audio(3200), 100);
  await send(r, r.bridge.sys(OsEventTypeList.DOUBLE_CLICK_EVENT), 100);
  assert.equal(r.bridge.micOpen, false);
  assert.equal(r.server.audioTurns.length, 0);

  // The system takes the foreground away.
  r = rig({ token: 'dev_token_for_tests_only' });
  await toDetail(r);
  await send(r, LONG_PRESS(r.bridge), 1_000);
  await send(r, r.bridge.sys(OsEventTypeList.FOREGROUND_EXIT_EVENT), 100);
  assert.equal(r.bridge.micOpen, false);
  assert.equal(r.server.audioTurns.length, 0);

  // The session ends under a held press: the screen changes and the microphone closes.
  r = rig({ token: 'dev_token_for_tests_only' });
  await toDetail(r);
  await send(r, LONG_PRESS(r.bridge), 1_000);
  r.server.rejectToken = true;
  await poll(r);
  assert.equal(r.bridge.micOpen, false);
  assert.equal(r.server.audioTurns.length, 0);
});

test('when the server has no speech recognition the app falls back to templates and says so', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  r.server.audioStatus = 'not_configured';
  await toDetail(r);
  await send(r, LONG_PRESS(r.bridge), 1_000);
  await send(r, r.bridge.audio(16_000), 100);
  await send(r, RELEASE(r.bridge), 100);
  assert.match(r.bridge.body(), /Voice is not available/);
  assert.equal(r.bridge.micOpen, false);
  await send(r, r.bridge.click());
  assert.match(r.bridge.header(), /reply/, 'the template list is next');
  assert.ok(r.bridge.list.includes('Got it, add a task'));
});

test('a hold with almost no audio sends nothing', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await toDetail(r);
  await send(r, LONG_PRESS(r.bridge), 1_000);
  await send(r, r.bridge.audio(320), 50);
  await send(r, RELEASE(r.bridge), 50);
  assert.equal(r.server.audioTurns.length, 0);
  assert.match(r.bridge.body(), /Too short/);
});

test('shutdown closes an open microphone before the exit dialog', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await start(r);
  await send(r, r.bridge.sys(OsEventTypeList.DOUBLE_CLICK_EVENT));
  assert.equal(r.bridge.count('shutdown'), 1);
  assert.equal(r.bridge.micOpen, false);
});

test('the microphone is cancelled before the exit dialog is asked for', async () => {
  const order: string[] = [];
  const r = rig({
    token: 'dev_token_for_tests_only',
    mic: (bridge) => {
      const mic = createMic(bridge);
      return {
        ...mic,
        cancel: async () => {
          order.push('mic.cancel');
          await mic.cancel();
        },
      };
    },
  });
  const shutdown = r.bridge.shutDownPageContainer.bind(r.bridge);
  r.bridge.shutDownPageContainer = async (mode: number) => {
    order.push('shutdown');
    return shutdown(mode);
  };
  await start(r);
  order.length = 0;
  await send(r, r.bridge.sys(OsEventTypeList.DOUBLE_CLICK_EVENT));
  assert.deepEqual(order, ['mic.cancel', 'shutdown']);
});

test('rejecting a draft sends a cancel and nothing is written', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await toPreview(r);
  await send(r, r.bridge.sys(OsEventTypeList.DOUBLE_CLICK_EVENT));
  assert.equal(r.server.count('POST', '/v1/proposals/prop_1/cancel'), 1);
  assert.equal(r.server.confirmed.length, 0);
  assert.match(r.bridge.header(), /Request 1\//);
  void proposal;
});

// ---------------------------------------------------------------------------
// Restart, startup and foreground
// ---------------------------------------------------------------------------

test('a restart while a confirm is in flight keeps the item pointer and reopens the item', async () => {
  const server = new FakeServer();
  const answer = server.fetch;
  // The confirm request never answers: the WebView is killed while the screen says Confirming.
  server.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    String(input).endsWith('/confirm') ? new Promise<Response>(() => undefined) : answer(input, init)) as typeof fetch;
  const first = rig({ server, token: 'dev_token_for_tests_only' });
  await toPreview(first);
  await send(first, first.bridge.click());
  first.clock.now += 1_000;
  first.runtime.onEvent(LONG_PRESS(first.bridge));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(first.runtime.state().screen.kind, 'confirming');
  assert.equal(first.bridge.storage.get('agsemo.resume'), 'item_1', 'the pointer is kept while the confirm is in flight');

  const second = rig({ bridge: first.bridge, server: new FakeServer() });
  await start(second);
  assert.match(second.bridge.header(), /Request 1\//, 'the restart lands on the item, not on the root');
});

test('a restart before the first inbox answer keeps the remembered item for the next restart', async () => {
  const first = rig({ token: 'dev_token_for_tests_only' });
  await toPreview(first);
  assert.equal(first.bridge.storage.get('agsemo.resume'), 'item_1');

  // Second run: the server does not answer, and the WebView is killed again.
  const hung = new FakeServer();
  hung.fetch = (() => new Promise<Response>(() => undefined)) as typeof fetch;
  const second = rig({ bridge: first.bridge, server: hung });
  await second.runtime.start();
  assert.equal(second.runtime.state().screen.kind, 'busy');
  assert.equal(second.bridge.storage.get('agsemo.resume'), 'item_1');

  const third = rig({ bridge: first.bridge, server: first.server });
  await start(third);
  assert.match(third.bridge.body(), /Draft waiting/, 'the third run still lands on the item');
});

test('a startup page that is refused once is drawn again and the app then starts', async () => {
  const bridge = new FakeBridge();
  bridge.createResult = 1;
  bridge.rebuildResult = false;
  const r = rig({ bridge, token: 'dev_token_for_tests_only' });
  await start(r);
  assert.notEqual(r.runtime.state().screen.kind, 'boot', 'the app started although nothing is on the glasses');
  assert.equal(bridge.capture, null);
  assert.ok(r.logs.some((l) => l.includes('startup page was not created')));

  // Nothing is accepted while no page is on the glasses.
  const before = r.runtime.state().rev;
  await send(r, r.bridge.click());
  assert.equal(r.runtime.state().rev, before);

  bridge.createResult = 0;
  r.runtime.tick();
  await r.runtime.idle();
  assert.match(bridge.header(), /agsemo/);
  await poll(r);
  assert.match(bridge.header(), /ready/, 'the app is on the root now');
});

test('when the host refuses a second startup page the current page is replaced instead', async () => {
  const bridge = new FakeBridge();
  bridge.createResult = 1;
  const r = rig({ bridge, token: 'dev_token_for_tests_only' });
  await start(r);
  assert.ok(bridge.capture !== null, 'the page was put on the glasses by a rebuild');
  assert.match(bridge.header(), /ready/);
});

test('while the app is in the background nothing is polled or drawn, and coming back redraws and fetches once', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await start(r);
  await send(r, r.bridge.sys(OsEventTypeList.FOREGROUND_EXIT_EVENT));
  const requests = r.server.requests.length;
  const calls = r.bridge.calls.length;
  r.clock.now += 5_000;
  r.runtime.tick();
  await poll(r);
  assert.equal(r.server.requests.length, requests, 'no poll while hidden');
  assert.equal(r.bridge.calls.length, calls, 'no draw while hidden');

  await send(r, r.bridge.sys(OsEventTypeList.FOREGROUND_ENTER_EVENT));
  assert.equal(r.server.requests.length, requests + 1, 'one fetch on return');
  await poll(r);
  assert.ok(r.server.requests.length > requests + 1, 'polling is back');
});

test('a foreground exit delivered as a text event closes the microphone too', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  await toDetail(r);
  await send(r, LONG_PRESS(r.bridge), 1_000);
  assert.equal(r.bridge.micOpen, true);
  const c = r.bridge.capture!;
  const exit = evenHubEventFromJson({
    type: 'textEvent',
    jsonData: { containerID: c.id, containerName: c.name, eventType: OsEventTypeList.FOREGROUND_EXIT_EVENT },
  });
  await send(r, exit, 100);
  assert.equal(r.bridge.micOpen, false);
});

test('a long press delivered right after the preview text changed does not confirm the new text', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  const reply = proposal().steps.filter((s) => s.type === 'telegram.reply');
  r.server.nextProposal = proposal({ steps: reply });
  await toPreview(r);
  assert.match(r.bridge.footer(), /Hold to confirm/, 'a one-page preview: page one is the last page');

  // The server revises the draft; the poll draws it, and the old press arrives 100 ms later.
  r.server.proposalNow = { ...r.server.nextProposal, revision: 2, canonicalHash: 'c'.repeat(64), nonce: 'nonce_2', version: '2.AWAITING_CONFIRMATION' };
  await poll(r);
  await send(r, LONG_PRESS(r.bridge), 100);
  assert.equal(r.server.confirmed.length, 0);
  await send(r, RELEASE(r.bridge), 100);

  await send(r, LONG_PRESS(r.bridge), 1_000);
  assert.deepEqual(r.server.confirmed, [{ revision: 2, hash: 'c'.repeat(64), nonce: 'nonce_2' }]);
});

// --- AI draft entry (#22 #24) -----------------------------------------------------------------------------------

/** Boots a paired device and walks to the reply list of the first item. */
async function toReplyList(r: Rig): Promise<void> {
  await start(r);
  await send(r, r.bridge.click()); // root -> inbox
  await send(r, r.bridge.listClick(0)); // open the first item
  await send(r, r.bridge.click()); // detail -> templates
}

test('#22 the reply list offers AI draft first only when the server says it is available', async () => {
  const plain = rig({ token: 'dev_token_for_tests_only' });
  await toReplyList(plain);
  assert.deepEqual(plain.bridge.list, ['Got it, add a task', 'Received']);

  const ai = rig({ token: 'dev_token_for_tests_only' });
  ai.server.itemDetail = { ...ai.server.itemDetail, aiDraft: true };
  await toReplyList(ai);
  assert.deepEqual(ai.bridge.list, ['AI draft', 'Got it, add a task', 'Received']);
});

test('#22 choosing AI draft sends one AI_DRAFT turn with no text and opens the AI preview, and nothing is confirmed', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  r.server.itemDetail = { ...r.server.itemDetail, aiDraft: true };
  r.server.nextProposal = proposal({ draft: { source: 'AI', claims: [{ text: 'Wanted by Friday', evidenceRef: 'ev_1', assumption: false }] } });
  await toReplyList(r);
  await send(r, r.bridge.listClick(0));
  assert.deepEqual(r.server.turns, [{ kind: 'AI_DRAFT', itemId: 'item_1' }]);
  assert.match(r.bridge.header(), /Review 1\/\d · AI draft/);
  assert.match(r.bridge.body(), /Written by AI/);
  assert.match(r.bridge.body(), /Wanted by Friday/);
  assert.equal(r.server.confirmed.length, 0);
  // A click only turns the page, as for any draft. Nothing is sent from here without the long press on the last page.
  await send(r, r.bridge.click());
  assert.equal(r.server.confirmed.length, 0);
  assert.match(r.bridge.body(), /To: /);
});

test('#25 AC1 when the AI draft failed the glasses show a short notice and then the reply list', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  r.server.itemDetail = { ...r.server.itemDetail, aiDraft: true };
  r.server.aiDraftResult = 'failed';
  await toReplyList(r);
  await send(r, r.bridge.listClick(0));
  assert.match(r.bridge.body(), /The AI draft did not work\. Pick a reply from the list\./);
  assert.equal(r.server.confirmed.length, 0);
  await send(r, r.bridge.click());
  assert.match(r.bridge.header(), /reply/);
  assert.deepEqual(r.bridge.list, ['AI draft', 'Got it, add a task', 'Received']);

  // The manual path works from here.
  await send(r, r.bridge.listClick(2));
  assert.deepEqual(r.server.turns.at(-1), { kind: 'TEMPLATE', itemId: 'item_1', templateId: 'received', targetRef: 'tgt_1' });
  assert.match(r.bridge.header(), /Review/);
});

test('#25 over the daily limit the glasses say so and keep the reply list', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  r.server.itemDetail = { ...r.server.itemDetail, aiDraft: true };
  r.server.aiDraftResult = 'rate_limited';
  await toReplyList(r);
  await send(r, r.bridge.listClick(0));
  assert.match(r.bridge.body(), /daily AI limit is used up/);
  await send(r, r.bridge.click());
  assert.ok(r.bridge.list.includes('Received'));
});

test('#22 the AI draft request and its answer are not logged', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  r.server.itemDetail = { ...r.server.itemDetail, aiDraft: true };
  r.server.nextProposal = proposal({ draft: { source: 'AI', claims: [{ text: 'SECRET-CLAIM-TEXT', evidenceRef: null, assumption: true }] } });
  await toReplyList(r);
  await send(r, r.bridge.listClick(0));
  const logged = r.logs.join('\n');
  assert.ok(!logged.includes('SECRET-CLAIM-TEXT'));
  assert.ok(!logged.includes('dev_token_for_tests_only'));
});

// --- "no due date" (#27) ----------------------------------------------------------------------------------------

test('#27 a task turn that needs a due answer asks on the glasses, and one click sends "no due date" and opens a draft to confirm', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  r.server.dueQuestion = true;
  await toReplyList(r);
  await send(r, r.bridge.listClick(0));
  assert.match(r.bridge.body(), /Due: needs clarification/);
  assert.match(r.bridge.footer(), /Click: no due date/);
  assert.deepEqual(r.server.turns, [{ kind: 'TEMPLATE', itemId: 'item_1', templateId: 'ack_and_task', targetRef: 'tgt_1' }]);
  assert.equal(r.server.confirmed.length, 0);

  await send(r, r.bridge.click());
  assert.deepEqual(r.server.turns.at(-1), { kind: 'TEMPLATE', itemId: 'item_1', templateId: 'ack_and_task', targetRef: 'tgt_1', noDueDate: true });
  assert.equal(r.server.turns.length, 2);
  assert.match(r.bridge.header(), /Review/);
  assert.equal(r.server.confirmed.length, 0, 'the choice is not a confirmation');
});

test('#27 backing out of the due question sends nothing more', async () => {
  const r = rig({ token: 'dev_token_for_tests_only' });
  r.server.dueQuestion = true;
  await toReplyList(r);
  await send(r, r.bridge.listClick(0));
  await send(r, r.bridge.sys(OsEventTypeList.DOUBLE_CLICK_EVENT));
  assert.equal(r.server.turns.length, 1);
  assert.equal(r.server.confirmed.length, 0);
});
