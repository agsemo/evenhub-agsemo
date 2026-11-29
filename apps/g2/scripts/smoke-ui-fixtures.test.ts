import assert from 'node:assert/strict';
import { test } from 'node:test';
import { futureDueFixture } from './smoke-ui-fixtures.ts';

const { resolveDue } = await import(new URL('../../../src/agsemo/core/due.ts', import.meta.url).href);

test('the UI smoke handoff and explicit due date stay coherent across Friday and UTC midnight', () => {
  const cases = [
    ['2026-11-27T23:59:30.000Z', '2026-12-04'],
    ['2026-11-28T00:00:01.000Z', '2026-12-05'],
    ['2026-12-31T23:59:59.000Z', '2027-01-07'],
  ] as const;
  for (const [now, expectedDate] of cases) {
    const fixture = futureDueFixture(Date.parse(now));
    const eventAt = new Date(fixture.messageDate * 1000).toISOString();
    assert.equal(fixture.dueDate, expectedDate);
    const result = resolveDue({
      text: `on ${fixture.dueDate}`,
      eventAt,
      now: eventAt,
      timezone: 'Europe/Berlin',
    });
    assert.equal(result.kind, 'absolute', `${now} -> ${fixture.dueDate}`);
    if (result.kind === 'absolute') assert.ok(Date.parse(result.dueAt) > Date.parse(eventAt));
  }
});
