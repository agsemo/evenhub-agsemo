// getUpdates long polling for local development. It never runs together with a webhook: before the
// first poll it asks getWebhookInfo and refuses to start when a webhook URL is set.

import type { TelegramUpdate } from '../../../contracts/api.types.ts';
import type { Logger } from '../../agsemo/core/ports.ts';
import { createBotApiClient } from './client.ts';
import type { BotApiClient, BotApiOptions } from './client.ts';
import { parseUpdate } from './updates.ts';

export type TelegramPollerStatus = 'stopped' | 'starting' | 'running' | 'blocked';

export interface TelegramPoller {
  start(): void;
  /** 'blocked' means a webhook is registered for the bot, so nothing is polled until it is removed. */
  status(): TelegramPollerStatus;
  /** Stops polling, waits for an update that is being handled, and resolves when the loop has ended. */
  stop(): Promise<void>;
}

export interface TelegramPollerOptions extends BotApiOptions {
  /** Called once per update, in order. Throwing stops offset advancement for that update. */
  onUpdate(update: TelegramUpdate): Promise<void>;
  logger: Logger;
  /** Long polling timeout passed to getUpdates. Default 25. */
  pollTimeoutSeconds?: number;
  /** Updates fetched per call, 1 to 100. Default 100. */
  limit?: number;
  /** First and largest wait after a failed call, in milliseconds. */
  backoffMs?: { initial: number; max: number };
  /**
   * After this many failures on the same update it is skipped, so one poison update cannot block the queue.
   * Default 20, which with the default backoff is several minutes of retrying.
   */
  maxAttemptsPerUpdate?: number;
  /** Called with an update that is being skipped, before the offset moves past it. Errors are logged and ignored. */
  onSkip?(update: TelegramUpdate): void | Promise<void>;
  /** While a webhook is set, how long to wait before looking again. Default 60000. */
  webhookRecheckMs?: number;
}

/** Update types the bot asks Telegram for. getUpdates remembers the last setting, so it is always sent. */
export const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query', 'my_chat_member'] as const;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export function createTelegramPoller(options: TelegramPollerOptions): TelegramPoller {
  const pollTimeout = options.pollTimeoutSeconds ?? 25;
  const limit = Math.min(100, Math.max(1, options.limit ?? 100));
  const backoff = options.backoffMs ?? { initial: 1000, max: 30_000 };
  const maxAttempts = options.maxAttemptsPerUpdate ?? 20;
  const api: BotApiClient = createBotApiClient({ ...options, timeoutMs: options.timeoutMs ?? (pollTimeout + 15) * 1000 });
  const logger = options.logger;

  const recheckMs = options.webhookRecheckMs ?? 60_000;
  let status: TelegramPollerStatus = 'stopped';
  let controller: AbortController | null = null;
  let running: Promise<void> | null = null;

  async function run(signal: AbortSignal): Promise<void> {
    // A webhook and getUpdates are mutually exclusive. Never delete a webhook from here. While one is
    // set the poller stays blocked, says so in the log on every check, and starts once it is gone.
    for (;;) {
      const info = await api.call('getWebhookInfo', {}, { signal, timeoutMs: 15_000 });
      if (signal.aborted) return;
      if (info.kind === 'ok' && typeof info.result === 'object' && info.result !== null) {
        const url = (info.result as { url?: unknown }).url;
        if (typeof url === 'string' && url !== '') {
          status = 'blocked';
          logger.error('telegram.poller_blocked', { reason: 'webhook_is_set' });
          await sleep(recheckMs, signal);
          if (signal.aborted) return;
          continue;
        }
      } else {
        logger.warn('telegram.poller_webhook_check_failed', { outcome: info.kind });
      }
      break;
    }
    status = 'running';

    let offset: number | undefined;
    let delay = backoff.initial;
    let failing = null as { updateId: number; attempts: number } | null;

    while (!signal.aborted) {
      const params: Record<string, unknown> = {
        timeout: pollTimeout,
        limit,
        allowed_updates: [...ALLOWED_UPDATES],
      };
      if (offset !== undefined) params.offset = offset;
      const outcome = await api.call('getUpdates', params, { signal });
      if (signal.aborted) return;

      if (outcome.kind !== 'ok' || !Array.isArray(outcome.result)) {
        let wait = delay;
        if (outcome.kind === 'error') {
          if (outcome.status === 429 && outcome.retryAfter !== null) wait = Math.min(outcome.retryAfter * 1000, 60_000);
          logger.error('telegram.poll_failed', { status: outcome.status, conflict: outcome.status === 409 });
        } else {
          logger.warn('telegram.poll_failed', { outcome: outcome.kind });
        }
        await sleep(wait, signal);
        delay = Math.min(delay * 2, backoff.max);
        continue;
      }
      delay = backoff.initial;

      for (const raw of outcome.result) {
        if (signal.aborted) return;
        const update = parseUpdate(raw);
        if (update === null) {
          // Cannot even be identified: nothing to dedupe on, so it is skipped. Its id, if any, advances the offset.
          const id = (raw as { update_id?: unknown } | null)?.update_id;
          if (typeof id === 'number' && Number.isSafeInteger(id)) offset = id + 1;
          logger.warn('telegram.update_malformed', {});
          continue;
        }
        try {
          await options.onUpdate(update);
          offset = update.update_id + 1;
          failing = null;
        } catch (error) {
          const attempts: number = failing !== null && failing.updateId === update.update_id ? failing.attempts + 1 : 1;
          failing = { updateId: update.update_id, attempts };
          logger.error('telegram.update_failed', { updateId: update.update_id, attempts, error });
          if (attempts >= maxAttempts) {
            logger.error('telegram.update_skipped', { updateId: update.update_id });
            try {
              await options.onSkip?.(update);
            } catch (skipError) {
              logger.error('telegram.update_skip_record_failed', { updateId: update.update_id, error: skipError });
            }
            offset = update.update_id + 1;
            failing = null;
            continue;
          }
          // Offset stays on this update: Telegram delivers it again on the next call.
          await sleep(delay, signal);
          delay = Math.min(delay * 2, backoff.max);
          break;
        }
      }
    }
  }

  return {
    status: () => status,
    start() {
      if (running !== null) return;
      controller = new AbortController();
      const signal = controller.signal;
      status = 'starting';
      running = run(signal)
        .catch((error: unknown) => {
          logger.error('telegram.poller_crashed', { error });
        })
        .finally(() => {
          status = 'stopped';
        });
    },
    async stop() {
      controller?.abort();
      const current = running;
      running = null;
      controller = null;
      await current;
    },
  };
}
