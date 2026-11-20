import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  HARD_LIMIT_BYTES,
  HARD_LIMIT_MS,
  MIN_PCM_BYTES,
  PcmBuffer,
  SOFT_LIMIT_MS,
  limitReached,
  recIndicator,
} from './recording.ts';

test('limits are 12 s soft, 15 s or 480000 bytes hard', () => {
  assert.equal(SOFT_LIMIT_MS, 12_000);
  assert.equal(HARD_LIMIT_MS, 15_000);
  assert.equal(HARD_LIMIT_BYTES, 480_000);
  assert.equal(limitReached(0, 0), 'none');
  assert.equal(limitReached(11_999, 383_968), 'none');
  assert.equal(limitReached(12_000, 0), 'soft');
  assert.equal(limitReached(14_999, 100), 'soft');
  assert.equal(limitReached(15_000, 0), 'hard');
  assert.equal(limitReached(1_000, 480_000), 'hard', 'bytes alone reach the hard limit');
});

test('the indicator reads like REC 0:04', () => {
  assert.equal(recIndicator(0), '● REC 0:00');
  assert.equal(recIndicator(4_200), '● REC 0:04');
  assert.equal(recIndicator(12_000), '● REC 0:12');
  assert.equal(recIndicator(65_000), '● REC 1:05');
});

test('the buffer keeps frames in order and never holds more than the hard limit', () => {
  const buffer = new PcmBuffer();
  assert.equal(buffer.push(new Uint8Array(3200).fill(1)), 3200);
  assert.equal(buffer.push(new Uint8Array(3200).fill(2)), 3200);
  const pcm = buffer.take();
  assert.equal(pcm.length, 6400);
  assert.equal(pcm[0], 1);
  assert.equal(pcm[3200], 2);

  const big = new PcmBuffer();
  let kept = 0;
  while (!big.full) kept += big.push(new Uint8Array(3200));
  assert.equal(kept, HARD_LIMIT_BYTES);
  assert.equal(big.push(new Uint8Array(3200)), 0, 'nothing is kept past the limit');
  assert.equal(big.bytes, HARD_LIMIT_BYTES);

  const edge = new PcmBuffer();
  edge.push(new Uint8Array(HARD_LIMIT_BYTES - 100));
  assert.equal(edge.push(new Uint8Array(3200)), 100, 'the last frame is cut to the limit');
});

test('clear forgets the audio and make a fresh recording possible', () => {
  const buffer = new PcmBuffer();
  buffer.push(new Uint8Array(1000).fill(9));
  buffer.clear();
  assert.equal(buffer.bytes, 0);
  assert.equal(buffer.take().length, 0);
  assert.ok(MIN_PCM_BYTES > 0 && MIN_PCM_BYTES < 32_000);
});
