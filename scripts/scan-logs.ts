// Scans a server log for things that must never be there: key-shaped secrets, the values of the server's own
// environment secrets, literal demo phrases (message texts) and long base64 runs that could be audio.
//
//   journalctl -u agsemo -o cat --no-pager | node scripts/scan-logs.ts \
//     --env-file /etc/agsemo/agsemo.env --phrases-file demo-phrases.txt
//   node scripts/scan-logs.ts agsemo.log --phrase "synthetic message text"
//
// It reports the line number and the NAME of the pattern that matched, never the matched text: a finding must not
// copy the leak into the terminal, a ticket or a chat. Exit codes: 0 clean, 1 findings, 2 usage error or no input.

import { accessSync, constants, createReadStream, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { printHelpIfAsked } from './help.ts';

export interface Shape {
  name: string;
  pattern: RegExp;
}

/**
 * Shapes of real credentials. The same list as apps/g2/scripts/scan-bundle.ts (and the secret shapes of
 * tests/hygiene.test.ts), plus a base64 WAV header; a parity test keeps the names in step.
 * The Telegram shape is a superset of the hygiene one (shorter id and tail), to match what the log redaction
 * scrubs (apps/server/src/log.ts): anything that still looks like a token after redaction is a finding. It has no
 * word boundary before the id, so the Bot API URL form /bot<id>:<tail>/method is found too.
 */
export const SECRET_SHAPES: readonly Shape[] = [
  { name: 'Telegram bot token', pattern: /(?<![0-9])\d{5,20}:[A-Za-z0-9_-]{20,}/ },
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
  { name: 'base64 WAV header', pattern: /UklGR[A-Za-z0-9+/]{30,}/ },
];

export const DEFAULT_BASE64_MIN = 256;
/** Shorter values (ports, flags, levels) would match unrelated log text everywhere. */
export const MIN_ENV_VALUE_LENGTH = 8;
const MIN_PHRASE_LENGTH = 4;
const SECRET_NAME = /token|secret|key|passw|credential|auth|dsn/i;
const MAX_REPORTED = 200;

export interface EnvValue {
  name: string;
  value: string;
}

export interface Phrase {
  /** 1-based position in the order the phrases were given. A finding names the number, not the text. */
  index: number;
  text: string;
}

export interface ScanRules {
  shapes: readonly Shape[];
  envValues: readonly EnvValue[];
  phrases: readonly Phrase[];
  /** Length of a base64 run that counts as possible audio. Null turns the check off. */
  base64Min: number | null;
}

export interface LogFinding {
  line: number;
  pattern: string;
}

export interface ScanResult {
  lines: number;
  findings: LogFinding[];
}

const normalize = (value: string): string => value.toLowerCase().replace(/\s+/g, ' ').trim();

/** Every string inside a JSON log line, decoded, so escaped quotes and unicode do not hide a value. */
function decodedStrings(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (value: unknown, depth: number) => {
    if (depth > 8) return;
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) for (const item of value) walk(item, depth + 1);
    else if (typeof value === 'object' && value !== null) for (const item of Object.values(value)) walk(item, depth + 1);
  };
  walk(parsed, 0);
  return out;
}

function base64Runs(text: string, min: number): boolean {
  const standard = new RegExp(`[A-Za-z0-9+/]{${min},}`);
  if (standard.test(text)) return true;
  const urlSafe = new RegExp(`[A-Za-z0-9_-]{${min},}`, 'g');
  for (const match of text.matchAll(urlSafe)) {
    // A rule of dashes or underscores is a separator, not data.
    if (!/^[-_]+$/.test(match[0])) return true;
  }
  return false;
}

/** Names of the patterns that match one log line. The same name is reported once per line. */
export function scanLine(line: string, rules: ScanRules): string[] {
  const names = new Set<string>();
  const texts = [line, ...decodedStrings(line)];

  for (const text of texts) {
    for (const { name, pattern } of rules.shapes) if (pattern.test(text)) names.add(name);
  }
  for (const { name, value } of rules.envValues) {
    const encoded = encodeURIComponent(value);
    if (texts.some((text) => text.includes(value) || (encoded !== value && text.includes(encoded)))) {
      names.add(`value of ${name}`);
    }
  }
  if (rules.phrases.length > 0) {
    const normalized = texts.map(normalize);
    for (const phrase of rules.phrases) {
      const needle = normalize(phrase.text);
      if (normalized.some((text) => text.includes(needle))) names.add(`phrase #${phrase.index}`);
    }
  }
  if (rules.base64Min !== null && texts.some((text) => base64Runs(text, rules.base64Min!))) {
    names.add(`base64 run of ${rules.base64Min}+ characters (possible audio)`);
  }
  return [...names];
}

/** Scans line by line. The matched text is never kept. */
export async function scanLines(lines: AsyncIterable<string> | Iterable<string>, rules: ScanRules): Promise<ScanResult> {
  const result: ScanResult = { lines: 0, findings: [] };
  for await (const line of lines) {
    result.lines += 1;
    for (const pattern of scanLine(line, rules)) result.findings.push({ line: result.lines, pattern });
  }
  return result;
}

/** KEY=value lines in the systemd EnvironmentFile style. Surrounding quotes are dropped, comments and blanks skipped. */
export function parseEnvFile(text: string): EnvValue[] {
  const out: EnvValue[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (match === null) continue;
    let value = match[2]!.trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0]!)) value = value.slice(1, -1);
    if (value !== '') out.push({ name: match[1]!, value });
  }
  return out;
}

/** The variables worth scanning for: secret-looking names by default, every long value with `all`. */
export function selectEnvValues(values: readonly EnvValue[], all: boolean): EnvValue[] {
  return values.filter(({ name, value }) => value.length >= MIN_ENV_VALUE_LENGTH && (all || SECRET_NAME.test(name)));
}

export function parsePhrases(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface CliOptions {
  files: string[];
  envFile: string | null;
  envAll: boolean;
  phrases: string[];
  base64Min: number | null;
}

export function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = { files: [], envFile: null, envAll: false, phrases: [], base64Min: DEFAULT_BASE64_MIN };
  const value = (index: number, flag: string): string => {
    const next = argv[index + 1];
    if (next === undefined) throw new UsageError(`${flag} needs a value`);
    return next;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    switch (arg) {
      case '--env-file':
        options.envFile = value(index, arg);
        index += 1;
        break;
      case '--env-all':
        options.envAll = true;
        break;
      case '--phrase':
        options.phrases.push(value(index, arg));
        index += 1;
        break;
      case '--phrases-file':
        try {
          options.phrases.push(...parsePhrases(readFileSync(value(index, arg), 'utf8')));
        } catch (error) {
          if (error instanceof UsageError) throw error;
          throw new UsageError(`cannot read the phrases file ${argv[index + 1]}`);
        }
        index += 1;
        break;
      case '--base64-min': {
        const min = Number(value(index, arg));
        if (!Number.isInteger(min) || min < 16) throw new UsageError('--base64-min needs an integer of at least 16');
        options.base64Min = min;
        index += 1;
        break;
      }
      case '--no-base64':
        options.base64Min = null;
        break;
      case '-':
        options.files.push('-');
        break;
      default:
        if (arg.startsWith('--')) throw new UsageError(`unknown option: ${arg}`);
        options.files.push(arg);
    }
  }
  if (options.files.length === 0) options.files.push('-');
  for (const phrase of options.phrases) {
    if (normalize(phrase).length < MIN_PHRASE_LENGTH) {
      throw new UsageError(`a phrase must be at least ${MIN_PHRASE_LENGTH} characters, shorter ones match ordinary log text`);
    }
  }
  return options;
}

export function buildRules(options: CliOptions): { rules: ScanRules; coverage: string } {
  let envValues: EnvValue[] = [];
  let envVars = 0;
  if (options.envFile !== null) {
    let text: string;
    try {
      text = readFileSync(options.envFile, 'utf8');
    } catch {
      throw new UsageError(`cannot read the env file ${options.envFile}`);
    }
    const all = parseEnvFile(text);
    envVars = all.length;
    envValues = selectEnvValues(all, options.envAll);
  }
  const rules: ScanRules = {
    shapes: SECRET_SHAPES,
    envValues,
    phrases: options.phrases.map((text, position) => ({ index: position + 1, text })),
    base64Min: options.base64Min,
  };
  const parts = [`${SECRET_SHAPES.length} secret shapes`];
  if (options.envFile !== null) {
    parts.push(
      `${envValues.length} of ${envVars} env values (${envValues.map((entry) => entry.name).join(', ') || 'none selected'})`,
    );
  }
  parts.push(`${rules.phrases.length} phrase(s)`);
  parts.push(options.base64Min === null ? 'base64 check off' : `base64 runs of ${options.base64Min}+ characters`);
  return { rules, coverage: parts.join(', ') };
}

export interface CliIo {
  stdin: Readable;
  write: (line: string) => void;
}

function linesOf(input: Readable): AsyncIterable<string> {
  return createInterface({ input, crlfDelay: Infinity });
}

/** Runs the scan and returns the exit code. */
export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  let options: CliOptions;
  let built: { rules: ScanRules; coverage: string };
  try {
    options = parseArgs(argv);
    built = buildRules(options);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.write(`scan-logs: ${error.message}`);
    io.write('usage: node scripts/scan-logs.ts [file ...] [--env-file F [--env-all]] [--phrase TEXT]... [--phrases-file F] [--base64-min N | --no-base64]');
    return 2;
  }

  let total = 0;
  let findingCount = 0;
  for (const file of options.files) {
    let input: Readable;
    if (file === '-') {
      input = io.stdin;
    } else {
      // An unreadable file must not be mistaken for a clean log.
      try {
        accessSync(file, constants.R_OK);
        if (!statSync(file).isFile()) throw new Error('not a file');
      } catch {
        io.write(`scan-logs: cannot read ${file}`);
        return 2;
      }
      input = createReadStream(file);
    }
    const result = await scanLines(linesOf(input), built.rules);
    total += result.lines;
    findingCount += result.findings.length;
    const label = options.files.length > 1 ? `${file === '-' ? 'stdin' : file}:` : '';
    for (const finding of result.findings.slice(0, MAX_REPORTED)) io.write(`${label}line ${finding.line}: ${finding.pattern}`);
    if (result.findings.length > MAX_REPORTED) io.write(`... ${result.findings.length - MAX_REPORTED} more findings not listed`);
  }

  io.write(`checked: ${built.coverage}`);
  if (total === 0) {
    io.write('scan-logs: no input lines. An empty log proves nothing: check the command that produces it (for example journalctl -u agsemo -o cat).');
    return 2;
  }
  if (findingCount > 0) {
    io.write(`FAIL: ${findingCount} finding(s) in ${total} line(s). Matched text is not printed; open the line numbers in the source log.`);
    return 1;
  }
  io.write(`PASS: ${total} line(s) scanned, no findings.`);
  return 0;
}

if (import.meta.main && !printHelpIfAsked(process.argv.slice(2), import.meta.url)) {
  main(process.argv.slice(2), { stdin: process.stdin, write: (line) => process.stdout.write(`${line}\n`) }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 2;
    },
  );
}
