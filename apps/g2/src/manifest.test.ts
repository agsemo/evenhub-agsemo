import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (name: string): any => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'));

test('S8 manifest identity and permissions', () => {
  const app = read('app.json');
  assert.equal(app.package_id, 'com.agsemo.assistant');
  assert.equal(app.edition, '202601');
  assert.equal(app.name, 'agsemo');
  assert.ok(app.name.length <= 20 && !/even/i.test(app.name));
  assert.equal(app.version, '0.1.0');
  assert.equal(app.min_sdk_version, '0.0.16');
  assert.equal(app.entrypoint, 'index.html');
  assert.deepEqual(app.supported_languages, ['en']);
  assert.deepEqual(app.permissions.map((p: any) => p.name), ['network', 'g2-microphone']);
  const network = app.permissions[0];
  assert.deepEqual(network.whitelist, ['https://api.example.invalid']);
  for (const p of app.permissions) assert.ok(p.desc.length >= 1 && p.desc.length <= 300);
});

test('S1 versions are pinned exactly', () => {
  const pkg = read('package.json');
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.equal(all['@evenrealities/even_hub_sdk'], '0.0.16');
  assert.equal(all['@evenrealities/evenhub-cli'], '0.2.0');
  assert.equal(all['@evenrealities/evenhub-simulator'], '0.9.5');
  for (const [name, version] of Object.entries<string>(all)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} must be an exact version`);
  }
  assert.match(pkg.scripts.pack, /--sdk-ver 0\.0\.16 -o agsemo\.ehpk/);
});

test('S8 pack uses the stamped manifest and never runs the package ID check', () => {
  const pack: string = read('package.json').scripts.pack;
  assert.match(pack, /node scripts\/stamp-manifest\.ts && node scripts\/scan-bundle\.ts && evenhub pack \.build\/app\.json dist /, 'the secret scan runs after the stamp and before the pack');
  assert.equal(read('package.json').scripts['scan:bundle'], 'node scripts/scan-bundle.ts');
  assert.doesNotMatch(pack, /(^|\s)(-c|--check)(\s|$)/);
});

test('S1 index.html declares utf-8', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<meta charset="utf-8"/i);
});
