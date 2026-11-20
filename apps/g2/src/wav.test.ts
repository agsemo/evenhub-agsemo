import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectWav } from '../../../src/agsemo/packs/work/audio.ts';
import { BYTES_PER_SECOND, buildWav, toBase64 } from './wav.ts';

function pcmOf(seconds: number): Uint8Array {
  const out = new Uint8Array(Math.round(seconds * BYTES_PER_SECOND));
  for (let i = 0; i < out.length; i += 1) out[i] = (i * 31) & 0xff;
  return out;
}

test('the WAV header describes 16 kHz mono 16-bit PCM', () => {
  const pcm = pcmOf(1);
  const wav = buildWav(pcm);
  const view = new DataView(wav.buffer);
  const tag = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(tag(0), 'RIFF');
  assert.equal(view.getUint32(4, true), 36 + pcm.length);
  assert.equal(tag(8), 'WAVE');
  assert.equal(tag(12), 'fmt ');
  assert.equal(view.getUint32(16, true), 16);
  assert.equal(view.getUint16(20, true), 1, 'PCM');
  assert.equal(view.getUint16(22, true), 1, 'mono');
  assert.equal(view.getUint32(24, true), 16_000);
  assert.equal(view.getUint32(28, true), 32_000);
  assert.equal(view.getUint16(32, true), 2);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(tag(36), 'data');
  assert.equal(view.getUint32(40, true), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});

test('a trailing odd byte is dropped so that only whole samples remain', () => {
  const wav = buildWav(new Uint8Array([1, 2, 3, 4, 5]));
  assert.equal(wav.length, 44 + 4);
  assert.equal(new DataView(wav.buffer).getUint32(40, true), 4);
});

test('the server accepts the WAV the client builds, up to the 15 second limit', () => {
  assert.deepEqual(inspectWav(buildWav(pcmOf(2))), { ok: true, pcmBytes: 64_000 });
  assert.deepEqual(inspectWav(buildWav(new Uint8Array(480_000))), { ok: true, pcmBytes: 480_000 });
  const tooLong = inspectWav(buildWav(new Uint8Array(480_002)));
  assert.equal(tooLong.ok, false);
});

test('toBase64 matches the reference encoding for large input', () => {
  const bytes = pcmOf(5);
  assert.equal(toBase64(bytes), Buffer.from(bytes).toString('base64'));
  assert.equal(toBase64(new Uint8Array(0)), '');
});
