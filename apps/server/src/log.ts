import type { Clock, LogFields, Logger } from '../../../src/agsemo/core/ports.ts';
import type { LogLevel } from './config.ts';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Credentials and one-time values: redacted whatever the value is. */
const SECRET_KEY = /token|secret|password|passwd|apikey|api_key|authorization|cookie|nonce|credential|pairingcode|bearer/i;

/**
 * Keys that carry user content: message and reply text, transcripts, audio, prompts, intents,
 * JSON payloads and snapshots, evidence, titles, summaries and display names. Matched as substrings so
 * `replyText`, `payloadJson` or `userIntent` are covered. Counts and flags under such a key stay visible.
 */
const CONTENT_KEY =
  /text|body|message|caption|content|summary|title|reply|transcript|audio|prompt|intent|question|payload|snapshot|evidence|json|label|displayname|display_name|username|firstname|^data$/i;

const TELEGRAM_TOKEN = /\d{5,20}:[A-Za-z0-9_-]{20,}/g;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const PROVIDER_KEY = /\b(?:ntn|secret|sk|pk|rk)[_-][A-Za-z0-9_-]{16,}/g;
const MAX_STRING = 300;
const MAX_DEPTH = 5;

function scrubString(value: string): string {
  const cleaned = value
    .replace(TELEGRAM_TOKEN, '[redacted]')
    .replace(BEARER, 'Bearer [redacted]')
    .replace(PROVIDER_KEY, '[redacted]');
  return cleaned.length > MAX_STRING ? `${cleaned.slice(0, MAX_STRING)}...` : cleaned;
}

/** Returns a copy that is safe to log: sensitive keys replaced, tokens scrubbed, size bounded. */
export function redact(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'invalid-date' : value.toISOString();
  if (value instanceof Error) return { name: value.name, message: scrubString(value.message) };
  if (value instanceof Uint8Array) return `[${value.byteLength} bytes]`;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const scalar = typeof item === 'number' || typeof item === 'boolean' || item === null || item === undefined;
      const hidden = SECRET_KEY.test(key) || (CONTENT_KEY.test(key) && !scalar);
      out[key] = hidden ? '[redacted]' : redact(item, depth + 1);
    }
    return out;
  }
  return `[${typeof value}]`;
}

export interface LoggerOptions {
  level: LogLevel;
  clock: Clock;
  /** Receives one JSON line per entry. Defaults to stdout. */
  write?: (line: string) => void;
}

export function createLogger(options: LoggerOptions): Logger {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const min = LEVELS[options.level];
  const emit = (level: LogLevel, event: string, fields?: LogFields) => {
    if (LEVELS[level] < min) return;
    const entry = { time: options.clock.now().toISOString(), level, event, ...(redact(fields ?? {}) as object) };
    write(JSON.stringify(entry));
  };
  return {
    debug: (event, fields) => emit('debug', event, fields),
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
