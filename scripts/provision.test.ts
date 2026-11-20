import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, test } from 'node:test';
import { SECRET_SHAPES, scanLine } from './scan-logs.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCRIPT = join(ROOT, 'deploy/provision.sh');
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-provision-'));
  dirs.push(dir);
  return dir;
}

function provision(args: string[]): { code: number | null; out: string } {
  const result = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

const HAS_BASH = spawnSync('bash', ['--version']).status === 0;
const opts = { skip: HAS_BASH ? false : 'bash is not available' };

test('#4 provision.sh has valid bash syntax', opts, () => {
  const result = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('#4 provision.sh passes shellcheck when it is installed', { skip: spawnSync('shellcheck', ['--version']).status === 0 ? false : 'shellcheck is not installed' }, () => {
  const result = spawnSync('shellcheck', ['--severity=warning', SCRIPT], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout);
});

test('#4 provision.sh is strict, holds no secret and never pipes a downloaded script into a shell', () => {
  const text = readFileSync(SCRIPT, 'utf8');
  assert.match(text, /^#!\/usr\/bin\/env bash\n/);
  assert.match(text, /^set -Eeuo pipefail$/m);
  assert.deepEqual(scanLine(text, { shapes: SECRET_SHAPES, envValues: [], phrases: [], base64Min: null }), []);
  assert.doesNotMatch(text, /curl[^\n|]*\|\s*(?:sudo\s+)?(?:ba)?sh\b/);
  assert.doesNotMatch(text, /setup_\d+\.x/);
  assert.match(text, /signed-by=\/etc\/apt\/keyrings\/nodesource\.gpg/);
  assert.match(text, /node_24\.x/);
  assert.match(text, /dl\.cloudsmith\.io\/public\/caddy\/stable/);
  assert.doesNotMatch(text, /TOKEN=\S|SECRET=\S|API_KEY=\S/, 'a variable assignment with a value would be a secret in the script');
});

test('#4 a dry run prints every step, changes nothing and needs no root', opts, () => {
  const volume = tempDir();
  const before = readdirSync(volume);
  const { code, out } = provision(['--dry-run', 'api.example.test', volume]);
  assert.equal(code, 0, out);
  assert.match(out, /^DRY RUN: nothing is changed/);
  for (const heading of [
    'Preconditions',
    'Data volume',
    'Base packages',
    'Node.js 24',
    'Caddy (official apt repository)',
    'Service user agsemo',
    'Application code in /opt/agsemo',
    'Environment file /etc/agsemo/agsemo.env',
    'systemd unit /etc/systemd/system/agsemo.service',
    'Caddy configuration for api.example.test',
    'Start',
  ]) {
    assert.ok(out.includes(`== ${heading}`), heading);
  }
  assert.match(out, /Dry run complete: nothing was changed\./);
  assert.deepEqual(readdirSync(volume), before, 'the dry run must not create the marker or any other file');
});

test('#4 the dry run states the volume check and stops there in a real run when the path is not a mount point', opts, () => {
  const volume = tempDir();
  const { out } = provision(['--dry-run', 'api.example.test', volume]);
  assert.match(out, /a real run would stop here: .* is not a mount point/);
  const missing = provision(['--dry-run', 'api.example.test', join(volume, 'absent')]);
  assert.match(missing.out, /a real run would stop here: .* does not exist/);
});

test('#4 the environment file is written with mode 600, outside the volume, without secrets, and the database sits on the volume', opts, () => {
  const volume = tempDir();
  const { out } = provision(['--dry-run', '--port', '9100', 'API.Example.Test', volume]);
  assert.match(out, /would write \/etc\/agsemo\/agsemo\.env \(mode 0600, owner root:root\)/);
  assert.ok(!'/etc/agsemo/agsemo.env'.startsWith(volume));
  assert.match(out, /\| PUBLIC_API_BASE=https:\/\/api\.example\.test$/m);
  assert.match(out, /\| PORT=9100$/m);
  assert.match(out, /\| TRUST_PROXY=true$/m);
  assert.match(out, /\| HOST=127\.0\.0\.1$/m);
  assert.match(out, /\| ALLOWLISTED_ORIGINS=$/m);
  assert.match(out, /\| TELEGRAM_MODE=off$/m);
  assert.match(out, new RegExp(`\\| DATABASE_PATH=${volume.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/agsemo\\.db$`, 'm'));
  // Secrets stay commented out and empty: the script never writes one.
  assert.doesNotMatch(out, /^\s*\| (?:TELEGRAM_BOT_TOKEN|TELEGRAM_WEBHOOK_SECRET|NOTION_TOKEN|PLANNER_API_KEY|STT_API_KEY)=/m);
  assert.deepEqual(scanLine(out, { shapes: SECRET_SHAPES, envValues: [], phrases: [], base64Min: null }), []);
});

test('#4 the unit and the Caddy drop-in follow the volume path and the port', opts, () => {
  const volume = tempDir();
  const { out } = provision(['--dry-run', '--port', '9100', 'api.example.test', volume]);
  assert.match(out, new RegExp(`\\| RequiresMountsFor=${volume.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(out, new RegExp(`\\| ReadWritePaths=${volume.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(out, new RegExp(`\\| ExecStartPre=/usr/bin/test -f ${volume.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.volume-marker$`, 'm'));
  assert.match(out, /\| Environment=API_HOST=api\.example\.test$/m);
  assert.match(out, /\| Environment=PORT=9100$/m);
  assert.match(out, /would run: \(cd \/opt\/agsemo && npm ci --omit=dev --ignore-scripts\)/);
});

test('#4 the unit file keeps the volume guard and the default path is rewritten everywhere it is used', () => {
  const unit = readFileSync(join(ROOT, 'deploy/agsemo.service'), 'utf8');
  assert.match(unit, /^ReadWritePaths=\/var\/lib\/agsemo$/m);
  assert.match(unit, /^RequiresMountsFor=\/var\/lib\/agsemo$/m);
  assert.match(unit, /^ExecStartPre=\/usr\/bin\/test -f \/var\/lib\/agsemo\/\.volume-marker$/m);
  assert.doesNotMatch(unit, /^StateDirectory=/m, 'StateDirectory would create /var/lib/agsemo on the root disk when the volume is missing');
  const rewritten = unit.replaceAll('/var/lib/agsemo', '/srv/vol');
  assert.doesNotMatch(rewritten.split('\n').filter((line) => !line.startsWith('#')).join('\n'), /\/var\/lib\/agsemo/);
});

test('#4 --firewall and --no-start change the plan, and the defaults leave the firewall alone', opts, () => {
  const volume = tempDir();
  const plain = provision(['--dry-run', 'api.example.test', volume]).out;
  assert.match(plain, /Firewall: not changed/);
  assert.match(plain, /would run: systemctl restart agsemo/);
  const fw = provision(['--dry-run', '--firewall', '--no-start', 'api.example.test', volume]).out;
  assert.match(fw, /would run: ufw allow 22\/tcp/);
  assert.match(fw, /would run: ufw allow 80\/tcp/);
  assert.match(fw, /would run: ufw allow 443\/tcp/);
  assert.match(fw, /--no-start: agsemo is enabled but not started/);
  assert.doesNotMatch(fw, /would run: systemctl restart agsemo/);
});

test('#4 bad arguments are refused before anything happens', opts, () => {
  const volume = tempDir();
  const cases: [string[], RegExp][] = [
    [[], /expected two arguments/],
    [['api.example.test'], /expected two arguments/],
    [['--dry-run', 'localhost', volume], /must be a DNS name/],
    [['--dry-run', '10.0.0.1', volume], /must be a DNS name/],
    [['--dry-run', 'bad domain.test', volume], /must be a DNS name/],
    [['--dry-run', 'api.example.test', 'relative/path'], /absolute path/],
    [['--dry-run', 'api.example.test', '/'], /absolute path/],
    [['--dry-run', 'api.example.test', '/mnt/vol/'], /trailing slash/],
    [['--dry-run', 'api.example.test', '/mnt/../etc'], /must not contain/],
    [['--dry-run', 'api.example.test', '/etc/agsemo'], /not a place for a persistent volume/],
    [['--dry-run', 'api.example.test', '/usr/local/agsemo'], /not a place for a persistent volume/],
    [['--dry-run', '--port', '80', 'api.example.test', volume], /--port must be/],
    [['--dry-run', '--port', 'x', 'api.example.test', volume], /--port must be/],
    [['--dry-run', '--token', 'x', 'api.example.test', volume], /unknown option: --token/],
    [['--dry-run', '--app-src', '/nonexistent', 'api.example.test', volume], /does not look like the agsemo repository/],
  ];
  for (const [args, pattern] of cases) {
    const { code, out } = provision(args);
    assert.notEqual(code, 0, args.join(' '));
    assert.match(out, pattern, args.join(' '));
  }
});

test('#4 a real run without root stops at once and changes nothing', opts, (t) => {
  if (process.getuid?.() === 0) {
    t.skip('running as root');
    return;
  }
  const volume = tempDir();
  const { code, out } = provision(['api.example.test', volume]);
  assert.equal(code, 1);
  assert.match(out, /run as root/);
  assert.deepEqual(readdirSync(volume), []);
});

test('#4 write_file is idempotent: unchanged content is not rewritten, changed content is, the mode is enforced', opts, () => {
  const dir = tempDir();
  const target = join(dir, 'file.conf');
  const owner = `${execFileSync('id', ['-un'], { encoding: 'utf8' }).trim()}:${execFileSync('id', ['-gn'], { encoding: 'utf8' }).trim()}`;
  const script = `
    source "$1"
    printf 'one\\n' | write_file "$2" 0600 "$3"
    printf 'one\\n' | write_file "$2" 0600 "$3"
    chmod 0644 "$2"
    printf 'one\\n' | write_file "$2" 0600 "$3"
    printf 'two\\n' | write_file "$2" 0600 "$3"
  `;
  const result = spawnSync('bash', ['-c', script, 'bash', SCRIPT, target, owner], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.stdout.split('\n').filter(Boolean).map((line) => line.trim().split(':')[0]),
    ['wrote', 'unchanged', 'unchanged', 'wrote'],
  );
  assert.equal(readFileSync(target, 'utf8'), 'two\n');
  assert.equal((statSync(target).mode & 0o777).toString(8), '600');
  assert.deepEqual(readdirSync(dir), ['file.conf'], 'no temporary file is left behind');
});

test('#4 a symbolic link at the volume marker path stops the run, so root never writes through it', opts, () => {
  const volume = tempDir();
  const victim = join(tempDir(), 'victim.txt');
  writeFileSync(victim, 'keep me\n');
  symlinkSync(victim, join(volume, '.volume-marker'));
  const { code, out } = provision(['--dry-run', 'api.example.test', volume]);
  assert.notEqual(code, 0, out);
  assert.match(out, /\.volume-marker is a symbolic link/);
  assert.equal(readFileSync(victim, 'utf8'), 'keep me\n');
});
