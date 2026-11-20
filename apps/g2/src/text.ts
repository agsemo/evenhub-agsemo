// Text helpers for the glasses display. Pure, no DOM and no bridge access.
//
// The simulator limits every text container to 999 UTF-8 bytes. A capturing text container must also
// not overflow its box, because the firmware then scrolls it and swallows the swipe gestures. Pages are
// therefore cut by bytes and by an estimated line count, always on code point boundaries.

/** Largest content of one text container, counted in UTF-8 bytes. */
export const MAX_TEXT_BYTES = 999;
/** Largest item of an SDK list, counted in UTF-8 bytes (the simulator enforces 63). */
export const MAX_LIST_ITEM_BYTES = 63;

/** UTF-8 length without allocating. Lone surrogates count as the three bytes of U+FFFD. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Longest prefix of at most `maxBytes` bytes that does not cut a code point. */
export function clipBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += ch;
  }
  return out;
}

/** Collapses every run of whitespace, including newlines, into one space. */
export function toLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

// ---------------------------------------------------------------------------
// Width model. The display font is proportional and the real metrics are not exposed, so these widths
// are measured against simulator screenshots (Latin and Cyrillic only) and rounded up. Wide scripts and
// emoji were not measured and get a conservative double width. Overestimating wastes a little room,
// underestimating would overflow a container.
// ---------------------------------------------------------------------------

const NARROW = new Set(['i', 'l', 'j', 'I', '.', ',', ':', ';', "'", '!', '|', '`', '(', ')', '[', ']', '-']);
const WIDE = new Set(['m', 'w', 'M', 'W', '@', '%']);

export function charWidthPx(ch: string): number {
  if (ch === ' ' || ch === '\t') return 6;
  if (NARROW.has(ch)) return 5.5;
  if (WIDE.has(ch)) return 15;
  const cp = ch.codePointAt(0) ?? 0;
  if (cp >= 0x30 && cp <= 0x39) return 11.8;
  if (cp >= 0x41 && cp <= 0x5a) return 12.5;
  if (cp >= 0x61 && cp <= 0x7a) return 9.8;
  if (isWideGlyph(cp)) return WIDE_GLYPH_PX;
  return 13;
}

/** Width given to scripts and symbols that were not measured: full-width forms, CJK and emoji. */
const WIDE_GLYPH_PX = 26;

function isWideGlyph(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f000 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3ffff)
  );
}

/** Usable text width of a full-width container, with a safety margin against the 568 px of room. */
export const LINE_WIDTH_PX = 540;

/**
 * Estimated number of display lines. Explicit newlines break, long runs wrap at the last space, and a
 * word wider than a line is cut where it overflows. An empty text is one line.
 */
export function countLines(text: string, widthPx: number = LINE_WIDTH_PX): number {
  let lines = 1;
  let x = 0;
  let wordWidth = 0;
  let lineHasSpace = false;
  for (const ch of text) {
    if (ch === '\n') {
      lines += 1;
      x = 0;
      wordWidth = 0;
      lineHasSpace = false;
      continue;
    }
    const w = charWidthPx(ch);
    if (ch === ' ' || ch === '\t') {
      x += w;
      wordWidth = 0;
      lineHasSpace = true;
      continue;
    }
    if (x + w > widthPx) {
      lines += 1;
      x = lineHasSpace ? wordWidth + w : w;
      wordWidth = x;
      lineHasSpace = false;
      continue;
    }
    x += w;
    wordWidth += w;
  }
  return lines;
}

/** One line that fits the width, shortened with three dots when it does not. */
export function fitLine(text: string, widthPx: number = LINE_WIDTH_PX): string {
  const line = toLine(text);
  const dots = '...';
  const dotsWidth = 3 * charWidthPx('.');
  let total = 0;
  for (const ch of line) total += charWidthPx(ch);
  if (total <= widthPx) return line;
  let x = 0;
  let out = '';
  for (const ch of line) {
    const w = charWidthPx(ch);
    if (x + w + dotsWidth > widthPx) break;
    x += w;
    out += ch;
  }
  return `${out.trimEnd()}${dots}`;
}

/** A list item: one line, at most `maxChars` wide and at most 63 bytes. */
export function listItem(text: string, maxChars = 44): string {
  const chars = Array.from(toLine(text));
  let line = chars.length > maxChars ? `${chars.slice(0, maxChars - 3).join('').trimEnd()}...` : chars.join('');
  if (utf8Length(line) > MAX_LIST_ITEM_BYTES) {
    line = `${clipBytes(line, MAX_LIST_ITEM_BYTES - 3).trimEnd()}...`;
  }
  return line;
}

/** Shortens a text to at most `maxLines` display lines. The result is one paragraph. */
export function clipToLines(
  text: string,
  maxLines: number,
  widthPx: number = LINE_WIDTH_PX,
): { text: string; clipped: boolean } {
  const line = toLine(text);
  if (countLines(line, widthPx) <= maxLines) return { text: line, clipped: false };
  const chars = Array.from(line);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${chars.slice(0, mid).join('').trimEnd()}...`;
    if (countLines(candidate, widthPx) <= maxLines) lo = mid;
    else hi = mid - 1;
  }
  return { text: `${chars.slice(0, lo).join('').trimEnd()}...`, clipped: true };
}

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

export interface PageBudget {
  maxBytes: number;
  maxLines: number;
  widthPx: number;
}

/** Budget of the body container of a text screen. */
export const BODY_BUDGET: PageBudget = { maxBytes: MAX_TEXT_BYTES, maxLines: 6, widthPx: LINE_WIDTH_PX };

function isBlank(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\n' || ch === '\t';
}

/**
 * Splits a text into pages that each fit the budget. Pages are cut on code points, never inside a
 * character, and joining them restores the text exactly. The one exception is a trailing run of
 * whitespace that would only make a blank last page. Text is never dropped, shortened or replaced.
 */
export function paginateText(text: string, budget: PageBudget = BODY_BUDGET): string[] {
  const cps = Array.from(text);
  if (cps.length === 0) return [''];

  const pages: string[] = [];
  let start = 0;
  while (start < cps.length) {
    const fits = (end: number): boolean => {
      const candidate = cps.slice(start, end).join('');
      return utf8Length(candidate) <= budget.maxBytes && countLines(candidate, budget.widthPx) <= budget.maxLines;
    };
    // A page holds at least one code point so that the loop always advances.
    let lo = start + 1;
    let hi = cps.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid - 1;
    }
    let end = lo;
    if (end < cps.length && !isBlank(cps[end])) {
      // Prefer ending after a space or newline when that keeps at least half of the page.
      for (let i = end - 1; i >= start + Math.floor((end - start) / 2); i -= 1) {
        if (isBlank(cps[i])) {
          end = i + 1;
          break;
        }
      }
    }
    pages.push(cps.slice(start, end).join(''));
    start = end;
  }

  if (pages.length > 1 && pages[pages.length - 1]!.trim() === '') pages.pop();
  return pages;
}

/** What a page looks like on the glasses: leading blank space is not drawn. */
export function displayPage(page: string): string {
  return page.replace(/^[ \t\n]+/u, '');
}
