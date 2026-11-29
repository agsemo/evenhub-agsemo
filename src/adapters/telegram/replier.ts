// TelegramReplier on the Bot API.
//
// Outcome mapping for sendMessage (a step is attempted once, never retried here):
//   200 ok with message_id          SUCCEEDED, providerRef is the message id
//   400/401/403/404/other 4xx       FAILED, deterministic: Telegram refused the request
//   429                             FAILED, flood control: the message was not sent
//   5xx, timeout, network error,
//   malformed 200 response          UNKNOWN: the request was sent and may have been delivered
// A request that fails local checks (not the allowed chat, malformed ids, bad text) is FAILED before
// any network call.

import type {
  AdapterResult,
  Logger,
  TelegramPrivateMessage,
  TelegramReplier,
  TelegramReplyRequest,
} from '../../agsemo/core/ports.ts';
import { createBotApiClient } from './client.ts';
import type { BotApiClient, BotApiOptions, BotApiOutcome } from './client.ts';

export interface TelegramClientOptions extends BotApiOptions {
  /** The only group the reply adapter may send to. Without it every group reply is refused. */
  allowedChatId?: string | null;
  /** When set, replies must target this topic of the allowed group. */
  allowedThreadId?: string | null;
  logger?: Logger;
}

export const TELEGRAM_ERROR = {
  TARGET_NOT_ALLOWED: 'TELEGRAM_TARGET_NOT_ALLOWED',
  INVALID_REQUEST: 'TELEGRAM_INVALID_REQUEST',
  BAD_REQUEST: 'TELEGRAM_BAD_REQUEST',
  UNAUTHORIZED: 'TELEGRAM_UNAUTHORIZED',
  FORBIDDEN: 'TELEGRAM_FORBIDDEN',
  NOT_FOUND: 'TELEGRAM_NOT_FOUND',
  REJECTED: 'TELEGRAM_REJECTED',
  RATE_LIMITED: 'TELEGRAM_RATE_LIMITED',
  SERVER_ERROR: 'TELEGRAM_SERVER_ERROR',
  TIMEOUT: 'TELEGRAM_TIMEOUT',
  NETWORK_ERROR: 'TELEGRAM_NETWORK_ERROR',
  BAD_RESPONSE: 'TELEGRAM_BAD_RESPONSE',
} as const;

const GROUP_CHAT_ID = /^-[1-9][0-9]{0,15}$/;
const PRIVATE_CHAT_ID = /^[1-9][0-9]{0,15}$/;
const MESSAGE_ID = /^[1-9][0-9]{0,15}$/;
export const MAX_TEXT_LENGTH = 4096;

function failed(errorCode: string): AdapterResult {
  return { status: 'FAILED', providerRef: null, errorCode };
}

function safeNumber(id: string): number {
  const value = Number(id);
  if (!Number.isSafeInteger(value)) throw new RangeError('id exceeds 52 bits');
  return value;
}

function errorCodeForStatus(status: number): string {
  switch (status) {
    case 400:
      return TELEGRAM_ERROR.BAD_REQUEST;
    case 401:
      return TELEGRAM_ERROR.UNAUTHORIZED;
    case 403:
      return TELEGRAM_ERROR.FORBIDDEN;
    case 404:
      return TELEGRAM_ERROR.NOT_FOUND;
    default:
      return TELEGRAM_ERROR.REJECTED;
  }
}

/** Maps the outcome of a call that sends a message or answers a callback to an AdapterResult. */
export function mapSendOutcome(outcome: BotApiOutcome, providerRef: (result: unknown) => string | null): AdapterResult {
  switch (outcome.kind) {
    case 'ok': {
      const ref = providerRef(outcome.result);
      return ref === null
        ? { status: 'UNKNOWN', providerRef: null, errorCode: TELEGRAM_ERROR.BAD_RESPONSE }
        : { status: 'SUCCEEDED', providerRef: ref, errorCode: null };
    }
    case 'error':
      if (outcome.status === 429) return failed(TELEGRAM_ERROR.RATE_LIMITED);
      if (outcome.status >= 500) return { status: 'UNKNOWN', providerRef: null, errorCode: TELEGRAM_ERROR.SERVER_ERROR };
      return failed(errorCodeForStatus(outcome.status));
    case 'uncertain': {
      const errorCode =
        outcome.reason === 'timeout'
          ? TELEGRAM_ERROR.TIMEOUT
          : outcome.reason === 'network'
            ? TELEGRAM_ERROR.NETWORK_ERROR
            : TELEGRAM_ERROR.BAD_RESPONSE;
      return { status: 'UNKNOWN', providerRef: null, errorCode };
    }
  }
}

function messageIdOf(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const id = (result as { message_id?: unknown }).message_id;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

function checkText(text: unknown): text is string {
  return typeof text === 'string' && text.length >= 1 && text.length <= MAX_TEXT_LENGTH && text.trim().length > 0;
}

export interface TelegramBot extends TelegramReplier {
  /** The low-level client, shared with the poller. */
  readonly api: BotApiClient;
}

/**
 * sendMessage with chat id, optional topic id and reply parameters. Plain text: no parse mode, no
 * entities. The text is sent exactly as given; link previews are switched off so it stays the only content.
 */
export function createTelegramReplier(options: TelegramClientOptions): TelegramBot {
  const api = createBotApiClient(options);
  const logger = options.logger;
  const allowedChatId = options.allowedChatId ?? null;
  const allowedThreadId = options.allowedThreadId ?? null;

  const logOutcome = (event: string, outcome: BotApiOutcome) => {
    if (outcome.kind === 'ok') return;
    logger?.warn(event, {
      outcome: outcome.kind,
      status: outcome.status,
      reason: outcome.kind === 'uncertain' ? outcome.reason : undefined,
      retryAfter: outcome.kind === 'error' ? outcome.retryAfter : undefined,
    });
  };

  return {
    api,

    async sendReply(request: TelegramReplyRequest): Promise<AdapterResult> {
      if (allowedChatId === null || request.chatId !== allowedChatId) {
        logger?.warn('telegram.reply_refused', { reason: 'chat_not_allowed' });
        return failed(TELEGRAM_ERROR.TARGET_NOT_ALLOWED);
      }
      if (allowedThreadId !== null && request.threadId !== allowedThreadId) {
        logger?.warn('telegram.reply_refused', { reason: 'thread_not_allowed' });
        return failed(TELEGRAM_ERROR.TARGET_NOT_ALLOWED);
      }
      if (
        !GROUP_CHAT_ID.test(request.chatId) ||
        (request.threadId !== null && !MESSAGE_ID.test(request.threadId)) ||
        (request.replyToMessageId !== null && !MESSAGE_ID.test(request.replyToMessageId)) ||
        !checkText(request.text)
      ) {
        return failed(TELEGRAM_ERROR.INVALID_REQUEST);
      }

      const params: Record<string, unknown> = {
        chat_id: safeNumber(request.chatId),
        text: request.text,
        link_preview_options: { is_disabled: true },
      };
      if (request.threadId !== null) params.message_thread_id = safeNumber(request.threadId);
      if (request.replyToMessageId !== null) {
        // A deleted source must fail instead of turning the reviewed reply into a standalone message.
        params.reply_parameters = { message_id: safeNumber(request.replyToMessageId), allow_sending_without_reply: false };
      }
      const outcome = await api.call('sendMessage', params);
      logOutcome('telegram.send_reply', outcome);
      return mapSendOutcome(outcome, messageIdOf);
    },

    async sendPrivateMessage(message: TelegramPrivateMessage): Promise<AdapterResult> {
      if (!PRIVATE_CHAT_ID.test(message.chatId) || !checkText(message.text)) return failed(TELEGRAM_ERROR.INVALID_REQUEST);
      const params: Record<string, unknown> = {
        chat_id: safeNumber(message.chatId),
        text: message.text,
        link_preview_options: { is_disabled: true },
      };
      if (message.inlineButtons !== undefined) {
        const rows = message.inlineButtons;
        const valid =
          rows.length > 0 &&
          rows.length <= 8 &&
          rows.every(
            (row) =>
              row.length > 0 &&
              row.length <= 8 &&
              row.every(
                (button) =>
                  button.text.length >= 1 &&
                  button.text.length <= 64 &&
                  Buffer.byteLength(button.callbackData) >= 1 &&
                  Buffer.byteLength(button.callbackData) <= 64,
              ),
          );
        if (!valid) return failed(TELEGRAM_ERROR.INVALID_REQUEST);
        params.reply_markup = {
          inline_keyboard: rows.map((row) => row.map((button) => ({ text: button.text, callback_data: button.callbackData }))),
        };
      }
      const outcome = await api.call('sendMessage', params);
      logOutcome('telegram.send_private', outcome);
      return mapSendOutcome(outcome, messageIdOf);
    },

    async answerCallbackQuery(request: { callbackQueryId: string; text?: string }): Promise<AdapterResult> {
      if (request.callbackQueryId.length < 1 || request.callbackQueryId.length > 256) return failed(TELEGRAM_ERROR.INVALID_REQUEST);
      if (request.text !== undefined && request.text.length > 200) return failed(TELEGRAM_ERROR.INVALID_REQUEST);
      const params: Record<string, unknown> = { callback_query_id: request.callbackQueryId };
      if (request.text !== undefined) params.text = request.text;
      const outcome = await api.call('answerCallbackQuery', params);
      logOutcome('telegram.answer_callback', outcome);
      return mapSendOutcome(outcome, (result) => (result === true ? request.callbackQueryId : null));
    },
  };
}
