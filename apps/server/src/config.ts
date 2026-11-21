import { PROPOSAL_TTL_MS } from '../../../contracts/agsemo.types.ts';
import { isSafeApiBaseUrl } from '../../../src/adapters/notion/base-url.ts';

// Environment parsing. Every variable is documented in .env.example.
// Secrets live only in this object and must never be logged or returned over HTTP.

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type TelegramMode = 'off' | 'webhook' | 'polling';
export type PlannerProviderName = 'none' | 'anthropic' | 'openrouter';

export interface Config {
  http: {
    host: string;
    port: number;
    publicApiBase: string | null;
    /** True behind exactly one reverse proxy that appends the client address to X-Forwarded-For. */
    trustProxy: boolean;
    allowedOrigins: string[];
    bodyLimitBytes: number;
    audioBodyLimitBytes: number;
  };
  databasePath: string;
  logLevel: LogLevel;
  defaultTimezone: string;
  proposalTtlSeconds: number;
  demoWrites: { dailyLimit: number; principalDailyLimit: number };
  pairingCodeTtlSeconds: number;
  pairingMaxAttempts: number;
  sessionTtlSeconds: number;
  retention: {
    textHours: number;
    audioMinutes: number;
    receiptDays: number;
    intervalMs: number;
  };
  workerPollMs: number;
  telegram: {
    mode: TelegramMode;
    botToken: string | null;
    /** Numeric prefix of the bot token, a decimal string. */
    botId: string | null;
    botUsername: string | null;
    apiBaseUrl: string;
    webhookSecret: string | null;
    allowedChatId: string | null;
    allowedThreadId: string | null;
    /** Telegram user ids (decimal strings) that may take over the allowed chat binding when they pair. Required whenever Telegram is on and an allowed chat is set. */
    ownerUserIds: string[];
  };
  notion: {
    token: string | null;
    apiBaseUrl: string;
    apiVersion: string;
    dataSourceId: string | null;
    project: string | null;
  };
  planner: {
    provider: PlannerProviderName;
    apiKey: string | null;
    apiBaseUrl: string | null;
    /** Null means the provider's default: claude-opus-5-5 for anthropic. OpenRouter has no default. */
    model: string | null;
    /** Overall budget of one draft, the corrective call and the backup included, in milliseconds. */
    timeoutMs: number;
    /** AI turns one principal may use per UTC day. */
    dailyTurns: number;
    /** Used only when the primary fails with a transient or availability error. */
    backup: {
      provider: PlannerProviderName;
      apiKey: string | null;
      apiBaseUrl: string | null;
      model: string | null;
    };
  };
  stt: {
    apiKey: string | null;
    apiBaseUrl: string | null;
    model: string | null;
    /** Overall budget of one transcription, in milliseconds. */
    timeoutMs: number;
  };
}

export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`Invalid configuration:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

type Env = Record<string, string | undefined>;

class Reader {
  readonly problems: string[] = [];
  private readonly env: Env;

  constructor(env: Env) {
    this.env = env;
  }

  str(name: string): string | null {
    const value = this.env[name]?.trim();
    return value ? value : null;
  }

  text(name: string, fallback: string): string {
    return this.str(name) ?? fallback;
  }

  int(name: string, fallback: number, min: number, max: number): number {
    const raw = this.str(name);
    if (raw === null) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
      this.problems.push(`${name} must be an integer between ${min} and ${max}`);
      return fallback;
    }
    return value;
  }

  oneOf<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
    const raw = this.str(name);
    if (raw === null) return fallback;
    if (!(allowed as readonly string[]).includes(raw)) {
      this.problems.push(`${name} must be one of: ${allowed.join(', ')}`);
      return fallback;
    }
    return raw as T;
  }

  /** A decimal Telegram id: chats may be negative, topic ids are positive. No leading zeros. */
  telegramId(name: string, kind: 'chat' | 'topic'): string | null {
    const raw = this.str(name);
    if (raw === null) return null;
    const pattern = kind === 'chat' ? /^-?[1-9]\d{0,19}$/ : /^[1-9]\d{0,19}$/;
    if (!pattern.test(raw)) {
      this.problems.push(`${name} must be a decimal Telegram ${kind === 'chat' ? 'chat' : 'topic'} id without leading zeros`);
      return null;
    }
    return raw;
  }

  /** A comma-separated list of positive decimal Telegram user ids. */
  userIdList(name: string): string[] {
    const raw = this.str(name);
    if (raw === null) return [];
    const ids: string[] = [];
    for (const part of raw.split(',')) {
      const candidate = part.trim();
      if (!candidate) continue;
      if (!/^[1-9]\d{0,19}$/.test(candidate)) {
        this.problems.push(`${name} must be a comma-separated list of decimal Telegram user ids`);
        return [];
      }
      if (!ids.includes(candidate)) ids.push(candidate);
    }
    return ids;
  }

  bool(name: string, fallback: boolean): boolean {
    const raw = this.str(name)?.toLowerCase();
    if (raw === undefined) return fallback;
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    this.problems.push(`${name} must be true or false`);
    return fallback;
  }

  url(name: string, fallback: string | null): string | null {
    const raw = this.str(name);
    if (raw === null) return fallback;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('protocol');
      return raw.replace(/\/+$/, '');
    } catch {
      this.problems.push(`${name} must be an http(s) URL`);
      return fallback;
    }
  }

  /** Like url(), but for endpoints that receive a secret: https, or plain http on a loopback host only. */
  secureUrl(name: string, fallback: string | null): string | null {
    const value = this.url(name, fallback);
    if (value === null || value === fallback) return value;
    if (!isSafeApiBaseUrl(value)) {
      this.problems.push(`${name} must use https, or http only for localhost, 127.0.0.1 or [::1]`);
      return fallback;
    }
    return value;
  }

  timezone(name: string, fallback: string): string {
    const raw = this.str(name);
    if (raw === null) return fallback;
    try {
      new Intl.DateTimeFormat('en', { timeZone: raw });
      return raw;
    } catch {
      this.problems.push(`${name} must be an IANA timezone`);
      return fallback;
    }
  }

  origins(name: string): string[] {
    const raw = this.str(name);
    if (raw === null) return [];
    const origins: string[] = [];
    for (const part of raw.split(',')) {
      const candidate = part.trim();
      if (!candidate) continue;
      let origin: string | null = null;
      try {
        const url = new URL(candidate);
        if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin === candidate) origin = candidate;
      } catch {
        // reported below
      }
      if (origin === null) {
        this.problems.push(`${name} entries must be exact origins such as https://app.example.com, with no path or wildcard`);
      } else {
        origins.push(origin);
      }
    }
    return origins;
  }
}

export function loadConfig(env: Env = process.env): Config {
  const r = new Reader(env);

  const telegramMode = r.oneOf('TELEGRAM_MODE', ['off', 'webhook', 'polling'] as const, 'off');
  const botToken = r.str('TELEGRAM_BOT_TOKEN');
  const webhookSecret = r.str('TELEGRAM_WEBHOOK_SECRET');
  const botId = botToken === null ? null : (/^(\d{1,20}):/.exec(botToken)?.[1] ?? null);
  if (botToken !== null && botId === null) r.problems.push('TELEGRAM_BOT_TOKEN must look like <numeric bot id>:<secret>');
  if (telegramMode !== 'off' && botToken === null) r.problems.push('TELEGRAM_BOT_TOKEN is required when TELEGRAM_MODE is not off');
  if (telegramMode === 'webhook' && webhookSecret === null) {
    r.problems.push('TELEGRAM_WEBHOOK_SECRET is required when TELEGRAM_MODE is webhook');
  }
  if (webhookSecret !== null && !/^[A-Za-z0-9_-]{1,256}$/.test(webhookSecret)) {
    r.problems.push('TELEGRAM_WEBHOOK_SECRET may contain only A-Z, a-z, 0-9, _ and -');
  }

  const allowedChat = r.telegramId('TELEGRAM_ALLOWED_CHAT_ID', 'chat');
  const ownerUserIds = r.userIdList('TELEGRAM_OWNER_USER_IDS');
  if (telegramMode !== 'off' && allowedChat !== null && ownerUserIds.length === 0) {
    r.problems.push('TELEGRAM_OWNER_USER_IDS is required when TELEGRAM_MODE is not off and TELEGRAM_ALLOWED_CHAT_ID is set');
  }

  const notionToken = r.str('NOTION_TOKEN');
  const notionDataSource = r.str('NOTION_DATA_SOURCE_ID');
  if (notionToken !== null && notionDataSource === null) {
    r.problems.push('NOTION_DATA_SOURCE_ID is required when NOTION_TOKEN is set');
  }

  const plannerProvider = r.oneOf('PLANNER_PROVIDER', ['none', 'anthropic', 'openrouter'] as const, 'none');
  const plannerKey = r.str('PLANNER_API_KEY');
  const plannerModel = r.str('PLANNER_MODEL');
  if (plannerProvider !== 'none' && plannerKey === null) {
    r.problems.push('PLANNER_API_KEY is required when PLANNER_PROVIDER is not none');
  }
  if (plannerProvider === 'openrouter' && plannerModel === null) {
    r.problems.push('PLANNER_MODEL is required when PLANNER_PROVIDER is openrouter');
  }
  const backupProvider = r.oneOf('PLANNER_BACKUP_PROVIDER', ['none', 'anthropic', 'openrouter'] as const, 'none');
  const backupKey = r.str('PLANNER_BACKUP_API_KEY');
  const backupModel = r.str('PLANNER_BACKUP_MODEL');
  if (backupProvider !== 'none') {
    if (plannerProvider === 'none') r.problems.push('PLANNER_BACKUP_PROVIDER needs PLANNER_PROVIDER: a backup without a primary is never used');
    if (backupKey === null) r.problems.push('PLANNER_BACKUP_API_KEY is required when PLANNER_BACKUP_PROVIDER is not none');
    if (backupProvider === 'openrouter' && backupModel === null) {
      r.problems.push('PLANNER_BACKUP_MODEL is required when PLANNER_BACKUP_PROVIDER is openrouter');
    }
  }
  const sttModel = r.str('STT_MODEL');
  const sttKey = r.str('STT_API_KEY');
  const sttBase = r.secureUrl('STT_API_BASE_URL', null);
  if (sttModel !== null && sttBase === null && sttKey === null) {
    r.problems.push('STT_API_KEY is required when STT_MODEL is set and STT_API_BASE_URL is empty (the hosted API needs a key)');
  }

  const config: Config = {
    http: {
      host: r.text('HOST', '127.0.0.1'),
      port: r.int('PORT', 8787, 0, 65535),
      publicApiBase: r.url('PUBLIC_API_BASE', null),
      trustProxy: r.bool('TRUST_PROXY', false),
      allowedOrigins: r.origins('ALLOWLISTED_ORIGINS'),
      bodyLimitBytes: r.int('BODY_LIMIT_BYTES', 65_536, 1024, 10_000_000),
      audioBodyLimitBytes: r.int('AUDIO_BODY_LIMIT_BYTES', 1_000_000, 1024, 20_000_000),
    },
    databasePath: r.text('DATABASE_PATH', './data/agsemo.db'),
    logLevel: r.oneOf('LOG_LEVEL', ['debug', 'info', 'warn', 'error'] as const, 'info'),
    defaultTimezone: r.timezone('DEFAULT_TIMEZONE', 'UTC'),
    proposalTtlSeconds: r.int('PROPOSAL_TTL_SECONDS', PROPOSAL_TTL_MS / 1000, 5, PROPOSAL_TTL_MS / 1000),
    demoWrites: {
      dailyLimit: r.int('DEMO_DAILY_WRITE_LIMIT', 0, 0, 100_000),
      principalDailyLimit: r.int('DEMO_PRINCIPAL_DAILY_WRITE_LIMIT', 0, 0, 100_000),
    },
    pairingCodeTtlSeconds: r.int('PAIRING_CODE_TTL_SECONDS', 300, 30, 3600),
    pairingMaxAttempts: r.int('PAIRING_MAX_ATTEMPTS', 5, 1, 100),
    sessionTtlSeconds: r.int('SESSION_TTL_SECONDS', 86_400, 60, 604_800),
    retention: {
      textHours: r.int('RETENTION_TEXT_HOURS', 24, 1, 720),
      audioMinutes: r.int('RETENTION_AUDIO_MINUTES', 60, 1, 60),
      receiptDays: r.int('RETENTION_RECEIPT_DAYS', 7, 1, 90),
      intervalMs: r.int('RETENTION_INTERVAL_MS', 300_000, 1000, 86_400_000),
    },
    workerPollMs: r.int('WORKER_POLL_MS', 500, 10, 60_000),
    telegram: {
      mode: telegramMode,
      botToken,
      botId,
      botUsername: r.str('TELEGRAM_BOT_USERNAME')?.replace(/^@/, '') ?? null,
      apiBaseUrl: r.secureUrl('TELEGRAM_API_BASE_URL', 'https://api.telegram.org')!,
      webhookSecret,
      allowedChatId: allowedChat,
      allowedThreadId: r.telegramId('TELEGRAM_ALLOWED_THREAD_ID', 'topic'),
      ownerUserIds,
    },
    notion: {
      token: notionToken,
      apiBaseUrl: r.secureUrl('NOTION_API_BASE_URL', 'https://api.notion.com')!,
      apiVersion: r.text('NOTION_API_VERSION', '2025-09-03'),
      dataSourceId: notionDataSource,
      project: r.str('NOTION_PROJECT'),
    },
    planner: {
      provider: plannerProvider,
      apiKey: plannerKey,
      apiBaseUrl: r.secureUrl('PLANNER_API_BASE_URL', null),
      model: plannerModel,
      timeoutMs: r.int('PLANNER_TIMEOUT_MS', 25_000, 2000, 120_000),
      dailyTurns: r.int('PLANNER_DAILY_TURNS', 30, 1, 500),
      backup: {
        provider: backupProvider,
        apiKey: backupKey,
        apiBaseUrl: r.secureUrl('PLANNER_BACKUP_API_BASE_URL', null),
        model: backupModel,
      },
    },
    stt: {
      apiKey: sttKey,
      apiBaseUrl: sttBase,
      model: sttModel,
      timeoutMs: r.int('STT_TIMEOUT_MS', 12_000, 1000, 60_000),
    },
  };

  if (r.problems.length > 0) throw new ConfigError(r.problems);
  return config;
}
