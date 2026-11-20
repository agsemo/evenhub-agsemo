import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { InstanceLockError, acquireInstanceLock } from './instance-lock.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'agsemo-lock-'));
}

test('a second process cannot take the lock of a database in use, and can once it is released', async () => {
  const dir = tempDir();
  const path = join(dir, 'agsemo.db');
  try {
    const first = await acquireInstanceLock(path);
    assert.ok(first);
    await assert.rejects(acquireInstanceLock(path), (error: unknown) => error instanceof InstanceLockError);
    await first.release();
    assert.equal(existsSync(`${path}.lock`), false, 'the socket file is removed on release');
    const again = await acquireInstanceLock(path);
    assert.ok(again);
    await again.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock left behind by a process that was killed is replaced', async () => {
  const dir = tempDir();
  const path = join(dir, 'agsemo.db');
  const script = `
    const net = require('node:net');
    net.createServer().listen(process.argv[1], () => console.log('ready'));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['-e', script, `${path}.lock`], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.stdout.once('data', () => resolve());
    });
    await assert.rejects(acquireInstanceLock(path), (error: unknown) => error instanceof InstanceLockError);
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await exited;
    assert.equal(existsSync(`${path}.lock`), true, 'a killed process leaves its socket file');
    const taken = await acquireInstanceLock(path);
    assert.ok(taken);
    await taken.release();
  } finally {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an in-memory database needs no lock', async () => {
  assert.equal(await acquireInstanceLock(':memory:'), null);
});
