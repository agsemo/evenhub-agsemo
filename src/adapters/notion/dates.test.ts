import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidTimeZone, notionStartToUtc, toLocalWallTime } from './dates.ts';

const NY = 'America/New_York';

test('#16 notionStartToUtc reads a summer wall time with the daylight offset', () => {
  assert.equal(notionStartToUtc('2026-07-01T09:30:00', NY), '2026-07-01T13:30:00.000Z');
  assert.equal(notionStartToUtc('2026-01-15T09:30:00', NY), '2026-01-15T14:30:00.000Z');
  assert.equal(notionStartToUtc('2026-11-26T15:00', 'Asia/Kolkata'), '2026-11-26T09:30:00.000Z');
});

test('#16 notionStartToUtc resolves the hour that does not exist on the spring-forward day', () => {
  assert.equal(notionStartToUtc('2026-03-08T01:59:00', NY), '2026-03-08T06:59:00.000Z');
  // 02:30 never happens on 2026-03-08 in New York; it lands on 03:30 EDT.
  assert.equal(notionStartToUtc('2026-03-08T02:30:00', NY), '2026-03-08T07:30:00.000Z');
  assert.equal(notionStartToUtc('2026-03-08T03:30:00', NY), '2026-03-08T07:30:00.000Z');
  // The same rule east of UTC: 02:30 does not exist in Berlin on 2026-03-29.
  assert.equal(notionStartToUtc('2026-03-29T02:30:00', 'Europe/Berlin'), '2026-03-29T01:30:00.000Z');
});

test('#16 notionStartToUtc picks the first occurrence of the repeated hour on the fall-back day', () => {
  assert.equal(notionStartToUtc('2026-11-01T00:30:00', NY), '2026-11-01T04:30:00.000Z');
  assert.equal(notionStartToUtc('2026-11-01T01:30:00', NY), '2026-11-01T05:30:00.000Z');
  assert.equal(notionStartToUtc('2026-11-01T02:30:00', NY), '2026-11-01T07:30:00.000Z');
  // East of UTC the repeated hour is 02:30 in Berlin on 2026-10-25: first occurrence is 00:30Z.
  assert.equal(notionStartToUtc('2026-10-25T02:30:00', 'Europe/Berlin'), '2026-10-25T00:30:00.000Z');
});

test('#16 notionStartToUtc treats a missing or unknown time_zone as UTC', () => {
  for (const zone of [undefined, null, 5, 'Mars/Olympus']) {
    assert.equal(notionStartToUtc('2026-11-26T15:00:00', zone), '2026-11-26T15:00:00.000Z');
  }
});

test('#16 notionStartToUtc keeps plain dates and offset instants', () => {
  assert.equal(notionStartToUtc('2026-11-26', NY), '2026-11-26T00:00:00.000Z');
  assert.equal(notionStartToUtc('2026-11-26T15:00:00+01:00', null), '2026-11-26T14:00:00.000Z');
  assert.equal(notionStartToUtc('2026-11-26T15:00:00.500Z', NY), '2026-11-26T15:00:00.500Z');
});

test('#16 notionStartToUtc reads a plain date as the start of that day in the given zone', () => {
  assert.equal(notionStartToUtc('2026-11-27', null, NY), '2026-11-27T05:00:00.000Z');
  assert.equal(notionStartToUtc('2026-07-01', null, NY), '2026-07-01T04:00:00.000Z');
  assert.equal(notionStartToUtc('2026-11-27', null, 'Asia/Tokyo'), '2026-11-26T15:00:00.000Z');
  assert.equal(notionStartToUtc('2026-11-27', 'Asia/Tokyo', 'Mars/Olympus'), '2026-11-27T00:00:00.000Z');
  assert.equal(notionStartToUtc('2026-02-30', null, NY), null);
  // a time of day still follows its own zone, not the date-only zone
  assert.equal(notionStartToUtc('2026-11-26T15:00:00', 'Europe/Berlin', NY), '2026-11-26T14:00:00.000Z');
});

test('#16 a plain date read in a zone shows as the same calendar day there', () => {
  for (const zone of [NY, 'Asia/Tokyo', 'Pacific/Auckland', 'UTC']) {
    const instant = notionStartToUtc('2026-11-27', null, zone)!;
    assert.equal(toLocalWallTime(instant, zone), '2026-11-27T00:00:00', zone);
  }
});

test('#16 notionStartToUtc returns null for a malformed or impossible start', () => {
  for (const start of ['nonsense', '', '2026-11-26T', '26-11-26', '2026-13-45T10:00:00', '2026-02-30', '2026-11-26T25:00:00', '2026-11-26T10:61:00', 5, null, undefined]) {
    assert.equal(notionStartToUtc(start, 'UTC'), null, String(start));
  }
});

test('#16 a wall time written for a zone reads back as the same instant, across DST edges', () => {
  const instants = [
    '2026-03-08T06:59:00.000Z',
    '2026-03-08T07:00:00.000Z',
    '2026-11-01T05:30:00.000Z',
    '2026-11-01T06:30:00.000Z',
    '2026-07-04T12:00:00.000Z',
    '2026-03-29T00:59:00.000Z',
    '2026-03-29T01:00:00.000Z',
    '2026-10-25T00:30:00.000Z',
    '2026-10-25T01:30:00.000Z',
  ];
  for (const zone of [NY, 'Europe/Berlin', 'Asia/Tokyo', 'Asia/Kolkata', 'Pacific/Auckland']) {
    for (const instant of instants) {
      const wall = toLocalWallTime(instant, zone);
      assert.match(wall, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
      const back = notionStartToUtc(wall, zone);
      // The second pass of a repeated hour reads back as its first occurrence, one hour earlier.
      const repeated = (zone === NY && instant === '2026-11-01T06:30:00.000Z') || (zone === 'Europe/Berlin' && instant === '2026-10-25T01:30:00.000Z');
      const expected = repeated ? new Date(Date.parse(instant) - 3_600_000).toISOString() : instant;
      assert.equal(back, expected, `${zone} ${instant} via ${wall}`);
    }
  }
});

test('#16 toLocalWallTime refuses an invalid instant and isValidTimeZone knows zones', () => {
  assert.throws(() => toLocalWallTime('tomorrow', 'UTC'), RangeError);
  assert.equal(isValidTimeZone('Europe/Berlin'), true);
  assert.equal(isValidTimeZone('Mars/Olympus'), false);
});
