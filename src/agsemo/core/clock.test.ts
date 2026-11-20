import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestClock, systemClock } from './clock.ts';
import { hashSecret, newId, newNonce, randomToken, safeEqual } from './ids.ts';

test('test clock only moves when told to', () => {
  const clock = createTestClock('2026-11-25T10:00:00.000Z');
  assert.equal(clock.now().toISOString(), '2026-11-25T10:00:00.000Z');
  clock.advance(120_000);
  assert.equal(clock.now().toISOString(), '2026-11-25T10:02:00.000Z');
  assert.equal(clock.nowMs(), Date.parse('2026-11-25T10:02:00.000Z'));
  clock.set('2026-12-01T00:00:00.000Z');
  assert.equal(clock.now().toISOString(), '2026-12-01T00:00:00.000Z');
  assert.ok(Math.abs(systemClock.nowMs() - Date.now()) < 1000);
  assert.throws(() => createTestClock('nope'), TypeError);
});

test('ids, tokens and hashes', () => {
  assert.match(newId('prop'), /^prop_[A-Za-z0-9_-]{22}$/);
  assert.notEqual(newId('prop'), newId('prop'));
  assert.ok(randomToken().length >= 43, 'default token has 256 bits');
  assert.ok(newNonce().length >= 22);
  assert.equal(hashSecret('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.ok(safeEqual('same', 'same'));
  assert.ok(!safeEqual('same', 'other'));
});
