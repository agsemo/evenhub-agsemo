import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeApiBase, stampManifest } from '../src/config.ts';
import type { Manifest } from '../src/config.ts';

// Writes .build/app.json: the source manifest with the network whitelist set to
// the API origin chosen at build time. The source app.json is never modified.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = JSON.parse(readFileSync(resolve(root, 'app.json'), 'utf8')) as Manifest;
const apiBase = normalizeApiBase(process.env.AGSEMO_API_BASE);
const stamped = stampManifest(source, apiBase);

mkdirSync(resolve(root, '.build'), { recursive: true });
writeFileSync(resolve(root, '.build/app.json'), `${JSON.stringify(stamped, null, 2)}\n`);
console.log('stamped .build/app.json');
