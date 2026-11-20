import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SERVER_ENV_NAMES, scanManifest, scanPaths, scanText } from './scan-bundle.ts';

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
  const packagePath = join(ROOT, 'agsemo.ehpk');
  const targets = [dist, ...(existsSync(manifest) ? [manifest] : []), ...(existsSync(packagePath) ? [packagePath] : [])];
  const result = scanPaths(targets, ROOT);
  assert.ok(result.scanned >= 2, 'the build output has at least the page and one script');
  assert.deepEqual(result.findings, []);
  if (!existsSync(manifest)) t.diagnostic('apps/g2/.build/app.json is missing: run "node scripts/stamp-manifest.ts" to include it');
});

const goodManifest = (): Record<string, unknown> => ({
  package_id: 'com.agsemo.assistant',
  name: 'agsemo',
  version: '0.1.0',
  permissions: [
    { name: 'network', desc: 'Talks to the agsemo server.', whitelist: ['https://api.example.org'] },
    { name: 'g2-microphone', desc: 'Captures a short voice instruction.' },
  ],
});

test('#23 AC3 the stamped manifest passes: no secret-named value, whitelist entries are bare origins', () => {
  assert.deepEqual(scanManifest(JSON.stringify(goodManifest())), []);
  assert.deepEqual(scanManifest(readFileSync(join(ROOT, 'app.json'), 'utf8')), []);
  const stamped = join(ROOT, '.build/app.json');
  if (existsSync(stamped)) assert.deepEqual(scanManifest(readFileSync(stamped, 'utf8')), []);
});

test('#23 AC3 a secret-named manifest field with a value, a credential or path in a whitelist entry, or broken JSON is a finding', () => {
  const withField = { ...goodManifest(), apiKey: 'anything' };
  assert.deepEqual(scanManifest(JSON.stringify(withField)), ['manifest field named like a secret holds a value']);
  assert.deepEqual(scanManifest(JSON.stringify({ ...goodManifest(), api_token: '' })), [], 'an empty value is not a finding');

  const withWhitelist = (entry: string): string =>
    JSON.stringify({ ...goodManifest(), permissions: [{ name: 'network', desc: 'x', whitelist: [entry] }] });
  assert.deepEqual(scanManifest(withWhitelist('https://user:pass@api.example.org')), ['manifest whitelist entry with credentials']);
  assert.deepEqual(scanManifest(withWhitelist('https://api.example.org/v1?x=1')), ['manifest whitelist entry with a path, query or fragment']);
  assert.deepEqual(scanManifest(withWhitelist('https://api.example.org/')), []);
  assert.deepEqual(scanManifest(withWhitelist('not a url')), ['manifest whitelist entry is not a URL']);
  assert.deepEqual(scanManifest('{"package_id":'), ['manifest is not valid JSON']);
});

test('#23 AC3 scanPaths applies the manifest checks to an app.json and reports it by file and pattern', () => {
  withDir((dir) => {
    writeFileSync(join(dir, 'app.json'), JSON.stringify({ ...goodManifest(), clientSecret: 'x' }));
    const result = scanPaths([join(dir, 'app.json')], dir);
    assert.deepEqual(result.findings, [{ file: 'app.json', pattern: 'manifest field named like a secret holds a value' }]);
  });
});

test('#23 AC3 a package must start with the EHPK header, and its raw bytes are scanned', () => {
  withDir((dir) => {
    const header = Buffer.from('EHPK\x01\x00\x01\x00\x14\x00\x00\x00\x03\x00\x00\x00', 'latin1');
    writeFileSync(join(dir, 'ok.ehpk'), Buffer.concat([header, Buffer.alloc(64, 7)]));
    assert.deepEqual(scanPaths([join(dir, 'ok.ehpk')], dir).findings, []);

    writeFileSync(join(dir, 'bad.ehpk'), Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(64, 7)]));
    assert.deepEqual(scanPaths([join(dir, 'bad.ehpk')], dir).findings, [{ file: 'bad.ehpk', pattern: 'package without the EHPK header' }]);

    writeFileSync(join(dir, 'leak.ehpk'), Buffer.concat([header, Buffer.from(`;${fakeNotion()};`)]));
    assert.deepEqual(scanPaths([join(dir, 'leak.ehpk')], dir).findings, [{ file: 'leak.ehpk', pattern: 'Notion token' }]);
  });
});

test('#23 AC3 the command line scans an explicit package path and fails on a missing one', () => {
  withDir((dir) => {
    const header = Buffer.from('EHPK\x01\x00\x01\x00\x14\x00\x00\x00\x03\x00\x00\x00', 'latin1');
    writeFileSync(join(dir, 'agsemo.ehpk'), Buffer.concat([header, Buffer.alloc(32, 1)]));
    const passed = spawnSync(process.execPath, [SCRIPT, join(dir, 'agsemo.ehpk')], { encoding: 'utf8' });
    assert.equal(passed.status, 0, passed.stderr);
    assert.equal(spawnSync(process.execPath, [SCRIPT, join(dir, 'gone.ehpk')], { encoding: 'utf8' }).status, 1);
  });
});

test('#30 AC2 a Telegram bot token inside a Bot API URL and the newer provider key shapes are found', () => {
  assert.deepEqual(scanText(`https://api.telegram.org/bot${fakeTelegram()}/getMe`), ['Telegram bot token']);
  assert.deepEqual(scanText(`x="xai-${'a1'.repeat(25)}"`), ['xAI key']);
  assert.deepEqual(scanText(`x="gsk_${'a1'.repeat(25)}"`), ['Groq key']);
  assert.deepEqual(scanText(`x="sk-svcacct-${'a_'.repeat(25)}"`), ['OpenAI key (project or service account)']);
});

test('#23 AC3 the default scan reads dist and the manifest only, a stale package cannot block the next pack', () => {
  withDir((tmp) => {
    const dir = realpathSync(tmp);
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    mkdirSync(join(dir, 'dist'), { recursive: true });
    mkdirSync(join(dir, '.build'), { recursive: true });
    writeFileSync(join(dir, 'scripts/scan-bundle.ts'), readFileSync(SCRIPT));
    writeFileSync(join(dir, 'scripts/verify-ehpk.ts'), readFileSync(join(ROOT, 'scripts/verify-ehpk.ts')));
    writeFileSync(join(dir, 'dist/index.html'), '<title>agsemo</title>');
    writeFileSync(join(dir, '.build/app.json'), JSON.stringify(goodManifest()));
    writeFileSync(join(dir, 'agsemo.ehpk'), 'not a package');
    const run = spawnSync(process.execPath, [join(dir, 'scripts/scan-bundle.ts')], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /2 file\(s\) clean/);
    const explicit = spawnSync(process.execPath, [join(dir, 'scripts/scan-bundle.ts'), join(dir, 'agsemo.ehpk')], { encoding: 'utf8' });
    assert.equal(explicit.status, 1, 'an explicit package path is still checked');
  });
});
