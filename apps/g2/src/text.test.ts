import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BODY_BUDGET,
  MAX_LIST_ITEM_BYTES,
  MAX_TEXT_BYTES,
  clipBytes,
  charWidthPx,
  clipToLines,
  countLines,
  displayPage,
  fitLine,
  listItem,
  paginateText,
  utf8Length,
} from './text.ts';

const encoder = new TextEncoder();

/** True when the string has no lone surrogate, which would mean a code point was cut in half. */
function wellFormed(text: string): boolean {
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u.test(text);
}

test('utf8Length matches the real encoding for ASCII, Latin-1, Cyrillic, symbols and astral characters', () => {
  for (const sample of ['', 'abc', 'café', 'Привет', '● ○ ■ □ ▶ ◀ ━', 'a\u{1F600}b']) {
    assert.equal(utf8Length(sample), encoder.encode(sample).length, sample);
  }
});

test('clipBytes never cuts a code point and respects the limit', () => {
  const text = 'aé━\u{1F600}b';
  for (let max = 0; max <= 12; max += 1) {
    const clipped = clipBytes(text, max);
    assert.ok(utf8Length(clipped) <= max);
    assert.ok(text.startsWith(clipped));
    assert.ok(wellFormed(clipped), 'no lone surrogate');
  }
  assert.equal(clipBytes(text, 1), 'a');
  assert.equal(clipBytes(text, 2), 'a');
});

test('paginateText returns one page for a short text', () => {
  assert.deepEqual(paginateText('Got it. I will take care of this.'), ['Got it. I will take care of this.']);
  assert.deepEqual(paginateText(''), ['']);
});

test('paginateText splits a long text into pages that rebuild the exact text', () => {
  const text = Array.from({ length: 40 }, (_, i) => `Sentence ${i + 1} is here to fill the page.`).join(' ');
  const pages = paginateText(text);
  assert.ok(pages.length > 1);
  assert.equal(pages.join(''), text);
  for (const page of pages) {
    assert.ok(utf8Length(page) <= MAX_TEXT_BYTES);
    assert.ok(countLines(displayPage(page)) <= BODY_BUDGET.maxLines, `page too tall: ${JSON.stringify(page)}`);
  }
});

test('paginateText keeps every page within 999 UTF-8 bytes for multi-byte text', () => {
  const cyrillic = 'Привет '.repeat(300);
  const symbols = '●'.repeat(900);
  const astral = '\u{1F600}'.repeat(600);
  for (const text of [cyrillic, symbols, astral]) {
    const pages = paginateText(text);
    assert.equal(pages.join(''), text);
    for (const page of pages) {
      assert.ok(utf8Length(page) <= MAX_TEXT_BYTES, `page of ${utf8Length(page)} bytes`);
      assert.ok(wellFormed(page), 'split on code points, never inside a surrogate pair');
    }
  }
});

test('paginateText honours a tight byte budget exactly', () => {
  const text = '\u{1F600}'.repeat(10);
  const pages = paginateText(text, { maxBytes: 8, maxLines: 6, widthPx: 540 });
  assert.deepEqual(pages.map((p) => Array.from(p).length), [2, 2, 2, 2, 2]);
});

test('paginateText prefers to break after a space and never drops a word', () => {
  const words = Array.from({ length: 120 }, (_, i) => `word${i}`);
  const text = words.join(' ');
  const pages = paginateText(text);
  assert.equal(pages.join(''), text);
  for (const page of pages.slice(0, -1)) assert.ok(/\s$/.test(page), `page should end at a space: ${JSON.stringify(page.slice(-12))}`);
  assert.deepEqual(pages.join('').split(' '), words);
});

test('paginateText splits a word longer than a page on code points', () => {
  const text = 'x'.repeat(2500);
  const pages = paginateText(text);
  assert.equal(pages.join(''), text);
  assert.ok(pages.every((p) => utf8Length(p) <= MAX_TEXT_BYTES));
});

test('paginateText drops a trailing run of whitespace that would be a blank last page', () => {
  const text = `${'word '.repeat(150)}${'\n'.repeat(3)}`;
  const pages = paginateText(text);
  assert.notEqual(pages[pages.length - 1]!.trim(), '');
});

test('countLines wraps on explicit newlines and on width', () => {
  assert.equal(countLines('one'), 1);
  assert.equal(countLines('one\ntwo\n\nfour'), 4);
  assert.ok(countLines('word '.repeat(60)) > 3);
  assert.ok(countLines('0123456789'.repeat(12)) >= 3, 'digits are wide');
});

test('clipToLines keeps a short text and shortens a long one with three dots', () => {
  assert.deepEqual(clipToLines('Short request', 2), { text: 'Short request', clipped: false });
  const long = 'Please send the Orion demo by four and also double check every attachment before it goes out. '.repeat(4);
  const clipped = clipToLines(long, 2);
  assert.equal(clipped.clipped, true);
  assert.ok(clipped.text.endsWith('...'));
  assert.ok(countLines(clipped.text) <= 2);
});

test('fitLine and listItem produce single lines inside their limits', () => {
  assert.equal(fitLine('short'), 'short');
  const long = fitLine('x'.repeat(200));
  assert.ok(long.endsWith('...'));
  assert.equal(countLines(long), 1);
  const item = listItem(`● ${'Привет '.repeat(20)}`);
  assert.ok(utf8Length(item) <= MAX_LIST_ITEM_BYTES);
  assert.ok(!item.includes('\n'));
  assert.equal(listItem('Line one\nline two'), 'Line one line two');
});

test('a list item stays within 63 bytes for Cyrillic, CJK and astral text', () => {
  const samples = [
    'Пожалуйста, отправьте демонстрацию Orion клиенту до шестнадцати часов сегодня',
    'Д'.repeat(60),
    '请在今天下午四点之前把演示发给客户并确认所有附件都已经准备好',
    '😀'.repeat(30),
    `● ${'я'.repeat(80)}`,
  ];
  for (const sample of samples) {
    const item = listItem(sample);
    assert.ok(utf8Length(item) <= MAX_LIST_ITEM_BYTES, `${utf8Length(item)} bytes for ${sample.slice(0, 12)}`);
    assert.ok(!item.includes('�'));
    assert.ok(item.length > 0);
  }
  assert.equal(MAX_LIST_ITEM_BYTES, 63);
});

test('wide glyphs get a conservative width and paginate into pages that fit', () => {
  assert.ok(charWidthPx('漢') >= 26);
  assert.ok(charWidthPx('😀') >= 26);
  assert.ok(charWidthPx('я') <= 15);
  const cjk = '这是一个很长的请求，需要在今天之前完成。'.repeat(20);
  const pages = paginateText(cjk);
  assert.ok(pages.length > 1);
  assert.equal(pages.join(''), cjk);
  for (const page of pages) {
    assert.ok(countLines(page) <= BODY_BUDGET.maxLines);
    assert.ok(utf8Length(page) <= MAX_TEXT_BYTES);
  }
  // Twenty emoji need two display lines at the conservative width, not one.
  assert.ok(countLines('😀'.repeat(25)) >= 2);
});
