// The files that must never be committed stay ignored, and the example environment file stays tracked.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function isIgnored(path: string): boolean {
  return spawnSync('git', ['check-ignore', '--quiet', '--no-index', path], { cwd: ROOT }).status === 0;
}

test('#30 hygiene the environment files, key files, databases and packages are ignored, the example file is not', (t) => {
  if (!existsSync(join(ROOT, '.git'))) {
    t.skip('not a git checkout');
    return;
  }
  const mustIgnore = [
    '.env',
    '.env.local',
    '.env.production',
    'apps/server/.env',
    'data/agsemo.db',
    'agsemo.db-wal',
    'conversations.sqlite',
    'deploy/server.pem',
    'tls.key',
    'id_rsa',
    'id_ed25519',
    'apps/g2/agsemo.ehpk',
    'apps/g2/.build/app.json',
    'apps/g2/.smoke/run.log',
    'apps/g2/dist/index.html',
  ];
  assert.deepEqual(
    mustIgnore.filter((path) => !isIgnored(path)),
    [],
  );
  assert.equal(isIgnored('.env.example'), false);
});

test('#30 hygiene no tracked file is one the ignore rules would hide', (t) => {
  if (!existsSync(join(ROOT, '.git'))) {
    t.skip('not a git checkout');
    return;
  }
  const run = spawnSync('git', ['ls-files', '--cached', '--ignored', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0);
  assert.equal(run.stdout.trim(), '');
});
