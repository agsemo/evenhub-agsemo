// Repository hygiene for the published tree: no agent or private files, no key-shaped strings outside the
// known synthetic values, and no attribution lines. Scans the files git tracks or would add.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const THIS_FILE = 'tests/hygiene.test.ts';

function listFiles(): string[] | null {
  if (!existsSync(join(ROOT, '.git'))) return null;
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
    return out
      .toString('utf8')
      .split('\0')
      .filter((name) => name !== '' && existsSync(join(ROOT, name)));
  } catch {
    return null;
  }
}

const FORBIDDEN_NAMES = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.mcp.json', 'skills-lock.json']);
const FORBIDDEN_DIRS = ['.claude', '.agents', '.codex', '.cursor'];
const FORBIDDEN_SUFFIXES = ['.spec.md', '.audit.md', '.private.md'];

const TEXT_EXTENSIONS = new Set(['.ts', '.js', '.mjs', '.json', '.md', '.sql', '.yml', '.yaml', '.txt', '.html', '.css', '.svg', '.service', '.example', '']);

/** Shapes of real credentials. Synthetic values used by the tests and fixtures are matched by KNOWN_SYNTHETIC. */
const SECRET_SHAPES: { name: string; pattern: RegExp }[] = [
  { name: 'Telegram bot token', pattern: /(?<![0-9])\d{8,10}:[A-Za-z0-9_-]{30,}\b/g },
  { name: 'Anthropic key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'OpenRouter key', pattern: /\bsk-or-v1-[A-Za-z0-9]{20,}/g },
  { name: 'API key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/g },
  { name: 'API key (project or service account)', pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}/g },
  { name: 'Notion token', pattern: /\b(?:ntn_|secret_)[A-Za-z0-9]{30,}/g },
  { name: 'GitHub token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{30,}/g },
  { name: 'xAI key', pattern: /\bxai-[A-Za-z0-9]{40,}/g },
  { name: 'Groq key', pattern: /\bgsk_[A-Za-z0-9]{40,}/g },
  { name: 'Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
];

/** Synthetic bot ids used by tests, fixtures and the local demo. Real bot ids are never written down. */
const KNOWN_SYNTHETIC = [/^7000000001:/, /^7000000002:/, /^900000000\d:/];

const ATTRIBUTION = [/co-authored-by:\s*claude/i, /generated (?:with|by) \[?claude/i, /\u{1F916} generated/iu, /noreply@anthropic\.com/i];

/** Placeholder text the redaction tests use on purpose: marked TESTONLY, or an alphabet run no generator makes. */
const OBVIOUS_PLACEHOLDER = /TESTONLY|abcdefghijklmnop|0123456789abcdef/;

function isSynthetic(match: string): boolean {
  return KNOWN_SYNTHETIC.some((pattern) => pattern.test(match)) || OBVIOUS_PLACEHOLDER.test(match);
}

test('P0-12 the published tree has no agent files, copies of non-public documents, key-shaped strings or attribution lines', (t) => {
  const files = listFiles();
  if (files === null) {
    t.skip('not a git checkout');
    return;
  }
  assert.ok(files.length > 50, 'the file list looks incomplete');

  const problems: string[] = [];
  for (const file of files) {
    const parts = file.split('/');
    if (FORBIDDEN_NAMES.has(basename(file))) problems.push(`${file}: agent or tool file`);
    if (parts.some((part) => FORBIDDEN_DIRS.includes(part))) problems.push(`${file}: agent directory`);
    if (FORBIDDEN_SUFFIXES.some((suffix) => file.endsWith(suffix))) problems.push(`${file}: private document name`);

    if (file === THIS_FILE || file.endsWith('package-lock.json')) continue;
    if (!TEXT_EXTENSIONS.has(extname(file))) continue;
    const size = statSync(join(ROOT, file)).size;
    if (size > 2_000_000) continue;
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const { name, pattern } of SECRET_SHAPES) {
      for (const match of text.matchAll(pattern)) {
        if (!isSynthetic(match[0])) problems.push(`${file}: looks like a ${name}`);
      }
    }
    for (const pattern of ATTRIBUTION) {
      if (pattern.test(text)) problems.push(`${file}: attribution line`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the secret scan recognizes a real-looking token and accepts a synthetic one', () => {
  const real = '6123456789:' + 'AAH'.padEnd(35, 'x');
  const matches = [...real.matchAll(SECRET_SHAPES[0]!.pattern)].map((match) => match[0]);
  assert.equal(matches.length, 1);
  assert.equal(isSynthetic(matches[0]!), false);
  assert.equal(isSynthetic('7000000001:abcdefghijklmnopqrstuvwxyz012345'), true);
});
