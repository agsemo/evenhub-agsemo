// Fixtures and test data hold only made-up people and messages: Telegram identifiers inside the synthetic
// ranges the tests use, no email address outside reserved example domains, and no phone number.
// A new identifier outside these ranges fails here on purpose: add it only when it is made up.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Synthetic Telegram identifiers. Anything with an absolute value under 100000 is a message or topic number. */
const SYNTHETIC_ID_RANGES: [number, number][] = [
  [4_000_000_000, 4_000_000_999], // users
  [5_000_000_000, 5_000_000_999], // users
  [7_000_000_000, 7_000_000_009], // bots
  [-1_001_999_999_999, -1_001_000_000_000], // supergroups: the -1001000000001 rig group and the -1001234567890 fixtures
  [-1_009_999_999_999, -1_009_000_000_000], // supergroups
  [-100_999, -100_999], // the short raw chat id the invalid-plan fixtures use to prove a raw id is refused
  [4_503_599_627_370_495, 4_503_599_627_370_495], // 2^52 - 1, a boundary check, never an account
  [-4_503_599_627_370_495, -4_503_599_627_370_495],
];

const ID_FIELD = /^(?:id|user_id|chat_id|from_id|sender_chat_id|owner_user_id|message_thread_id|telegram_user_id|telegramUserId|chatId|userId)$/;

/** Telegram identifiers travel as decimal strings in the agsemo contracts: check those as well as bare numbers. */
const DECIMAL_ID = /^-?\d+$/;

function jsonFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...jsonFiles(full));
    else if (extname(entry.name) === '.json') out.push(full);
  }
  return out;
}

function numericIds(value: unknown, path: string, out: { path: string; id: number }[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => numericIds(item, `${path}[${index}]`, out));
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (ID_FIELD.test(key) && typeof child === 'number') out.push({ path: `${path}.${key}`, id: child });
      else if (ID_FIELD.test(key) && typeof child === 'string' && DECIMAL_ID.test(child)) out.push({ path: `${path}.${key}`, id: Number(child) });
      else numericIds(child, `${path}.${key}`, out);
    }
  }
}

const inSyntheticRange = (id: number): boolean =>
  Math.abs(id) < 100_000 || SYNTHETIC_ID_RANGES.some(([low, high]) => id >= low && id <= high);

test('#30 AC3 every Telegram identifier in the fixtures is in a synthetic range', () => {
  const files = jsonFiles(join(ROOT, 'fixtures'));
  assert.ok(files.length > 20, 'the fixture list looks incomplete');
  const outside: string[] = [];
  let checked = 0;
  for (const file of files) {
    const ids: { path: string; id: number }[] = [];
    numericIds(JSON.parse(readFileSync(file, 'utf8')) as unknown, '', ids);
    for (const { path, id } of ids) {
      checked += 1;
      if (!inSyntheticRange(id)) outside.push(`${file.slice(ROOT.length)}${path}`);
    }
  }
  assert.ok(checked > 20, 'the fixtures should carry identifiers to check');
  assert.deepEqual(outside, []);
});

function trackedTextFiles(): string[] | null {
  if (!existsSync(join(ROOT, '.git'))) return null;
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
    return out
      .toString('utf8')
      .split('\0')
      .filter((name) => /\.(?:ts|js|json|md|html|sql|yml|yaml|txt|example)$/.test(name) || name === '.env.example')
      .filter((name) => !name.endsWith('package-lock.json') && existsSync(join(ROOT, name)));
  } catch {
    return null;
  }
}

const EMAIL = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
const RESERVED_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|example|invalid|test|localhost)$/i;
const PHONE = /(?:\+\d{1,3}[ -]?)?\(?\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b|(?<![\d.])\+\d{10,14}\b/;

test('#30 AC3 fixtures, tests and docs carry no email address outside reserved example domains and no phone number', (t) => {
  const files = trackedTextFiles();
  if (files === null) {
    t.skip('not a git checkout');
    return;
  }
  assert.ok(files.length > 50, 'the file list looks incomplete');
  const problems: string[] = [];
  for (const file of files) {
    if (file === 'tests/fixtures-synthetic.test.ts') continue;
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const match of text.matchAll(EMAIL)) {
      if (!RESERVED_DOMAIN.test(match[1]!)) problems.push(`${file}: email address on a real-looking domain`);
    }
    if (PHONE.test(text)) problems.push(`${file}: phone number shape`);
  }
  assert.deepEqual(problems, []);
});

test('#30 AC3 the identifier check recognizes a real-looking account and accepts the synthetic ones', () => {
  assert.equal(inSyntheticRange(5_000_000_001), true);
  assert.equal(inSyntheticRange(-1_001_234_567_890), true);
  assert.equal(inSyntheticRange(7_000_000_002), true);
  assert.equal(inSyntheticRange(42), true);
  assert.equal(inSyntheticRange(1_234_567_890), false, 'a ten-digit user id outside the ranges');
  assert.equal(inSyntheticRange(6_123_456_789), false);
  assert.equal(inSyntheticRange(-1_002_345_678_901), false);
  assert.ok(!RESERVED_DOMAIN.test('gmail.com'));
  assert.ok(RESERVED_DOMAIN.test('api.example.org'));
  assert.ok(PHONE.test('call +14155550123 now'));
  assert.ok(PHONE.test('(415) 555-0123'));
  assert.ok(!PHONE.test('version 1.2.3 and id 1234567890'));
});

test('#30 AC3 identifiers written as decimal strings are range-checked too', () => {
  const found: { path: string; id: number }[] = [];
  numericIds({ a: { chatId: '-1001234567890', userId: '5000000001', note: 'text' }, b: [{ chat_id: '6123456789' }] }, '', found);
  assert.deepEqual(
    found.map(({ id }) => inSyntheticRange(id)),
    [true, true, false],
  );
});
