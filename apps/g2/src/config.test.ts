import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLACEHOLDER_API_BASE, apiOrigin, apiUrl, normalizeApiBase, stampManifest } from './config.ts';

test('API base falls back to the placeholder when unset or blank', () => {
  assert.equal(normalizeApiBase(undefined), PLACEHOLDER_API_BASE);
  assert.equal(normalizeApiBase('   '), PLACEHOLDER_API_BASE);
});

test('API base keeps https and drops trailing slashes', () => {
  assert.equal(normalizeApiBase('https://api.agsemo.test/'), 'https://api.agsemo.test');
  assert.equal(normalizeApiBase('https://api.agsemo.test/edge//'), 'https://api.agsemo.test/edge');
});

test('API base accepts http only for local development hosts', () => {
  assert.equal(normalizeApiBase('http://localhost:8787'), 'http://localhost:8787');
  assert.equal(normalizeApiBase('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeApiBase('http://192.168.1.20:8787'), 'http://192.168.1.20:8787');
  assert.throws(() => normalizeApiBase('http://api.agsemo.test'), /https/);
  assert.throws(() => normalizeApiBase('http://8.8.8.8'), /https/);
});

test('API base rejects credentials, query, fragment and garbage', () => {
  assert.throws(() => normalizeApiBase('https://user:pw@api.agsemo.test'), /credentials/);
  assert.throws(() => normalizeApiBase('https://api.agsemo.test?x=1'), /query/);
  assert.throws(() => normalizeApiBase('https://api.agsemo.test#frag'), /query/);
  assert.throws(() => normalizeApiBase('not a url'), /valid URL/);
  assert.throws(() => normalizeApiBase('ftp://api.agsemo.test'), /https/);
});

test('origin and URL helpers', () => {
  assert.equal(apiOrigin('https://api.agsemo.test/edge'), 'https://api.agsemo.test');
  assert.equal(apiUrl('https://api.agsemo.test', '/v1/inbox'), 'https://api.agsemo.test/v1/inbox');
  assert.throws(() => apiUrl('https://api.agsemo.test', 'v1/inbox'), /slash/);
});

test('stampManifest sets the network whitelist to the API origin only', () => {
  const manifest = {
    name: 'agsemo',
    permissions: [
      { name: 'network', desc: 'x', whitelist: ['https://old.example.invalid'] },
      { name: 'g2-microphone', desc: 'y' },
    ],
  };
  const stamped = stampManifest(manifest, 'https://api.agsemo.test/edge');
  assert.deepEqual(stamped.permissions[0], { name: 'network', desc: 'x', whitelist: ['https://api.agsemo.test'] });
  assert.deepEqual(stamped.permissions[1], { name: 'g2-microphone', desc: 'y' });
  assert.deepEqual(manifest.permissions[0]?.whitelist, ['https://old.example.invalid']);
  assert.throws(() => stampManifest({ permissions: [] }, 'https://api.agsemo.test'), /network/);
});
