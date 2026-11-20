import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasPackageHeader } from './verify-ehpk.ts';

// Secret scan for the build output. It reads every file under dist/ and the stamped manifest
// .build/app.json and fails when one of them holds a key-shaped string, or a server environment
// variable name assigned a value. It reports the file and the name of the pattern, never the match.
//
// A manifest (a file named app.json) gets two more checks: no field named like a secret holds a value,
// and a network whitelist entry is a bare origin without credentials, path, query or fragment.
//
// A package (agsemo.ehpk, scanned when its path is given) is checked for its header and its raw bytes. The
// entries inside a package are compressed by the Even Hub packer and cannot be read back from here, so
// the guarantee about them comes from verify-ehpk.ts: the package must equal a fresh pack of the inputs
// that this script scans.
//
// Usage: node scripts/scan-bundle.ts [path ...]
//   files or directories; the default is dist and .build/app.json. The package is scanned only when its
//   path is given (the pack script does that after packing), so a stale package left over from an earlier
//   run cannot block the next pack. It is verified by reproducibility, not by reading its entries.

export interface Finding {
  file: string;
  pattern: string;
}

interface Shape {
  name: string;
  pattern: RegExp;
}

/** Shapes of real credentials. Mirrors the secret shapes of the repository hygiene test. */
const KEY_SHAPES: Shape[] = [
  { name: 'Telegram bot token', pattern: /(?<![0-9])\d{8,10}:[A-Za-z0-9_-]{30,}\b/ },
  { name: 'Anthropic key', pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'OpenRouter key', pattern: /\bsk-or-v1-[A-Za-z0-9]{20,}/ },
  { name: 'OpenAI key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/ },
  { name: 'OpenAI key (project or service account)', pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}/ },
  { name: 'Notion token', pattern: /\b(?:ntn_|secret_)[A-Za-z0-9]{30,}/ },
  { name: 'GitHub token', pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{30,}/ },
  { name: 'xAI key', pattern: /\bxai-[A-Za-z0-9]{40,}/ },
  { name: 'Groq key', pattern: /\bgsk_[A-Za-z0-9]{40,}/ },
  { name: 'Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'AWS access key', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'JSON web token', pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: 'bearer secret', pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i },
  {
    name: 'secret assignment',
    pattern: /\b[A-Za-z0-9_]*(?:api[_-]?key|secret|token|passw(?:or)?d)[A-Za-z0-9_]*["']?[ \t]*[:=][ \t]*["'`][A-Za-z0-9_\-+/=.]{24,}["'`]/i,
  },
];

/**
 * Server environment variables that carry credentials, account identifiers or paths. The client
 * bundle has no use for any of them: none may appear assigned a value. A bare name is not a finding.
 */
export const SERVER_ENV_NAMES = [
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_WEBHOOK_SECRET',
  'TELEGRAM_ALLOWED_CHAT_ID',
  'TELEGRAM_ALLOWED_THREAD_ID',
  'TELEGRAM_OWNER_USER_IDS',
  'NOTION_TOKEN',
  'NOTION_DATA_SOURCE_ID',
  'NOTION_PARENT_PAGE_ID',
  'PLANNER_API_KEY',
  'PLANNER_BACKUP_API_KEY',
  'STT_API_KEY',
  'DATABASE_PATH',
] as const;

const ENV_SHAPES: Shape[] = SERVER_ENV_NAMES.map((name) => ({
  name: `server variable ${name} with a value`,
  pattern: new RegExp(`\\b${name}["']?[ \\t]*[:=][ \\t]*["'\`]?[^\\s"'\`,;})\\]]{4,}`),
}));

const ALL_SHAPES: Shape[] = [...KEY_SHAPES, ...ENV_SHAPES];

const PACKAGE_EXTENSION = '.ehpk';
const SECRET_FIELD_NAME = /api[_-]?key|secret|token|passw(?:or)?d|credential|authorization/i;

/** Problems in the manifest text, by pattern name. Parse failures are a problem: a manifest must be JSON. */
export function scanManifest(text: string): string[] {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return ['manifest is not valid JSON'];
  }
  const names = new Set<string>();
  const visit = (value: unknown, key: string, inWhitelist: boolean): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key, inWhitelist || key === 'whitelist');
    } else if (typeof value === 'object' && value !== null) {
      for (const [childKey, child] of Object.entries(value)) visit(child, childKey, inWhitelist);
    } else if (typeof value === 'string') {
      if (SECRET_FIELD_NAME.test(key) && value.length > 0) names.add('manifest field named like a secret holds a value');
      if (inWhitelist) {
        try {
          const url = new URL(value);
          if (url.username !== '' || url.password !== '') names.add('manifest whitelist entry with credentials');
          if (url.search !== '' || url.hash !== '' || (url.pathname !== '/' && url.pathname !== '')) names.add('manifest whitelist entry with a path, query or fragment');
        } catch {
          names.add('manifest whitelist entry is not a URL');
        }
      }
    }
  };
  visit(manifest, '', false);
  return [...names];
}

/** Names of the patterns that match the text. */
export function scanText(text: string): string[] {
  return ALL_SHAPES.filter(({ pattern }) => pattern.test(text)).map(({ name }) => name);
}

function listFiles(path: string): string[] {
  const info = statSync(path);
  if (info.isFile()) return [path];
  const out: string[] = [];
  for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    out.push(...listFiles(join(path, entry.name)));
  }
  return out;
}

export interface ScanResult {
  scanned: number;
  findings: Finding[];
}

/** Scans every file under each path. A path that does not exist is an error, not an empty scan. */
export function scanPaths(paths: string[], base: string = process.cwd()): ScanResult {
  const findings: Finding[] = [];
  let scanned = 0;
  for (const path of paths) {
    if (!existsSync(path)) throw new Error(`nothing to scan at ${relative(base, path) || path}`);
    for (const file of listFiles(path)) {
      // latin1 keeps every byte, so binary assets are scanned too and nothing fails to decode.
      const bytes = readFileSync(file);
      const text = bytes.toString('latin1');
      const name = relative(base, file) || file;
      scanned += 1;
      for (const pattern of scanText(text)) findings.push({ file: name, pattern });
      if (basename(file) === 'app.json') {
        for (const pattern of scanManifest(text)) findings.push({ file: name, pattern });
      }
      if (file.endsWith(PACKAGE_EXTENSION) && !hasPackageHeader(bytes)) {
        findings.push({ file: name, pattern: 'package without the EHPK header' });
      }
    }
  }
  return { scanned, findings };
}

function main(): number {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const args = process.argv.slice(2);
  const targets =
    args.length > 0
      ? args.map((arg) => resolve(arg))
      : [resolve(root, 'dist'), resolve(root, '.build/app.json')];
  let result: ScanResult;
  try {
    result = scanPaths(targets, root);
  } catch (error) {
    console.error(`scan-bundle: ${(error as Error).message}. Run the build and the manifest stamp first.`);
    return 1;
  }
  if (result.scanned === 0) {
    console.error('scan-bundle: no files found to scan');
    return 1;
  }
  for (const { file, pattern } of result.findings) console.error(`scan-bundle: ${file}: ${pattern}`);
  if (result.findings.length > 0) {
    console.error(`scan-bundle: ${result.findings.length} finding(s) in ${result.scanned} file(s); matched values are not printed`);
    return 1;
  }
  console.log(`scan-bundle: ${result.scanned} file(s) clean`);
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
