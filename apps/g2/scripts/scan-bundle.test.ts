import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SERVER_ENV_NAMES, scanPaths, scanText } from './scan-bundle.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCRIPT = fileURLToPath(new URL('./scan-bundle.ts', import.meta.url));

// Fake credentials are assembled at run time so that no key-shaped string sits in this file.
const fakeTelegram = (): string => `${'6'.repeat(10)}:${'A'.repeat(35)}`;
const fakeAnthropic = (): string => `sk-ant-${'x'.repeat(40)}`;
const fakeOpenAi = (): string => `sk-${'k'.repeat(48)}`;
const fakeNotion = (): string => `ntn_${'Q'.repeat(40)}`;
const fakeOpenRouter = (): string => `sk-or-v1-${'z'.repeat(40)}`;
const fakePrivateKey = (): string => `-----BEGIN ${'RSA '}PRIVATE KEY-----`;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'agsemo-scan-'));
}

function withDir(run: (dir: string) => void): void {
  const dir = tempDir();
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('P0-12 a clean build directory and manifest pass', () => {
  withDir((dir) => {
    mkdirSync(join(dir, 'dist/assets'), { recursive: true });
    writeFileSync(join(dir, 'dist/index.html'), '<!doctype html><title>agsemo</title>');
    writeFileSync(join(dir, 'dist/assets/app.js'), 'const a="Bearer "+t;const b={token:t,apiKey:k};fetch(u,{headers:{Authorization:`Bearer ${t}`}})');
    writeFileSync(join(dir, 'app.json'), JSON.stringify({ package_id: 'com.agsemo.assistant', permissions: [] }));
    const result = scanPaths([join(dir, 'dist'), join(dir, 'app.json')], dir);
    assert.equal(result.scanned, 3);
    assert.deepEqual(result.findings, []);
  });
});

test('P0-12 every key shape is found in a nested file, by pattern name', () => {
  const cases: [string, string][] = [
    ['Telegram bot token', fakeTelegram()],
    ['Anthropic key', fakeAnthropic()],
    ['OpenAI key', fakeOpenAi()],
    ['Notion token', fakeNotion()],
    ['OpenRouter key', fakeOpenRouter()],
    ['private key block', fakePrivateKey()],
    ['bearer secret', `Bearer ${'b'.repeat(30)}`],
    ['secret assignment', `{"clientSecret":"${'s'.repeat(32)}"}`],
  ];
  for (const [name, value] of cases) {
    withDir((dir) => {
      mkdirSync(join(dir, 'dist/assets'), { recursive: true });
      writeFileSync(join(dir, 'dist/assets/app.js'), `var x="harmless";var y="${value}";`);
      const result = scanPaths([join(dir, 'dist')], dir);
      assert.deepEqual(
        result.findings.map((finding) => finding.pattern).includes(name),
        true,
        `${name} must be reported`,
      );
      assert.equal(result.findings[0]!.file, join('dist', 'assets', 'app.js'));
    });
  }
});

test('P0-12 a server variable assigned a value is a finding, a bare name or an empty value is not', () => {
  for (const name of SERVER_ENV_NAMES) {
    assert.deepEqual(scanText(`${name}=changeme-value`), [`server variable ${name} with a value`], name);
    assert.deepEqual(scanText(`{"${name}":"changeme-value"}`), [`server variable ${name} with a value`], name);
    assert.deepEqual(scanText(`${name}:"changeme-value"`), [`server variable ${name} with a value`], name);
    assert.deepEqual(scanText(`mentions ${name} only`), [], name);
    assert.deepEqual(scanText(`${name}=\nNEXT_LINE=value`), [], `${name} with an empty value`);
  }
});

test('P0-12 the variable list covers every credential-like name in the server example environment', (t) => {
  const example = join(ROOT, '../../.env.example');
  if (!existsSync(example)) {
    t.skip('.env.example not found');
    return;
  }
  const names = [...readFileSync(example, 'utf8').matchAll(/^#?\s*([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1]!);
  const credentialLike = names.filter((name) => /TOKEN|SECRET|API_KEY|PASSWORD/.test(name));
  assert.ok(credentialLike.length >= 4, 'the example environment should list the credentials');
  const missing = credentialLike.filter((name) => !(SERVER_ENV_NAMES as readonly string[]).includes(name));
  assert.deepEqual(missing, []);
});

test('P0-12 the command line exits 1, names the file and the pattern and never prints the value', () => {
  withDir((dir) => {
    mkdirSync(join(dir, 'dist'), { recursive: true });
    const secret = fakeAnthropic();
    writeFileSync(join(dir, 'dist/index.js'), `var k="${secret}";`);
    const failed = spawnSync(process.execPath, [SCRIPT, join(dir, 'dist')], { encoding: 'utf8', cwd: dir });
    assert.equal(failed.status, 1);
    const output = `${failed.stdout}${failed.stderr}`;
    assert.match(output, /index\.js: Anthropic key/);
    assert.ok(!output.includes(secret), 'the matched value is not printed');
    assert.ok(!output.includes(secret.slice(0, 16)), 'no part of the matched value is printed');

    const clean = tempDir();
    try {
      writeFileSync(join(clean, 'index.html'), '<title>agsemo</title>');
      const passed = spawnSync(process.execPath, [SCRIPT, clean], { encoding: 'utf8' });
      assert.equal(passed.status, 0);
      assert.match(passed.stdout, /1 file\(s\) clean/);
    } finally {
      rmSync(clean, { recursive: true, force: true });
    }

    const missing = spawnSync(process.execPath, [SCRIPT, join(dir, 'nowhere')], { encoding: 'utf8' });
    assert.equal(missing.status, 1, 'a missing build output is a failure, not an empty pass');
    const empty = join(dir, 'empty');
    mkdirSync(empty);
    assert.equal(spawnSync(process.execPath, [SCRIPT, empty], { encoding: 'utf8' }).status, 1, 'an empty directory is a failure');
  });
});

test('P0-12 the real build output and stamped manifest are clean', (t) => {
  const dist = join(ROOT, 'dist');
  const manifest = join(ROOT, '.build/app.json');
  if (!existsSync(dist)) {
    t.skip('apps/g2/dist is missing: run "npm run build" first');
    return;
  }
  const targets = existsSync(manifest) ? [dist, manifest] : [dist];
  const result = scanPaths(targets, ROOT);
  assert.ok(result.scanned >= 2, 'the build output has at least the page and one script');
  assert.deepEqual(result.findings, []);
  if (!existsSync(manifest)) t.diagnostic('apps/g2/.build/app.json is missing: run "node scripts/stamp-manifest.ts" to include it');
});
