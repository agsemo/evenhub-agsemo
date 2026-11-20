import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateCandidatePlan } from '../../core/validate.ts';
import {
  describeDue,
  describeItemDue,
  getReplyTemplate,
  inspectWav,
  listReplyTemplates,
  MAX_PCM_BYTES,
  planFromTemplate,
  renderTemplate,
} from './index.ts';

function wav(pcmBytes: number, overrides: { rate?: number; channels?: number; bits?: number; declared?: number } = {}): Uint8Array {
  const out = new Uint8Array(44 + pcmBytes);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + pcmBytes, true);
  out.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, overrides.channels ?? 1, true);
  view.setUint32(24, overrides.rate ?? 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, overrides.bits ?? 16, true);
  out.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, overrides.declared ?? pcmBytes, true);
  return out;
}

test('every template yields a candidate plan the validator accepts', () => {
  for (const template of listReplyTemplates()) {
    const plan = planFromTemplate(renderTemplate(template, 'Send the Orion demo'), 'tgt_1', {
      due: null,
      evidenceRefs: ['ev_1'],
    });
    const result = validateCandidatePlan(plan);
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues));
    assert.equal(plan.steps.some((step) => step.type === 'notion.create_task'), template.taskTitle !== null);
  }
});

test('templates are fixed and a task title carries the item summary', () => {
  assert.ok(listReplyTemplates().length >= 3);
  assert.equal(getReplyTemplate('nope'), null);
  const rendered = renderTemplate(getReplyTemplate('ack_and_task')!, 'Send   the\nOrion demo');
  assert.equal(rendered.taskTitle, 'Follow up: Send the Orion demo');
  assert.equal(renderTemplate(getReplyTemplate('received')!, 'x').taskTitle, null);
  assert.ok(Array.from(renderTemplate(getReplyTemplate('ack_and_task')!, 'y'.repeat(900)).taskTitle!).length <= 200);
});

test('the due date of a plan is whatever the item carries and never invented', () => {
  const template = renderTemplate(getReplyTemplate('ack_and_task')!, 'x');
  const none = planFromTemplate(template, 'tgt_1');
  assert.equal(none.steps[0]!.type === 'notion.create_task' && none.steps[0]!.due, null);
  const dated = planFromTemplate(template, 'tgt_1', { due: '2026-11-27T16:00:00', evidenceRefs: [] });
  assert.equal(dated.steps[0]!.type === 'notion.create_task' && dated.steps[0]!.due, '2026-11-27T16:00:00');
});

test('the preview says plainly when there is no due date', () => {
  assert.equal(describeDue(null), 'No due date will be set');
  assert.equal(
    describeDue({ at: '2026-11-27T15:00:00.000Z', timezone: 'Europe/Berlin' }),
    'Due: Nov 27, 2026, 16:00 UTC+01:00 (Europe/Berlin)',
  );
});

test('inspectWav accepts 16 kHz mono 16-bit PCM up to 15 seconds', () => {
  assert.deepEqual(inspectWav(wav(32_000)), { ok: true, pcmBytes: 32_000 });
  assert.deepEqual(inspectWav(wav(MAX_PCM_BYTES)), { ok: true, pcmBytes: MAX_PCM_BYTES });
});

test('inspectWav refuses long, empty, foreign-format and non-WAV input', () => {
  assert.deepEqual(inspectWav(wav(MAX_PCM_BYTES + 2)), { ok: false, reason: 'TOO_LONG' });
  assert.deepEqual(inspectWav(wav(0)), { ok: false, reason: 'EMPTY' });
  assert.deepEqual(inspectWav(wav(100, { rate: 44_100 })), { ok: false, reason: 'UNSUPPORTED_FORMAT' });
  assert.deepEqual(inspectWav(wav(100, { channels: 2 })), { ok: false, reason: 'UNSUPPORTED_FORMAT' });
  assert.deepEqual(inspectWav(wav(100, { bits: 8 })), { ok: false, reason: 'UNSUPPORTED_FORMAT' });
  assert.deepEqual(inspectWav(new Uint8Array([1, 2, 3])), { ok: false, reason: 'NOT_WAV' });
});

test('a data size that lies about the length does not hide a long recording', () => {
  assert.deepEqual(inspectWav(wav(MAX_PCM_BYTES + 100, { declared: 100 })), { ok: true, pcmBytes: 100 });
  assert.deepEqual(inspectWav(wav(MAX_PCM_BYTES + 100, { declared: 0xffffffff })), { ok: false, reason: 'TOO_LONG' });
});

test('a rendered task title fits the outbox limit in UTF-16 units even for astral text', () => {
  const rendered = renderTemplate(getReplyTemplate('ack_and_task')!, '\u{1F600}'.repeat(300));
  assert.ok(rendered.taskTitle!.length <= 200);
  assert.ok(!/[\ud800-\udbff]$/.test(rendered.taskTitle!), 'no lone surrogate at the cut');
  assert.equal(rendered.taskTitle, renderTemplate(getReplyTemplate('ack_and_task')!, '\u{1F600}'.repeat(300)).taskTitle);
  assert.equal(renderTemplate(getReplyTemplate('ack_and_task')!, `${'a'.repeat(188)} ${'b'.repeat(50)}`).taskTitle!.endsWith(' '), false);
});

test('#27 AC3 the card line of an item is an absolute date with a zone, or says what is missing', () => {
  assert.equal(describeItemDue({ status: 'NONE' }, 'Europe/Berlin'), 'No due date');
  assert.equal(
    describeItemDue({ status: 'NEEDS_CLARIFICATION', reason: 'TIME_PASSED', timezone: 'Europe/Berlin' }, 'Europe/Berlin'),
    'Due: needs clarification',
  );
  assert.equal(
    describeItemDue({ status: 'SET', at: '2026-11-23T15:00:00.000Z', timezone: 'Europe/Berlin' }, 'Europe/Berlin'),
    'Due: Nov 23, 2026, 16:00 UTC+01:00 (Europe/Berlin)',
  );
  assert.equal(
    describeItemDue({ status: 'SET', at: '2026-07-23T14:00:00.000Z', timezone: 'Europe/Berlin' }, 'America/New_York'),
    'Due: Jul 23, 2026, 10:00 UTC-04:00 (America/New_York)',
    'the card shows the zone it is asked to show',
  );
});
