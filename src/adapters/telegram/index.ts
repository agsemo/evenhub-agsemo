import type { TelegramUpdate } from '../../../contracts/api.types.ts';
import { notImplemented } from '../../agsemo/core/errors.ts';
import type { Logger, TelegramReplier } from '../../agsemo/core/ports.ts';

export interface TelegramClientOptions {
  botToken: string;
  /** Bot API base URL. Tests point this at a local fake. */
  apiBaseUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** sendMessage with chat id, optional topic id and reply parameters. Plain text, no parse mode. */
export function createTelegramReplier(_options: TelegramClientOptions): TelegramReplier {
  throw notImplemented('Telegram adapter');
}

export interface TelegramPoller {
  start(): void;
  /** Stops after the in-flight getUpdates call finishes. */
  stop(): Promise<void>;
}

export interface TelegramPollerOptions extends TelegramClientOptions {
  /** Called once per update, in order. Throwing stops offset advancement for that update. */
  onUpdate(update: TelegramUpdate): Promise<void>;
  logger: Logger;
  pollTimeoutSeconds?: number;
}

/** Local development only: getUpdates long polling, never together with a webhook. */
export function createTelegramPoller(_options: TelegramPollerOptions): TelegramPoller {
  throw notImplemented('Telegram poller');
}
