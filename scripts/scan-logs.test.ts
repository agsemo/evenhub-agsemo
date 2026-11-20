import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, test } from 'node:test';
import { createTestClock } from '../src/agsemo/core/clock.ts';
import { createLogger } from '../apps/server/src/log.ts';
import { SECRET_SHAPES, buildRules, main, parseArgs, parseEnvFile, parsePhrases, scanLine, selectEnvValues } from './scan-logs.ts';
import type { ScanRules } from './scan-logs.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-scan-'));
  dirs.push(dir);
  return dir;
}

/** Key-shaped values are assembled at run time so this file itself holds no key-shaped string. */
const synthetic = {
  telegram: () => `${'6'.repeat(10)}:${'A'.repeat(8)}${'b'.repeat(30)}`,
  anthropic: () => `sk-ant-${'q'.repeat(32)}`,
  notion: () => `ntn_${'Z'.repeat(40)}`,
  bearer: () => `Bearer ${'t'.repeat(40)}`,
  github: () => `ghp_${'k'.repeat(36)}`,
  privateKey: () => `-----BEGIN ${'RSA '}PRIVATE KEY-----`,
};

const NO_RULES: ScanRules = { shapes: SECRET_SHAPES, envValues: [], phrases: [], base64Min: 256 };

async function run(argv: string[], stdin: string): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await main(argv, { stdin: Readable.from([stdin]), write: (line) => void lines.push(line) });
  return { code, out: lines.join('\n') };
}

test('#12 AC4 every secret shape is detected by name and a clean log passes', () => {
  for (const [label, make] of Object.entries(synthetic)) {
    const names = scanLine(`{"event":"x","note":"${make()}"}`, NO_RULES);
    assert.ok(names.length > 0, `${label} was not detected`);
  }
  assert.deepEqual(scanLine('{"time":"2026-11-25T10:00:00.000Z","level":"info","event":"http.request","status":200,"durationMs":3}', NO_RULES), []);
  // What the server log redaction produces must not count as a leak.
  assert.deepEqual(scanLine('{"event":"x","authorization":"[redacted]","note":"Bearer [redacted]","t":"[redacted]"}', NO_RULES), []);
});

test('#12 AC4 a finding names the line and the pattern and never prints the matched value', async () => {
  const token = synthetic.telegram();
  const key = synthetic.anthropic();
  const log = ['{"event":"server.listening"}', `{"event":"oops","detail":"${token}"}`, '{"event":"fine"}', `plain line with ${key}`].join('\n');
  const { code, out } = await run([], log);
  assert.equal(code, 1);
  assert.match(out, /line 2: Telegram bot token/);
  assert.match(out, /line 4: Anthropic key/);
  assert.match(out, /FAIL: 2 finding\(s\) in 4 line\(s\)/);
  assert.equal(out.includes(token), false);
  assert.equal(out.includes(key), false);
  assert.equal(out.includes(token.slice(0, 12)), false);
});

test('#12 AC4 a clean log exits 0 and states what was checked', async () => {
  const { code, out } = await run([], '{"event":"a"}\n{"event":"b"}\n');
  assert.equal(code, 0);
  assert.match(out, /PASS: 2 line\(s\) scanned, no findings/);
  assert.match(out, /checked: \d+ secret shapes, 0 phrase\(s\), base64 runs of 256\+ characters/);
});

test('#12 AC4 empty input is not a clean log', async () => {
  const { code, out } = await run([], '');
  assert.equal(code, 2);
  assert.match(out, /no input lines/);
});

test('#12 AC4 the values of the env file secrets are found, their names are reported and values are never printed', async () => {
  const dir = tempDir();
  const secretValue = `plainsecretvalue${'9'.repeat(10)}`;
  const envFile = join(dir, 'agsemo.env');
  writeFileSync(
    envFile,
    [
      '# comment',
      'HOST=127.0.0.1',
      'PORT=8787',
      `TELEGRAM_WEBHOOK_SECRET=${secretValue}`,
      `export NOTION_TOKEN="quoted token value ${'x'.repeat(8)}"`,
      'LOG_LEVEL=info',
      'PUBLIC_API_BASE=https://api.example.test',
      'SHORT_SECRET=abc',
      'EMPTY_TOKEN=',
    ].join('\n'),
  );
  const log = [
    '{"event":"ok","port":8787,"host":"127.0.0.1"}',
    `{"event":"leak","detail":"x ${secretValue} y"}`,
    `{"event":"leak2","detail":"quoted token value ${'x'.repeat(8)}"}`,
    '{"event":"url","detail":"https://api.example.test"}',
    '{"event":"short","detail":"abc"}',
  ].join('\n');
  const { code, out } = await run(['--env-file', envFile], log);
  assert.equal(code, 1);
  assert.match(out, /line 2: value of TELEGRAM_WEBHOOK_SECRET/);
  assert.match(out, /line 3: value of NOTION_TOKEN/);
  assert.equal(out.split('\n').filter((line) => line.startsWith('line ')).length, 2);
  assert.equal(out.includes(secretValue), false);
  assert.match(out, /2 of 7 env values \(TELEGRAM_WEBHOOK_SECRET, NOTION_TOKEN\)/);

  // --env-all adds long values of every variable, such as the public base URL.
  const all = await run(['--env-file', envFile, '--env-all'], log);
  assert.match(all.out, /line 4: value of PUBLIC_API_BASE/);
  assert.equal(all.out.includes('api.example.test'), false);
});

test('#12 AC4 the env file parser handles quotes, export, comments and empty values', () => {
  const values = parseEnvFile(['A=1', "B='two words'", 'export C="3"', '#D=4', '', 'E=', 'not a line'].join('\n'));
  assert.deepEqual(values, [
    { name: 'A', value: '1' },
    { name: 'B', value: 'two words' },
    { name: 'C', value: '3' },
  ]);
  assert.deepEqual(selectEnvValues([{ name: 'API_KEY', value: 'short' }, { name: 'API_KEY', value: 'long enough value' }, { name: 'HOST', value: 'long enough value' }], false), [
    { name: 'API_KEY', value: 'long enough value' },
  ]);
});

test('#12 AC4 literal demo phrases are found case-insensitively, inside JSON escapes, and reported by number', async () => {
  const phrase = 'Please send the vendor checklist to Bob';
  const dir = tempDir();
  const file = join(dir, 'phrases.txt');
  writeFileSync(file, `# demo texts\n${phrase}\n\nsecond   demo phrase here\n`);
  const log = [
    '{"event":"fine","count":3}',
    JSON.stringify({ event: 'leak', note: `prefix ${phrase.toUpperCase()} suffix` }),
    JSON.stringify({ event: 'leak', note: 'a "quoted" bit: second demo\nphrase here' }),
    '{"event":"fine"}',
  ].join('\n');
  const { code, out } = await run(['--phrases-file', file], log);
  assert.equal(code, 1);
  assert.match(out, /line 2: phrase #1/);
  assert.match(out, /line 3: phrase #2/);
  assert.equal(out.toLowerCase().includes('vendor'), false);
  assert.match(out, /2 phrase\(s\)/);

  const viaFlag = await run(['--phrase', phrase], log);
  assert.match(viaFlag.out, /line 2: phrase #1/);
});

test('#12 AC4 a phrase that is too short is refused, because it would match ordinary log text', async () => {
  const { code, out } = await run(['--phrase', 'ok'], 'x');
  assert.equal(code, 2);
  assert.match(out, /at least 4 characters/);
  assert.deepEqual(parsePhrases('# c\n a \n\n b'), ['a', 'b']);
});

test('#12 AC4 long base64 runs that could be audio are found, ordinary long values are not', async () => {
  const audio = Buffer.alloc(600, 7).toString('base64');
  const silence = Buffer.alloc(600, 0).toString('base64');
  const sha = 'a'.repeat(64);
  const rule = '-'.repeat(300);
  const log = [
    JSON.stringify({ event: 'turn', hash: sha }),
    JSON.stringify({ event: 'turn', data: audio }),
    `separator ${rule}`,
    JSON.stringify({ event: 'turn', data: silence }),
  ].join('\n');
  const { code, out } = await run([], log);
  assert.equal(code, 1);
  const hits = out.split('\n').filter((line) => line.startsWith('line '));
  assert.deepEqual(hits.map((line) => line.split(':')[0]), ['line 2', 'line 4']);
  assert.match(hits[0]!, /base64 run of 256\+ characters/);

  const off = await run(['--no-base64'], log);
  assert.equal(off.code, 0);
  const lower = await run(['--base64-min', '40'], JSON.stringify({ data: Buffer.alloc(40, 5).toString('base64') }));
  assert.equal(lower.code, 1);
});

test('#12 AC4 a base64 WAV header is found even when the run is short', () => {
  const header = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(40)]).toString('base64');
  assert.ok(header.startsWith('UklGR'));
  assert.ok(scanLine(`{"audio":"${header}"}`, NO_RULES).includes('base64 WAV header'));
});

test('#12 AC4 output of the real log redaction passes, and a leak through an unredacted key is caught', async () => {
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', clock: createTestClock(), write: (line) => void lines.push(line) });
  const phrase = 'Remind Dana about the launch checklist';
  const token = synthetic.telegram();
  logger.info('inbound', { text: phrase, replyText: phrase, authorization: synthetic.bearer(), botToken: token, payload: { text: phrase } });
  logger.info('http.request', { route: 'GET /healthz', status: 200 });
  const redacted = await run(['--phrase', phrase], lines.join('\n'));
  assert.equal(redacted.code, 0, redacted.out);

  // `note` is not a content key, so the redaction keeps the string: the scan must flag it.
  logger.info('oops', { note: `forwarded: ${phrase}` });
  const leaked = await run(['--phrase', phrase], lines.join('\n'));
  assert.equal(leaked.code, 1);
  assert.match(leaked.out, /line 3: phrase #1/);
});

test('#12 AC4 files are read by path, several files are labelled, and an unreadable file is an error and not a pass', async () => {
  const dir = tempDir();
  const first = join(dir, 'a.log');
  const second = join(dir, 'b.log');
  writeFileSync(first, '{"event":"fine"}\n');
  writeFileSync(second, `{"event":"leak","detail":"${synthetic.notion()}"}\n`);
  const ok = await run([first], '');
  assert.equal(ok.code, 0);
  const both = await run([first, second], '');
  assert.equal(both.code, 1);
  assert.match(both.out, new RegExp(`${second.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:line 1: Notion token`));
  const missing = await run([join(dir, 'missing.log')], '');
  assert.equal(missing.code, 2);
  assert.match(missing.out, /cannot read/);
  const dirArg = await run([dir], '');
  assert.equal(dirArg.code, 2);
});

test('#12 AC4 option errors are usage errors', async () => {
  assert.equal((await run(['--nope'], 'x')).code, 2);
  assert.equal((await run(['--env-file'], 'x')).code, 2);
  assert.equal((await run(['--env-file', '/nonexistent/agsemo.env'], 'x')).code, 2);
  assert.equal((await run(['--phrases-file', '/nonexistent/phrases.txt'], 'x')).code, 2);
  assert.equal((await run(['--base64-min', '3'], 'x')).code, 2);
  assert.deepEqual(parseArgs([]).files, ['-']);
  assert.equal(buildRules(parseArgs(['--no-base64'])).rules.base64Min, null);
});

test('#12 AC4 a token inside a Bot API URL path is found', () => {
  const token = synthetic.telegram();
  assert.ok(scanLine(`{"msg":"call https://api.telegram.org/bot${token}/getMe failed"}`, NO_RULES).includes('Telegram bot token'));
  assert.ok(scanLine(`token ${token}`, NO_RULES).includes('Telegram bot token'));
  // A longer digit run is not cut into a shorter id by the lookbehind, and a clock time is not a token.
  assert.deepEqual(scanLine('{"time":"2026-11-25T10:00:00.000Z","note":"12:34:56"}', NO_RULES), []);
});

test('#12 AC4 xAI, Groq and project or service-account keys are found by name', () => {
  const cases: [string, string, string][] = [
    ['xAI key', `xai-${'x'.repeat(44)}`, 'xAI'],
    ['Groq key', `gsk_${'g'.repeat(44)}`, 'Groq'],
    ['OpenAI key (project or service account)', `sk-proj-${'a'.repeat(20)}-${'b'.repeat(20)}`, 'project'],
    ['OpenAI key (project or service account)', `sk-svcacct-${'c'.repeat(40)}`, 'service account'],
  ];
  for (const [name, value, label] of cases) {
    assert.ok(scanLine(`{"note":"${value}"}`, NO_RULES).includes(name), `${label} key was not detected`);
  }
});

function shapeSources(path: string, from: string): Map<string, string> {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8');
  const start = text.indexOf(from);
  const end = text.indexOf('\n];', start);
  assert.ok(start >= 0 && end > start, `shape list not found in ${path}`);
  const found = new Map<string, string>();
  for (const match of text.slice(start, end).matchAll(/pattern:\s*\/(.+)\/[a-z]*\s*,?\s*\}?/g)) found.set(match[1]!, match[1]!);
  return found;
}

test('#12 AC4 the shape list covers every shape of the hygiene test and the bundle scan', () => {
  const mine = new Set(SECRET_SHAPES.map(({ pattern }) => pattern.source));
  const telegram = SECRET_SHAPES[0]!.pattern.source;
  for (const [path, marker] of [
    ['../apps/g2/scripts/scan-bundle.ts', 'const KEY_SHAPES'],
    ['../tests/hygiene.test.ts', 'const SECRET_SHAPES'],
  ] as const) {
    const theirs = shapeSources(path, marker);
    assert.ok(theirs.size >= 13, `${path}: expected the shape list, found ${theirs.size}`);
    for (const source of theirs.keys()) {
      if (source.includes('\\d{8,10}:')) continue; // the Telegram shape: scan-logs uses a superset, checked below
      assert.ok(mine.has(source), `${path} has a shape that scan-logs lacks: ${source}`);
    }
  }
  // The hygiene Telegram shape is covered by the looser one.
  assert.ok(new RegExp(telegram).test(synthetic.telegram()));
});
