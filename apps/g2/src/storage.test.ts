import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSessionStore } from './storage.ts';
import type { StorageBridge } from './storage.ts';

function fakeBridge(initial: Record<string, string> = {}): StorageBridge & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    map,
    setLocalStorage: async (key, value) => {
      map.set(key, value);
      return true;
    },
    getLocalStorage: async (key) => map.get(key) ?? '',
  };
}

test('the token is saved with the bridge and comes back until it expires', async () => {
  const bridge = fakeBridge();
  let now = 1_000;
  const store = createSessionStore(bridge, () => now);
  assert.equal(await store.load(), null, 'a missing key is an empty string, not a session');

  await store.save('tok_1', new Date(1_000 + 86_400_000).toISOString());
  assert.deepEqual(await store.load(), { token: 'tok_1', expiresAtMs: 1_000 + 86_400_000 });

  now = 1_000 + 86_400_000;
  assert.equal(await store.load(), null, 'an expired token is dropped');
  assert.equal(bridge.map.get('agsemo.session'), '', 'and wiped from storage');
});

test('a token without an expiry from the server is kept and left to the server to refuse', async () => {
  const store = createSessionStore(fakeBridge(), () => 5);
  await store.save('tok_2', null);
  assert.deepEqual(await store.load(), { token: 'tok_2', expiresAtMs: null });
});

test('clear removes the token', async () => {
  const bridge = fakeBridge();
  const store = createSessionStore(bridge, () => 0);
  await store.save('tok_3', null);
  await store.clear();
  assert.equal(await store.load(), null);
});

test('damaged or foreign storage content is treated as no session', async () => {
  for (const raw of ['not json', '{}', '{"t":""}', '{"t":5}', '[]']) {
    assert.equal(await createSessionStore(fakeBridge({ 'agsemo.session': raw }), () => 0).load(), null, raw);
  }
});

test('a storage that throws never breaks the app', async () => {
  const broken: StorageBridge = {
    setLocalStorage: async () => {
      throw new Error('no storage');
    },
    getLocalStorage: async () => {
      throw new Error('no storage');
    },
  };
  const store = createSessionStore(broken, () => 0);
  assert.equal(await store.load(), null);
  await store.save('t', null);
  await store.clear();
  assert.equal(await store.loadResume(), null);
  await store.saveResume('x');
});

test('the item to reopen is remembered and forgotten', async () => {
  const store = createSessionStore(fakeBridge(), () => 0);
  assert.equal(await store.loadResume(), null);
  await store.saveResume('item_1');
  assert.equal(await store.loadResume(), 'item_1');
  await store.saveResume(null);
  assert.equal(await store.loadResume(), null);
});
