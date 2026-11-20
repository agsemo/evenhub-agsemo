import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { isSynthetic, scanHistory, scanPath, scanText } from './scan-history.ts';

const SCRIPT = fileURLToPath(new URL('./scan-history.ts', import.meta.url));

// Fake credentials are assembled at run time so that no key-shaped string sits in this file.
const fakeAnthropic = (): string => `sk-ant-${'x'.repeat(40)}`;
const fakeTelegram = (): string => `${'6'.repeat(10)}:${'A'.repeat(35)}`;
const fakeNotion = (): string => `ntn_${'Q'.repeat(40)}`;
const fakeOpenRouter = (): string => `sk-or-v1-${'z'.repeat(40)}`;
const fakeOpenAi = (): string => `sk-${'k'.repeat(48)}`;
const fakePrivateKey = (): string => `-----BEGIN ${'EC '}PRIVATE KEY-----`;
const syntheticBot = (): string => `7000000001:${'A'.repeat(35)}`;

const IDENTITY = ['-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid', '-c', 'commit.gpgsign=false'];

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', [...IDENTITY, ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function write(repo: string, path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

function commitAll(repo: string, message: string): void {
  git(repo, 'add', '-A');
  git(repo, 'commit', '--no-verify', '-m', message);
}

function withRepo(run: (repo: string) => void): void {
  const repo = mkdtempSync(join(tmpdir(), 'agsemo-history-'));
  try {
    git(repo, 'init', '--quiet', '--initial-branch=main');
    run(repo);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test('#30 AC1 a key committed and removed in a later commit is still found, by commit, path and pattern', () => {
  withRepo((repo) => {
    write(repo, 'README.md', 'hello\n');
    commitAll(repo, 'first');
    write(repo, 'config/settings.ts', `export const key = "${fakeAnthropic()}";\n`);
    commitAll(repo, 'add settings');
    const leaking = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'rm', '--quiet', 'config/settings.ts');
    commitAll(repo, 'remove settings');

    const result = scanHistory(repo);
    assert.equal(result.commits, 3);
    assert.deepEqual(result.findings, [{ commit: leaking, path: 'config/settings.ts', pattern: 'Anthropic key' }]);
  });
});

test('#30 AC1 every provider key shape and a private key block are found in history', () => {
  const cases: [string, string][] = [
    ['Telegram bot token', fakeTelegram()],
    ['Anthropic key', fakeAnthropic()],
    ['OpenRouter key', fakeOpenRouter()],
    ['OpenAI key', fakeOpenAi()],
    ['Notion token', fakeNotion()],
    ['private key block', fakePrivateKey()],
  ];
  for (const [name, value] of cases) {
    withRepo((repo) => {
      write(repo, 'notes.txt', `harmless\nvalue ${value}\n`);
      commitAll(repo, 'add notes');
      write(repo, 'notes.txt', 'harmless\n');
      commitAll(repo, 'clean notes');
      assert.deepEqual(scanHistory(repo).findings.map((finding) => finding.pattern), [name], name);
    });
  }
});

test('#30 AC1 a value on another branch and a value in a commit message are found, the working tree alone is not the scope', () => {
  withRepo((repo) => {
    write(repo, 'README.md', 'hello\n');
    commitAll(repo, 'first');
    git(repo, 'checkout', '--quiet', '-b', 'side');
    write(repo, 'side.txt', `${fakeNotion()}\n`);
    commitAll(repo, 'side work');
    git(repo, 'checkout', '--quiet', 'main');
    write(repo, 'more.txt', 'more\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '--no-verify', '-m', `note ${fakeOpenRouter()}`);

    const findings = scanHistory(repo).findings;
    assert.deepEqual(
      findings.map((finding) => `${finding.path}: ${finding.pattern}`).sort(),
      ['(commit message): OpenRouter key', 'side.txt: Notion token'],
    );
  });
});

test('#30 AC1 an environment file, a key file and a database file that were ever committed are found, the example file is not', () => {
  withRepo((repo) => {
    write(repo, '.env', 'PORT=8787\n');
    write(repo, 'apps/server/.env.production', 'PORT=1\n');
    write(repo, '.env.example', 'PORT=8787\nTELEGRAM_BOT_TOKEN=\n');
    write(repo, 'deploy/server.pem', 'x\n');
    write(repo, 'data/agsemo.db', 'x\n');
    commitAll(repo, 'oops');
    git(repo, 'rm', '--quiet', '-r', '.env', 'apps/server/.env.production', 'deploy', 'data');
    commitAll(repo, 'cleanup');

    const found = scanHistory(repo).findings.map((finding) => `${finding.path}: ${finding.pattern}`).sort();
    assert.deepEqual(found, [
      '.env: environment file committed',
      'apps/server/.env.production: environment file committed',
      'data/agsemo.db: database file committed',
      'deploy/server.pem: key file committed',
    ]);
  });
});

test('#30 AC1 a credential variable with a long value in an env style line is found, an empty value and a made-up value are not', () => {
  assert.deepEqual(scanText(`NOTION_TOKEN=${'a1B2'.repeat(10)}\n`), ['credential variable with a long value']);
  assert.deepEqual(scanText(`export PLANNER_API_KEY="${'a1B2'.repeat(10)}"\n`), ['credential variable with a long value']);
  assert.deepEqual(scanText('NOTION_TOKEN=\nPLANNER_API_KEY=\n'), []);
  assert.deepEqual(scanText("const WEBHOOK_SECRET = 'local-rig-webhook-secret-value';\n"), []);
  assert.deepEqual(scanText('TELEGRAM_WEBHOOK_SECRET=demo-local-webhook-secret-value\n'), []);
});

test('#30 AC1 the synthetic values of the tests and the demo are accepted, a real-looking token is not', () => {
  assert.equal(isSynthetic(syntheticBot()), true);
  assert.equal(isSynthetic(fakeTelegram()), false);
  withRepo((repo) => {
    write(repo, 'fixtures/demo.json', JSON.stringify({ token: syntheticBot(), note: 'TESTONLY-placeholder' }));
    commitAll(repo, 'fixtures');
    assert.deepEqual(scanHistory(repo).findings, []);
  });
  assert.equal(scanPath('.env.example'), null);
  assert.equal(scanPath('src/index.ts'), null);
});

test('#30 AC1 the command line exits 1, names the commit, path and pattern and never prints the value', () => {
  withRepo((repo) => {
    write(repo, 'a.txt', `${fakeAnthropic()}\n`);
    commitAll(repo, 'leak');
    git(repo, 'rm', '--quiet', 'a.txt');
    commitAll(repo, 'remove');
    const head = git(repo, 'rev-list', '--max-parents=0', 'HEAD').trim();

    const failed = spawnSync(process.execPath, [SCRIPT, '--repo', repo], { encoding: 'utf8' });
    assert.equal(failed.status, 1);
    const output = `${failed.stdout}${failed.stderr}`;
    assert.ok(output.includes(`${head.slice(0, 12)} a.txt: Anthropic key`), output);
    assert.match(output, /1 finding\(s\) in 2 commit\(s\)/);
    assert.ok(!output.includes('sk-ant'), 'no part of the matched value is printed');
    assert.ok(!output.includes('xxxxxxxx'), 'no part of the matched value is printed');
  });

  withRepo((repo) => {
    write(repo, 'a.txt', 'clean\n');
    commitAll(repo, 'clean');
    const passed = spawnSync(process.execPath, [SCRIPT, '--repo', repo], { encoding: 'utf8' });
    assert.equal(passed.status, 0, passed.stderr);
    assert.match(passed.stdout, /1 commit\(s\) on all refs, 1 distinct file version\(s\): clean/);
  });

  const notRepo = mkdtempSync(join(tmpdir(), 'agsemo-history-none-'));
  try {
    const missing = spawnSync(process.execPath, [SCRIPT, '--repo', notRepo], { encoding: 'utf8' });
    assert.equal(missing.status, 1, 'a directory that is not a repository is a failure, not an empty pass');
  } finally {
    rmSync(notRepo, { recursive: true, force: true });
  }
});

test('#30 AC1 the full history of this repository holds no live key, key file or environment file', (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  if (!existsSync(join(root, '.git'))) {
    t.skip('not a git checkout');
    return;
  }
  const result = scanHistory(root);
  assert.ok(result.commits > 0);
  assert.deepEqual(result.findings, []);
});

test('#30 AC1 a Telegram bot token inside a Bot API URL is found, a synthetic bot token in a URL is not', () => {
  assert.deepEqual(scanText(`fetch("https://api.telegram.org/bot${fakeTelegram()}/getMe")`), ['Telegram bot token']);
  assert.deepEqual(scanText(`bot${fakeTelegram()}`), ['Telegram bot token']);
  assert.deepEqual(scanText(`https://api.telegram.org/bot${syntheticBot()}/getMe`), []);
  assert.deepEqual(scanText(`12${'6'.repeat(10)}:${'A'.repeat(35)}`), [], 'a longer digit run is not a bot id');
});

test('#30 AC1 xAI, Groq and project or service account keys are found', () => {
  assert.deepEqual(scanText(`k = "xai-${'a1'.repeat(25)}"`), ['xAI key']);
  assert.deepEqual(scanText(`k = "gsk_${'a1'.repeat(25)}"`), ['Groq key']);
  assert.deepEqual(scanText(`k = "sk-svcacct-${'a_'.repeat(25)}"`), ['OpenAI key (project or service account)']);
  assert.deepEqual(scanText(`k = "sk-proj-${'a-b_'.repeat(15)}"`), ['OpenAI key (project or service account)']);
});

test('#30 AC1 a credential variable written as code or JSON, with spaces and quotes, is found', () => {
  const value = 'a1B2'.repeat(8);
  assert.deepEqual(scanText(`TELEGRAM_BOT_TOKEN = "${value}"`), ['credential variable with a long value']);
  assert.deepEqual(scanText(`const NOTION_TOKEN = '${value}';`), ['credential variable with a long value']);
  assert.deepEqual(scanText(`{"ANTHROPIC_API_KEY": "${value}"}`), ['credential variable with a long value']);
  assert.deepEqual(scanText(`NOTION_TOKEN: ${value}`), [], 'an unquoted value after a colon is prose, not a literal');
  assert.deepEqual(scanText('const NOTION_TOKEN = process.env.NOTION_TOKEN;'), []);
  assert.deepEqual(scanText(`const WEBHOOK_SECRET = "local-dev-${value}-fake";`), []);
});
