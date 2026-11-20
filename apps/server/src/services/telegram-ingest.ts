import type { TelegramMessage, TelegramUpdate, TelegramUser } from '../../../../contracts/api.types.ts';
import type { ResolvedTarget, SourceEvent } from '../../../../contracts/agsemo.types.ts';
import {
  authorLabel,
  chatLabel,
  messageLink,
  parseCommand,
  parseUpdate,
  topicId,
  updateType,
} from '../../../../src/adapters/telegram/updates.ts';
import type { BotCommand } from '../../../../src/adapters/telegram/updates.ts';
import { ApiError, isApiError } from '../../../../src/agsemo/core/errors.ts';
import { newId, safeEqual } from '../../../../src/agsemo/core/ids.ts';
import type { TelegramInlineButton } from '../../../../src/agsemo/core/ports.ts';
import { transaction } from '../db.ts';
import type { IngestResult, TelegramIngestDeps, TelegramIngestService } from './index.ts';

/** callback_data of the consent button. The button is only honored in the user's own private chat. */
export const CONSENT_CALLBACK_DATA = 'consent:agree';

const TEXTS = {
  alreadyConsented:
    'Your consent is already recorded. Send /pair followed by the code shown on your glasses to link them, /inbox to see your open items, or /forget to delete your data.',
  consentGranted: 'Thanks, your consent is recorded. Next, send /pair followed by the code shown on your glasses.',
  consentButton: 'I agree',
  consentAnswer: 'Consent recorded',
  pairUsage: 'Send /pair followed by the code shown on your glasses, for example /pair ABCD2345.',
  paired: 'Paired. Your glasses can now read your inbox.',
  pairedNotBound:
    'Paired, but this group is not linked to you: another account already receives its handoffs, or this account is not on the owner list. Your glasses will not receive handoffs from it.',
  pairNoConsent: 'Please send /start and agree to the notice first, then send /pair again.',
  pairInvalid: 'That code is not valid. Check the code on your glasses and try again.',
  pairExpired: 'That code has expired. Start pairing again on your glasses to get a new one.',
  pairRateLimited: 'Too many attempts. Please wait a while before trying again.',
  notPaired: 'You are not paired yet. Send /start, agree to the notice, then send /pair followed by the code shown on your glasses.',
  inboxEmpty: 'Your inbox is empty. Send /handoff@{bot} followed by a request in the connected group to add one.',
  forgotten:
    'Done. Your consent is revoked, your device tokens are closed and your working data is deleted. Steps that had not started were stopped. Messages already posted to Telegram and tasks already created in Notion are not taken back. Content-free technical records, such as receipts and short-lived pairing attempt counters, expire on their own.',
  help: 'Commands: /start shows the notice and asks for consent, /pair CODE links your glasses, /inbox lists your open items, /forget deletes your data.',
} as const;

const MAX_INBOX_LINES = 10;
const MAX_SUMMARY_CHARS = 80;

type RowStatus = 'PROCESSED' | 'IGNORED' | 'REJECTED';

type Effect =
  | { kind: 'message'; chatId: string; text: string; buttons?: TelegramInlineButton[][] }
  | { kind: 'answer'; callbackQueryId: string; text?: string };

interface Decision {
  status: RowStatus;
  reason: string;
  workItemId: string | null;
  effects: Effect[];
}

function ignored(reason: string, effects: Effect[] = []): Decision {
  return { status: 'IGNORED', reason, workItemId: null, effects };
}

function handled(reason: string, effects: Effect[] = [], workItemId: string | null = null): Decision {
  return { status: 'PROCESSED', reason, workItemId, effects };
}

function truncate(value: string, max: number): string {
  const chars = [...value.replace(/\s+/g, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

/**
 * Text written by other people is echoed into private chats. Telegram turns `/command` into a tappable
 * link that sends the command at once, so every slash is replaced by the visually close division slash.
 */
function defang(value: string): string {
  return value.replaceAll('/', '\u2215');
}

function occurredAt(message: TelegramMessage, fallback: string): string {
  const date = new Date(message.date * 1000);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

export interface TelegramIngest extends TelegramIngestService {
  /** Resolves when every bot reply started by earlier updates has finished. For tests and shutdown. */
  flush(): Promise<void>;
  recordSkipped(update: TelegramUpdate): void;
}

export function createTelegramIngestService(deps: TelegramIngestDeps): TelegramIngest {
  const { db, clock, logger, config, consent, directory, pairing, privacy, workItems, telegram } = deps;
  const botId = config.telegram.botId ?? '0';
  const botUsername = config.telegram.botUsername?.toLowerCase() ?? null;
  const webhookSecret = config.telegram.webhookSecret;

  const insertRow = db.prepare(`
    INSERT INTO inbox_updates (id, bot_id, update_id, update_type, status, chat_id, thread_id, message_id, author_id, text, received_at)
    VALUES (?, ?, ?, ?, 'RECEIVED', ?, ?, ?, ?, NULL, ?)
    ON CONFLICT (bot_id, update_id) DO NOTHING
  `);
  const setStatus = db.prepare('UPDATE inbox_updates SET status = ? WHERE id = ?');
  const setText = db.prepare('UPDATE inbox_updates SET text = ? WHERE id = ?');
  // The update row that carried the first wording of an edited message keeps no text.
  const scrubEditedSource = db.prepare(`
    UPDATE inbox_updates SET text = NULL, purged_at = COALESCE(purged_at, ?)
    WHERE text IS NOT NULL AND id IN (SELECT inbox_update_id FROM work_items WHERE source = 'telegram' AND source_external_id = ?)
  `);
  const setAuthor = db.prepare('UPDATE inbox_updates SET author_id = ?, message_id = ? WHERE id = ?');
  const existingItem = db.prepare(`
    SELECT w.id AS id FROM inbox_updates u JOIN work_items w ON w.inbox_update_id = u.id
    WHERE u.bot_id = ? AND u.update_id = ?
  `);
  const currentRevision = db.prepare(
    "SELECT MAX(source_revision) AS revision FROM work_items WHERE source = 'telegram' AND source_external_id = ?",
  );
  const insertSkipped = db.prepare(`
    INSERT INTO inbox_updates (id, bot_id, update_id, update_type, status, text, received_at)
    VALUES (?, ?, ?, ?, 'REJECTED', NULL, ?)
    ON CONFLICT (bot_id, update_id) DO NOTHING
  `);
  const pending = new Set<Promise<void>>();

  if (config.telegram.mode !== 'off' && botUsername === null) {
    logger.warn('telegram.bot_username_missing', { effect: 'group handoffs cannot be verified and are ignored' });
  }

  // -------------------------------------------------------------------------------------------
  // Private chat commands
  // -------------------------------------------------------------------------------------------

  function reply(chatId: string, text: string, buttons?: TelegramInlineButton[][]): Effect[] {
    return [buttons === undefined ? { kind: 'message', chatId, text } : { kind: 'message', chatId, text, buttons }];
  }

  function displayName(user: TelegramUser): string | null {
    return user.first_name?.trim() || user.username?.trim() || null;
  }

  function privateCommand(message: TelegramMessage, from: TelegramUser): Decision {
    const chatId = String(message.chat.id);
    if (message.chat.id !== from.id) return ignored('private_chat_mismatch');
    const command = parseCommand(message);
    if (command === null) return ignored('not_a_command');
    if (command.botName !== null && botUsername !== null && command.botName !== botUsername) return ignored('other_bot');
    const userId = String(from.id);

    switch (command.name) {
      case 'start':
        if (consent.hasConsent(userId)) return handled('start_consented', reply(chatId, TEXTS.alreadyConsented));
        return handled(
          'start',
          reply(chatId, consent.notice().text, [[{ text: TEXTS.consentButton, callbackData: CONSENT_CALLBACK_DATA }]]),
        );
      case 'pair': {
        const code = command.args.split(/\s+/)[0] ?? '';
        if (code === '') return handled('pair_usage', reply(chatId, TEXTS.pairUsage));
        const result = pairing.confirmFromBot({ telegramUserId: userId, displayName: displayName(from), code });
        if (result.ok) {
          return result.chatBound === false
            ? handled('pair_ok_not_bound', reply(chatId, TEXTS.pairedNotBound))
            : handled('pair_ok', reply(chatId, TEXTS.paired));
        }
        const text =
          result.reason === 'NO_CONSENT'
            ? TEXTS.pairNoConsent
            : result.reason === 'CODE_EXPIRED'
              ? TEXTS.pairExpired
              : result.reason === 'RATE_LIMITED'
                ? TEXTS.pairRateLimited
                : TEXTS.pairInvalid;
        return handled(`pair_${result.reason.toLowerCase()}`, reply(chatId, text));
      }
      case 'inbox':
        return handled('inbox', reply(chatId, inboxText(userId)));
      case 'forget':
        privacy.forget(userId);
        return handled('forget', reply(chatId, TEXTS.forgotten));
      default:
        return handled('unknown_command', reply(chatId, TEXTS.help));
    }
  }

  function inboxText(userId: string): string {
    const principal = directory.findByTelegramUserId(userId);
    if (principal === null) return TEXTS.notPaired;
    const open = workItems.listInbox(principal.id).items.filter((item) => item.status === 'OPEN');
    if (open.length === 0) return TEXTS.inboxEmpty.replace('{bot}', botUsername ?? 'bot');
    const lines = open
      .slice(0, MAX_INBOX_LINES)
      .map((item, index) => `${index + 1}. ${defang(truncate(item.summary, MAX_SUMMARY_CHARS))} (${defang(truncate(item.sourceLabel, 40))})`);
    const more = open.length - lines.length;
    return [`Open items: ${open.length}`, ...lines, ...(more > 0 ? [`... and ${more} more`] : [])].join('\n');
  }

  // -------------------------------------------------------------------------------------------
  // Group handoff
  // -------------------------------------------------------------------------------------------

  function groupMessage(message: TelegramMessage, from: TelegramUser, edited: boolean, rowId: string): Decision {
    // Forwarded text was written by someone else, so the forwarder's consent says nothing about it.
    if (message.is_forwarded === true) return ignored('forwarded');
    const chatId = String(message.chat.id);
    const threadId = topicId(message);
    const { allowedChatId, allowedThreadId } = config.telegram;
    if (allowedChatId !== null && chatId !== allowedChatId) return ignored('chat_not_allowed');
    if (allowedThreadId !== null && threadId !== allowedThreadId) return ignored('thread_not_allowed');
    const ownerId = directory.resolveOwner({ chatId, threadId });
    if (ownerId === null) return ignored('no_binding');
    if (directory.get(ownerId) === null) return ignored('no_owner');
    const authorId = String(from.id);
    if (!consent.hasConsent(authorId)) return ignored('no_consent');
    // Who wrote the message and which message it was are stored only for authors who agreed.
    setAuthor.run(authorId, String(message.message_id), rowId);

    const externalId = `${chatId}:${message.message_id}`;
    if (edited) {
      // One above the revision the item has now, so it grows even after old update rows are deleted.
      const row = currentRevision.get(externalId) as { revision: number | bigint | null };
      const revision = (row.revision === null ? 1 : Number(row.revision)) + 1;
      // The author consented to this text, so the edited handoff replaces the old one. An edit that is
      // no longer a handoff for this bot supplies no text and the stored content is dropped.
      const editedCommand = parseCommand(message);
      const stillHandoff =
        editedCommand !== null && editedCommand.name === 'handoff' && addressedToBot(editedCommand) && editedCommand.args !== '';
      const invalidated = workItems.invalidateSource({
        source: 'telegram',
        externalId,
        revision,
        ...(stillHandoff ? { text: editedCommand.args, authorLabel: authorLabel(from) } : {}),
      });
      scrubEditedSource.run(clock.now().toISOString(), externalId);
      return handled(invalidated > 0 ? 'edit_invalidated' : 'edit_no_open_proposal');
    }

    const command = parseCommand(message);
    if (command === null || command.name !== 'handoff') return ignored('not_a_handoff');
    if (!addressedToBot(command)) return ignored('not_addressed_to_bot');
    if (command.args === '') return ignored('empty_handoff');

    const label = chatLabel(message.chat);
    const event: SourceEvent = {
      source: 'telegram',
      externalId,
      revision: 1,
      authorId,
      authorLabel: authorLabel(from),
      sourceLabel: label,
      sourceUrl: messageLink(message.chat, threadId, message.message_id),
      allowedScope: { chatId, threadId },
      occurredAt: occurredAt(message, clock.now().toISOString()),
      text: command.args,
    };
    // The reply goes to the topic of the handoff, so the preview names it. The Bot API gives no topic name.
    const topicSuffix = threadId === null ? '' : ` / topic ${threadId}`;
    const target: ResolvedTarget = {
      targetRef: newId('tgt'),
      kind: 'telegram_chat',
      chatId,
      threadId,
      replyToMessageId: String(message.message_id),
      label: `${[...label].slice(0, 80 - topicSuffix.length).join('')}${topicSuffix}`,
    };
    setText.run(command.args, rowId);
    const item = workItems.createFromSource({ ownerId, event, targets: [target], inboxUpdateId: rowId, dueAt: null, extractDue: true });
    return handled('handoff', [], item.id);
  }

  /** `/handoff@bot` must name this bot. Without a known bot username nothing can be verified, so nothing is accepted. */
  function addressedToBot(command: BotCommand): boolean {
    return botUsername !== null && command.botName === botUsername;
  }

  // -------------------------------------------------------------------------------------------
  // Dispatch
  // -------------------------------------------------------------------------------------------

  function decide(update: TelegramUpdate, rowId: string): Decision {
    if (update.message !== undefined || update.edited_message !== undefined) {
      const edited = update.edited_message !== undefined;
      const message = (update.message ?? update.edited_message)!;
      const from = message.from;
      if (from === undefined || from.is_bot === true) return ignored('no_human_author');
      if (message.chat.type === 'private') return edited ? ignored('private_edit') : privateCommand(message, from);
      if (message.chat.type === 'group' || message.chat.type === 'supergroup') return groupMessage(message, from, edited, rowId);
      return ignored('chat_type');
    }

    if (update.callback_query !== undefined) {
      const query = update.callback_query;
      const chat = query.message?.chat;
      const ownPrivateChat = chat !== undefined && chat.type === 'private' && chat.id === query.from.id && query.from.is_bot !== true;
      if (query.data === CONSENT_CALLBACK_DATA && ownPrivateChat) {
        consent.grant(String(query.from.id));
        return handled('consent_granted', [
          { kind: 'answer', callbackQueryId: query.id, text: TEXTS.consentAnswer },
          { kind: 'message', chatId: String(chat.id), text: TEXTS.consentGranted },
        ]);
      }
      return ignored('unknown_callback', [{ kind: 'answer', callbackQueryId: query.id }]);
    }

    if (update.my_chat_member !== undefined) {
      logger.info('telegram.bot_membership_changed', {
        chatId: String(update.my_chat_member.chat.id),
        chatType: update.my_chat_member.chat.type,
      });
      return ignored('my_chat_member');
    }
    return ignored('unsupported_update');
  }

  /** Chat, topic, message and author identifiers of an update, as decimal strings. They are not content. */
  function identifiers(update: TelegramUpdate) {
    const message = update.message ?? update.edited_message ?? update.callback_query?.message;
    const chat = message?.chat ?? update.my_chat_member?.chat;
    const none = { chatId: null, threadId: null, messageId: null, authorId: null };
    // Nothing is executed for a group other than the allowed one, so it leaves no identifiers behind.
    const { allowedChatId } = config.telegram;
    if (allowedChatId !== null && chat !== undefined && chat.type !== 'private' && String(chat.id) !== allowedChatId) return none;
    // The author of a button press is the user who pressed it, not the sender of the message it sits on.
    const author = update.callback_query?.from ?? message?.from ?? update.my_chat_member?.from;
    // In a group the author and the message are stored later, once the author is known to have consented.
    const inGroup = chat !== undefined && chat.type !== 'private';
    return {
      chatId: chat === undefined ? null : String(chat.id),
      threadId: message === undefined ? null : topicId(message),
      messageId: message === undefined || inGroup ? null : String(message.message_id),
      authorId: author === undefined || inGroup ? null : String(author.id),
    };
  }

  /** Runs after the update is stored, off the request path, so a slow Bot API never delays the acknowledgement. */
  function dispatchEffects(effects: Effect[]): void {
    if (effects.length === 0) return;
    const task: Promise<void> = runEffects(effects)
      .catch((error: unknown) => logger.error('telegram.bot_reply_error', { error }))
      .finally(() => pending.delete(task));
    pending.add(task);
  }

  async function runEffects(effects: Effect[]): Promise<void> {
    for (const effect of effects) {
      try {
        const result =
          effect.kind === 'message'
            ? await telegram.sendPrivateMessage?.({
                chatId: effect.chatId,
                text: effect.text,
                ...(effect.buttons === undefined ? {} : { inlineButtons: effect.buttons }),
              })
            : await telegram.answerCallbackQuery?.({
                callbackQueryId: effect.callbackQueryId,
                ...(effect.text === undefined ? {} : { text: effect.text }),
              });
        if (result === undefined) logger.warn('telegram.bot_reply_unavailable', { effect: effect.kind });
        else if (result.status !== 'SUCCEEDED') {
          logger.warn('telegram.bot_reply_failed', { effect: effect.kind, status: result.status, errorCode: result.errorCode });
        }
      } catch (error) {
        logger.error('telegram.bot_reply_error', { effect: effect.kind, error });
      }
    }
  }

  return {
    async flush() {
      while (pending.size > 0) await Promise.all([...pending]);
    },

    recordSkipped(update) {
      insertSkipped.run(newId('upd'), botId, String(update.update_id), updateType(update), clock.now().toISOString());
    },

    verifyWebhookSecret(header) {
      if (webhookSecret === null || header === undefined || header === '') return false;
      return safeEqual(webhookSecret, header);
    },

    async ingest(raw: TelegramUpdate): Promise<IngestResult> {
      const update = parseUpdate(raw);
      if (update === null) throw new ApiError('BAD_REQUEST', 'update has no valid update_id');
      const type = updateType(update);
      const ids = identifiers(update);
      const rowId = newId('upd');
      const receivedAt = clock.now().toISOString();

      const stored = transaction(db, () => {
        const inserted = insertRow.run(
          rowId,
          botId,
          String(update.update_id),
          type,
          ids.chatId,
          ids.threadId,
          ids.messageId,
          ids.authorId,
          receivedAt,
        );
        if (Number(inserted.changes) === 0) {
          const item = existingItem.get(botId, String(update.update_id)) as { id: string } | undefined;
          return { duplicate: true as const, workItemId: item?.id ?? null };
        }
        let decision: Decision;
        try {
          decision = transaction(db, () => decide(update, rowId));
        } catch (error) {
          // A refusal by a service is final for this update. Anything else fails the request, so Telegram
          // delivers the update again.
          if (!isApiError(error) || error.code === 'INTERNAL') throw error;
          logger.warn('telegram.update_rejected', { code: error.code });
          decision = { status: 'REJECTED', reason: error.code.toLowerCase(), workItemId: null, effects: [] };
        }
        setStatus.run(decision.status, rowId);
        return { duplicate: false as const, decision };
      });

      if (stored.duplicate) {
        logger.info('telegram.update', { type, outcome: 'DUPLICATE' });
        return { outcome: 'DUPLICATE', workItemId: stored.workItemId };
      }
      const { decision } = stored;
      logger.info('telegram.update', { type, status: decision.status, reason: decision.reason });
      dispatchEffects(decision.effects);
      return { outcome: decision.status === 'PROCESSED' ? 'STORED' : 'IGNORED', workItemId: decision.workItemId };
    },
  };
}
