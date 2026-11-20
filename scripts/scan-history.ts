import { spawnSync } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { printHelpIfAsked } from './help.ts';

// Secret scan over the whole git history: every commit on every ref, every blob a commit added or
// changed (so a file that was deleted later is still read), and every commit message. It looks for
// key-shaped strings, private key blocks, committed environment files, key files and database files.
// It prints the commit, the path and the name of the pattern, never the matched value, and exits 1 on
// any finding.
//
// The key shapes mirror tests/hygiene.test.ts and apps/g2/scripts/scan-bundle.ts. The synthetic values
// that the tests and the local demo use are accepted by the same rule as in the hygiene test.
//
// Usage: node scripts/scan-history.ts [--repo <directory>]   (the default is this repository)

export interface HistoryFinding {
  commit: string;
  path: string;
  pattern: string;
}

export interface HistoryScan {
  commits: number;
  blobs: number;
  skipped: number;
  findings: HistoryFinding[];
}

interface Shape {
  name: string;
  pattern: RegExp;
  /** When set, the synthetic check looks at this capture group instead of the whole match. */
  valueGroup?: number;
}

/** Shapes of real credentials. */
const KEY_SHAPES: Shape[] = [
  { name: 'Telegram bot token', pattern: /(?<![0-9])\d{8,10}:[A-Za-z0-9_-]{30,}\b/g },
  { name: 'Anthropic key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'OpenRouter key', pattern: /\bsk-or-v1-[A-Za-z0-9]{20,}/g },
  { name: 'OpenAI key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/g },
  { name: 'OpenAI key (project or service account)', pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}/g },
  { name: 'Notion token', pattern: /\b(?:ntn_|secret_)[A-Za-z0-9]{30,}/g },
  { name: 'GitHub token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{30,}/g },
  { name: 'xAI key', pattern: /\bxai-[A-Za-z0-9]{40,}/g },
  { name: 'Groq key', pattern: /\bgsk_[A-Za-z0-9]{40,}/g },
  { name: 'Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { name: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { name: 'JSON web token', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  // A credential variable set to a long literal on a line of its own, as in a pasted .env line or a shell export.
  {
    name: 'credential variable with a long value',
    pattern: /^(?:export[ \t]+)?[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD)=["']?([A-Za-z0-9_\-+/=.:]{24,})/gm,
    valueGroup: 1,
  },
  // The same names written as code or JSON: spaces around the separator, a quoted name, a quoted value.
  {
    name: 'credential variable with a long value',
    pattern: /(?<![A-Za-z0-9_])[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|API_KEY|PASSWORD)["']?[ \t]*[:=][ \t]*["'`]([A-Za-z0-9_\-+/=.:]{24,})["'`]/g,
    valueGroup: 1,
  },
];

/** Synthetic bot ids used by tests, fixtures and the local demo. Real bot ids are never written down. */
const KNOWN_SYNTHETIC = [/^7000000001:/, /^7000000002:/, /^900000000\d:/];

/** Placeholder text the redaction tests use on purpose: marked TESTONLY, or an alphabet run no generator makes. */
const OBVIOUS_PLACEHOLDER = /TESTONLY|abcdefghijklmnop|0123456789abcdef/;

/** Words that mark a literal assigned to a credential variable as made up. Applied to variable values only. */
const PLACEHOLDER_WORDS = /fake|demo|dummy|example|placeholder|changeme|notreal|test|local/i;

/** A value the tests and the demo make up on purpose. */
export function isSynthetic(match: string): boolean {
  return KNOWN_SYNTHETIC.some((pattern) => pattern.test(match)) || OBVIOUS_PLACEHOLDER.test(match);
}

/** Names of the shapes with at least one match that is not synthetic. */
export function scanText(text: string): string[] {
  const names: string[] = [];
  for (const { name, pattern, valueGroup } of KEY_SHAPES) {
    if (names.includes(name)) continue;
    for (const match of text.matchAll(pattern)) {
      const value = valueGroup === undefined ? match[0] : (match[valueGroup] ?? '');
      if (!isSynthetic(value) && (valueGroup === undefined || !PLACEHOLDER_WORDS.test(value))) {
        names.push(name);
        break;
      }
    }
  }
  return names;
}

const ENV_EXAMPLE_SUFFIX = /\.(?:example|sample|template|dist)$/;

/** A pattern name when the path alone is a problem: an environment file, a key file or a database file. */
export function scanPath(path: string): string | null {
  const name = basename(path);
  if (/^\.env(?:\..+)?$/.test(name) && !ENV_EXAMPLE_SUFFIX.test(name)) return 'environment file committed';
  if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(name) || /^id_(?:rsa|dsa|ecdsa|ed25519)$/.test(name)) return 'key file committed';
  if (/\.(?:db|sqlite|sqlite3)(?:-shm|-wal)?$/i.test(name)) return 'database file committed';
  return null;
}

const MAX_BLOB_BYTES = 20 * 1024 * 1024;

function git(repo: string, args: string[], input?: Buffer): Buffer {
  const run = spawnSync('git', args, { cwd: repo, input, maxBuffer: 1024 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  if (run.status !== 0) {
    // The git error text can name paths but never file content; it is still not forwarded as is.
    throw new Error(`git ${args[0] ?? ''} failed in ${repo} (exit ${String(run.status)})`);
  }
  return run.stdout;
}

interface Occurrence {
  commit: string;
  path: string;
}

/** The objects (commit, path, blob) that every commit on every ref added or changed. */
function collectBlobs(repo: string): { commits: string[]; blobs: Map<string, Occurrence[]> } {
  const log = git(repo, ['log', '--all', '--no-renames', '--root', '-m', '-r', '--raw', '-z', '--no-abbrev', '--format=%x01%H']).toString('utf8');
  const commits: string[] = [];
  const blobs = new Map<string, Occurrence[]>();
  for (const chunk of log.split('\x01')) {
    if (chunk === '') continue;
    const tokens = chunk.split('\0');
    const commit = tokens[0]!.trim();
    commits.push(commit);
    for (let at = 1; at + 1 < tokens.length; at += 2) {
      const meta = tokens[at]!.replace(/^\n+/, '');
      const path = tokens[at + 1]!;
      if (!meta.startsWith(':')) {
        at -= 1; // resynchronise on a stray token
        continue;
      }
      const fields = meta.slice(1).split(' ');
      const blob = fields[3] ?? '';
      const status = fields[4] ?? '';
      if (status === 'D' || /^0+$/.test(blob) || blob === '') continue;
      const list = blobs.get(blob) ?? [];
      list.push({ commit, path });
      blobs.set(blob, list);
    }
  }
  return { commits: [...new Set(commits)], blobs };
}

/** Reads the contents of the blobs in one `git cat-file --batch` run. Objects over the size limit are returned as null. */
function readBlobs(repo: string, shas: string[]): Map<string, Buffer | null> {
  const out = new Map<string, Buffer | null>();
  if (shas.length === 0) return out;
  const raw = git(repo, ['cat-file', '--batch'], Buffer.from(`${shas.join('\n')}\n`));
  let at = 0;
  for (const sha of shas) {
    const eol = raw.indexOf(0x0a, at);
    if (eol < 0) break;
    const header = raw.subarray(at, eol).toString('utf8').split(' ');
    const size = Number(header[2]);
    if (header[1] !== 'blob' || !Number.isFinite(size)) {
      at = eol + 1;
      continue;
    }
    const start = eol + 1;
    out.set(sha, size > MAX_BLOB_BYTES ? null : raw.subarray(start, start + size));
    at = start + size + 1;
  }
  return out;
}

/** Scans the whole history of the repository at `repo`. Throws when it is not a git repository. */
export function scanHistory(repo: string): HistoryScan {
  const { commits, blobs } = collectBlobs(repo);
  const contents = readBlobs(repo, [...blobs.keys()]);
  const seen = new Set<string>();
  const findings: HistoryFinding[] = [];
  const add = (commit: string, path: string, pattern: string): void => {
    const key = `${commit}\0${path}\0${pattern}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ commit, path, pattern });
  };

  let skipped = 0;
  for (const [sha, occurrences] of blobs) {
    const bytes = contents.get(sha);
    // latin1 keeps every byte, so binary assets are scanned too and nothing fails to decode.
    const patterns = bytes === undefined || bytes === null ? [] : scanText(bytes.toString('latin1'));
    if (bytes === null || bytes === undefined) skipped += 1;
    for (const { commit, path } of occurrences) {
      const pathPattern = scanPath(path);
      if (pathPattern !== null) add(commit, path, pathPattern);
      for (const pattern of patterns) add(commit, path, pattern);
    }
  }

  const messages = git(repo, ['log', '--all', '--format=%x01%H%x00%B']).toString('utf8');
  for (const chunk of messages.split('\x01')) {
    const split = chunk.indexOf('\0');
    if (split < 0) continue;
    for (const pattern of scanText(chunk.slice(split + 1))) add(chunk.slice(0, split), '(commit message)', pattern);
  }

  findings.sort((a, b) => a.commit.localeCompare(b.commit) || a.path.localeCompare(b.path) || a.pattern.localeCompare(b.pattern));
  return { commits: commits.length, blobs: blobs.size, skipped, findings };
}

function main(): number {
  const args = process.argv.slice(2);
  const at = args.indexOf('--repo');
  const repo = at >= 0 && args[at + 1] !== undefined ? resolve(args[at + 1]!) : resolve(dirname(fileURLToPath(import.meta.url)), '..');
  let result: HistoryScan;
  try {
    result = scanHistory(repo);
  } catch (error) {
    console.error(`scan-history: ${(error as Error).message}`);
    return 1;
  }
  if (result.commits === 0) {
    console.error('scan-history: no commits found to scan');
    return 1;
  }
  for (const { commit, path, pattern } of result.findings) console.error(`scan-history: ${commit.slice(0, 12)} ${path}: ${pattern}`);
  const scope = `${result.commits} commit(s) on all refs, ${result.blobs} distinct file version(s)${result.skipped > 0 ? `, ${result.skipped} over the size limit skipped` : ''}`;
  if (result.findings.length > 0) {
    console.error(`scan-history: ${result.findings.length} finding(s) in ${scope}; matched values are not printed`);
    return 1;
  }
  console.log(`scan-history: ${scope}: clean`);
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url) && !printHelpIfAsked(process.argv.slice(2), import.meta.url)) {
  process.exitCode = main();
}
