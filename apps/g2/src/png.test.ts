import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { decodeRgbaPng, litPixels } from './png.ts';

function crcTable(): number[] {
  return Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
}

function chunk(type: string, body: Uint8Array): Buffer {
  const table = crcTable();
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'latin1');
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([head.subarray(4), body])) crc = table[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([head, body, tail]);
}

function encode(width: number, height: number, lines: number[][]): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.concat(lines.map((line) => Buffer.from(line)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('decodes RGBA rows with sub and up filters and counts lit pixels', () => {
  // Row 0 uses filter 1 (sub): pixels (0,255,0,255) and (0,0,0,0), the second
  // stored as a delta of (0,1,0,1) that wraps the left pixel to zero.
  // Row 1 uses filter 2 (up) with zero deltas and repeats row 0.
  const row0 = [1, 0, 255, 0, 255, 0, 1, 0, 1];
  const row1 = [2, 0, 0, 0, 0, 0, 0, 0, 0];
  const png = decodeRgbaPng(encode(2, 2, [row0, row1]));
  assert.equal(png.width, 2);
  assert.equal(png.height, 2);
  assert.deepEqual(Array.from(png.data.subarray(0, 8)), [0, 255, 0, 255, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(png.data.subarray(8, 16)), [0, 255, 0, 255, 0, 0, 0, 0]);
  assert.equal(litPixels(png), 2);
});

test('rejects data that is not a PNG', () => {
  assert.throws(() => decodeRgbaPng(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])), /not a PNG/);
});
