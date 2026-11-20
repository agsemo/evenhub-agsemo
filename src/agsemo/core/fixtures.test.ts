import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SERVER_OWNED_FIELDS } from '../../../contracts/agsemo.types.ts';
import type { ActionProposal } from '../../../contracts/agsemo.types.ts';
import { computeProposalHash, sealProposal } from './canonical.ts';
import { validateCandidatePlan, validateCandidatePlanSchema, validateWorkProposal, validateWorkProposalSchema } from './validate.ts';
import type { ValidationResult } from './validate.ts';

const fixturesDir = fileURLToPath(new URL('../../../fixtures/', import.meta.url));

interface Entry {
  file: string;
  schema: 'work-proposal' | 'candidate-plan';
  valid: boolean;
  expectCodes?: string[];
}

const manifest = JSON.parse(readFileSync(join(fixturesDir, 'manifest.json'), 'utf8')) as { fixtures: Entry[] };

function load(file: string): unknown {
  return JSON.parse(readFileSync(join(fixturesDir, file), 'utf8'));
}

function run(entry: Entry): ValidationResult<unknown> {
  const value = load(entry.file);
  return entry.schema === 'work-proposal' ? validateWorkProposal(value) : validateCandidatePlan(value);
}

function listJson(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listJson(full);
    return entry.name.endsWith('.json') ? [relative(fixturesDir, full)] : [];
  });
}

for (const entry of manifest.fixtures) {
  test(`fixture ${entry.file} is ${entry.valid ? 'accepted' : 'rejected'}`, () => {
    const result = run(entry);
    if (entry.valid) {
      assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.issues));
      return;
    }
    assert.equal(result.ok, false, 'expected the validator to reject this fixture');
    if (result.ok) return;
    const codes = [...new Set(result.issues.map((issue) => issue.code))].sort();
    assert.deepEqual(codes, [...(entry.expectCodes ?? [])].sort(), 'a fixture must fail for exactly its stated reasons');
  });
}

test('every fixture file is listed in the manifest', () => {
  const listed = new Set(manifest.fixtures.map((entry) => entry.file));
  const onDisk = listJson(join(fixturesDir, 'proposals')).concat(listJson(join(fixturesDir, 'candidate-plans')));
  assert.deepEqual(onDisk.filter((file) => !listed.has(file)), []);
  assert.deepEqual([...listed].filter((file) => !onDisk.includes(file)), []);
});

test('#7 AC1 the JSON schemas alone reject any action type other than notion.create_task and telegram.reply', () => {
  const rejected = manifest.fixtures.filter((e) => e.expectCodes?.includes('UNSUPPORTED_ACTION'));
  assert.ok(rejected.filter((e) => e.schema === 'work-proposal').length >= 2);
  assert.ok(rejected.some((e) => e.schema === 'candidate-plan'));
  for (const entry of rejected) {
    const issues = entry.schema === 'work-proposal' ? validateWorkProposalSchema(load(entry.file)) : validateCandidatePlanSchema(load(entry.file));
    assert.ok(issues.length > 0, `${entry.file} passed the schema`);
    assert.equal(run(entry).ok, false, entry.file);
  }
});

test('#7 AC2 duplicate capability and Telegram before Notion are rejected by schema and validator', () => {
  const expected: Record<string, string> = {
    'duplicate-notion-steps': 'DUPLICATE_STEP_TYPE',
    'duplicate-telegram-steps': 'DUPLICATE_STEP_TYPE',
    'telegram-before-notion': 'STEP_ORDER',
  };
  for (const [name, code] of Object.entries(expected)) {
    const value = load(`proposals/invalid/${name}.json`);
    assert.ok(validateWorkProposalSchema(value).length > 0, `${name} passed the schema`);
    const result = validateWorkProposal(value);
    assert.equal(result.ok, false, name);
    if (!result.ok) assert.ok(result.issues.some((issue) => issue.code === code), `${name}: expected ${code}`);
  }
  for (const name of ['duplicate-notion', 'telegram-before-notion']) {
    assert.ok(validateCandidatePlanSchema(load(`candidate-plans/invalid/${name}.json`)).length > 0, name);
  }
});

test('#7 AC3 every server-owned field is rejected from a CandidatePlan, at the root and inside a step', () => {
  assert.equal(SERVER_OWNED_FIELDS.length, 12);
  for (const field of SERVER_OWNED_FIELDS) {
    const atRoot = load('candidate-plans/valid/notion-and-telegram.json') as Record<string, unknown>;
    atRoot[field] = 'x';
    const root = validateCandidatePlan(atRoot);
    assert.equal(root.ok, false, field);
    if (!root.ok) assert.ok(root.issues.some((i) => i.code === 'SERVER_OWNED_FIELD' && i.path === `/${field}`), field);

    const inStep = load('candidate-plans/valid/notion-and-telegram.json') as { steps: Record<string, unknown>[] };
    inStep.steps[1]![field] = 'x';
    const nested = validateCandidatePlan(inStep);
    assert.equal(nested.ok, false, `step ${field}`);
    if (!nested.ok) {
      assert.ok(nested.issues.some((i) => i.code === 'SERVER_OWNED_FIELD' && i.path === `/steps/1/${field}`), `step ${field}`);
    }
  }
});

test('a leap day is a real date and a real instant', () => {
  const candidate = load('candidate-plans/valid/notion-and-telegram.json') as { steps: { due: string }[] };
  candidate.steps[0]!.due = '2028-02-29T10:00';
  assert.equal(validateCandidatePlan(candidate).ok, true);
  candidate.steps[0]!.due = '2027-02-29';
  assert.equal(validateCandidatePlan(candidate).ok, false);

  const { canonicalHash: _hash, ...snapshot } = load('proposals/valid/notion-and-telegram.json') as ActionProposal;
  snapshot.createdAt = '2028-02-29T10:00:00.000Z';
  snapshot.expiresAt = '2028-02-29T10:02:00.000Z';
  assert.equal(validateWorkProposal(sealProposal(snapshot)).ok, true);
});

test('a proposal may live exactly 120 seconds and no longer', () => {
  const valid = load('proposals/valid/notion-and-telegram.json') as { createdAt: string; expiresAt: string };
  assert.equal(Date.parse(valid.expiresAt) - Date.parse(valid.createdAt), 120_000);
});

test('non-normalized text hashes like its NFC form, so the validator must reject it', () => {
  const nfc = load('proposals/valid/unicode-text.json') as ActionProposal & { steps: { text: string }[] };
  const nfd = structuredClone(nfc);
  nfd.steps[1]!.text = nfd.steps[1]!.text.normalize('NFD');
  assert.notEqual(nfd.steps[1]!.text, nfc.steps[1]!.text);
  assert.equal(computeProposalHash(nfd), computeProposalHash(nfc));
  assert.equal(validateWorkProposal(sealProposal(nfd)).ok, false);
  assert.equal(validateWorkProposal(nfc).ok, true);

  const lone = structuredClone(nfc);
  lone.steps[1]!.text = lone.steps[1]!.text.replace('Café', 'a\ud800b');
  const fixed = structuredClone(nfc);
  fixed.steps[1]!.text = fixed.steps[1]!.text.replace('Café', 'a\ufffdb');
  assert.equal(computeProposalHash(lone), computeProposalHash(fixed));
  assert.equal(validateWorkProposal(sealProposal(lone)).ok, false);
});

test('validator messages never echo submitted content', () => {
  const value = load('proposals/valid/notion-and-telegram.json') as { steps: { text?: string }[] };
  const secret = 'SECRET-MESSAGE-BODY';
  value.steps[1]!.text = `${secret}\u0007`;
  const result = validateWorkProposal(value);
  assert.equal(result.ok, false);
  assert.ok(!JSON.stringify(result).includes(secret));
});
