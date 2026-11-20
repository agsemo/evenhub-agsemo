import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { hasPackageHeader, listPackageInputs, summarizeManifest, verifyPackage } from './verify-ehpk.ts';
import type { VerifyOptions } from './verify-ehpk.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI = join(ROOT, 'node_modules/@evenrealities/evenhub-cli/main.js');
const SCRIPT = fileURLToPath(new URL('./verify-ehpk.ts', import.meta.url));

const MANIFEST = {
  package_id: 'com.agsemo.assistant',
  edition: '202601',
  name: 'agsemo',
  version: '0.1.0',
  min_sdk_version: '0.0.16',
  entrypoint: 'index.html',
  permissions: [
    { name: 'network', desc: 'Talks to the agsemo server.', whitelist: ['https://api.example.invalid'] },
    { name: 'g2-microphone', desc: 'Captures a short voice instruction.' },
  ],
  supported_languages: ['en'],
};

interface Rig extends VerifyOptions {
  dir: string;
}

/** A tiny project, a manifest and a package made by the real packer. Needs no network: the SDK version is pinned. */
function withRig(t: TestContext, run: (rig: Rig) => void): void {
  if (!existsSync(CLI)) {
    t.skip('the Even Hub CLI is not installed: run "npm ci"');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-ehpk-'));
  try {
    mkdirSync(join(dir, 'dist/assets'), { recursive: true });
    writeFileSync(join(dir, 'dist/index.html'), '<!doctype html><title>agsemo</title><script src="assets/app.js"></script>');
    writeFileSync(join(dir, 'dist/assets/app.js'), 'console.log("agsemo");');
    writeFileSync(join(dir, 'app.json'), `${JSON.stringify(MANIFEST, null, 2)}\n`);
    const ehpk = join(dir, 'agsemo.ehpk');
    const packed = spawnSync(process.execPath, [CLI, 'pack', join(dir, 'app.json'), join(dir, 'dist'), '--sdk-ver', '0.0.16', '-o', ehpk], { encoding: 'utf8' });
    assert.equal(packed.status, 0, `${packed.stdout}${packed.stderr}`);
    run({ dir, ehpk, manifest: join(dir, 'app.json'), project: join(dir, 'dist'), sdkVersion: '0.0.16', cli: CLI });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('#23 AC1 a package built with the pinned SDK floor starts with EHPK and equals a fresh pack of its inputs', (t) => {
  withRig(t, (rig) => {
    const report = verifyPackage(rig);
    assert.deepEqual(report.problems, []);
    assert.equal(report.headerOk, true);
    assert.equal(report.reproducible, true);
    assert.match(report.sha256, /^[0-9a-f]{64}$/);
    assert.equal(report.cli?.package_id, 'com.agsemo.assistant');
    assert.equal(report.cli?.version, '0.1.0');
    assert.match(report.cli?.min_app_version ?? '', /^\d+\.\d+\.\d+$/);
    assert.equal(report.cli?.size, report.size);
    assert.deepEqual(
      report.inputs.map((input) => input.file),
      ['assets/app.js', 'index.html'],
    );
  });
});

test('#23 AC3 a package built before a file changed is reported as stale, so it cannot hold anything the scan did not see', (t) => {
  withRig(t, (rig) => {
    writeFileSync(join(rig.project, 'assets/app.js'), 'console.log("changed after packing");');
    const changed = verifyPackage(rig);
    assert.equal(changed.reproducible, false);
    assert.match(changed.problems.join('\n'), /stale or was built from other files/);
  });
  withRig(t, (rig) => {
    writeFileSync(join(rig.project, 'extra.txt'), 'added after packing');
    assert.equal(verifyPackage(rig).reproducible, false);
  });
  withRig(t, (rig) => {
    writeFileSync(rig.manifest, `${JSON.stringify({ ...MANIFEST, version: '0.2.0' }, null, 2)}\n`);
    assert.equal(verifyPackage(rig).reproducible, false);
  });
  withRig(t, (rig) => {
    const bytes = readFileSync(rig.ehpk);
    bytes[bytes.length - 3] = (bytes[bytes.length - 3]! ^ 0xff) & 0xff;
    writeFileSync(rig.ehpk, bytes);
    assert.equal(verifyPackage(rig).reproducible, false);
  });
});

test('#23 AC1 a file without the EHPK magic, and a missing package, manifest or project folder, are problems', (t) => {
  withRig(t, (rig) => {
    writeFileSync(rig.ehpk, Buffer.from('PK\x03\x04 this is a zip, not a package'));
    assert.equal(verifyPackage(rig).headerOk, false);
    assert.match(verifyPackage(rig).problems.join('\n'), /EHPK magic/);

    const missing = verifyPackage({ ...rig, ehpk: join(rig.dir, 'nowhere.ehpk') });
    assert.match(missing.problems.join('\n'), /package not found/);
    assert.match(verifyPackage({ ...rig, manifest: join(rig.dir, 'nowhere.json') }).problems.join('\n'), /manifest not found/);
    assert.match(verifyPackage({ ...rig, project: join(rig.dir, 'nowhere') }).problems.join('\n'), /project folder not found/);
  });
  assert.equal(hasPackageHeader(Buffer.from('EHPK\x01\x00\x01\x00\x14\x00\x00\x00')), true);
  assert.equal(hasPackageHeader(Buffer.from('EHPK')), false, 'a bare magic is not a package');
  assert.equal(hasPackageHeader(Buffer.from('PK\x03\x04\x14\x00\x00\x00\x08\x00')), false);
});

test('#23 the manifest summary reads the package ID, version, SDK floor, permissions and network whitelist', () => {
  const summary = summarizeManifest(JSON.stringify(MANIFEST));
  assert.deepEqual(summary, {
    packageId: 'com.agsemo.assistant',
    name: 'agsemo',
    version: '0.1.0',
    minSdkVersion: '0.0.16',
    permissions: [
      { name: 'network', whitelist: ['https://api.example.invalid'] },
      { name: 'g2-microphone', whitelist: [] },
    ],
  });
  assert.equal(summarizeManifest('not json'), null);
  assert.equal(summarizeManifest('[1]'), null);
  assert.equal(summarizeManifest('{}')?.permissions.length, 0);
});

test('#23 AC1 hidden files are not counted as packaged inputs, the way the packer skips them', (t) => {
  withRig(t, (rig) => {
    writeFileSync(join(rig.project, '.hidden'), 'x');
    mkdirSync(join(rig.project, '.cache'));
    writeFileSync(join(rig.project, '.cache/a.txt'), 'x');
    assert.deepEqual(
      listPackageInputs(rig.project).map((input) => input.file),
      ['assets/app.js', 'index.html'],
    );
    assert.equal(verifyPackage(rig).reproducible, true, 'the packer ignores the same files');
  });
});

test('#23 AC1 the command line prints the package facts and never the contents, and exits 1 on a stale package', (t) => {
  withRig(t, (rig) => {
    const run = (): { status: number | null; output: string } => {
      const result = spawnSync(
        process.execPath,
        [SCRIPT, '--package', rig.ehpk, '--manifest', rig.manifest, '--project', rig.project, '--sdk-ver', '0.0.16'],
        { encoding: 'utf8', cwd: ROOT },
      );
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    };
    const ok = run();
    assert.equal(ok.status, 0, ok.output);
    assert.match(ok.output, /header EHPK, rebuild identical/);
    assert.match(ok.output, /com\.agsemo\.assistant 0\.1\.0, min_app_version \d+\.\d+\.\d+, SDK 0\.0\.16/);
    assert.match(ok.output, /permission network whitelist https:\/\/api\.example\.invalid/);
    assert.match(ok.output, /index\.html \d+ bytes/);
    assert.ok(!ok.output.includes('console.log'), 'file contents are not printed');

    writeFileSync(join(rig.project, 'index.html'), '<title>other</title>');
    const stale = run();
    assert.equal(stale.status, 1);
    assert.match(stale.output, /stale or was built from other files/);
  });
});
