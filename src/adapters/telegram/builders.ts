// Builders for synthetic Telegram updates, shaped like real Bot API payloads (commands carry a
// bot_command entity, forum topic messages carry is_topic_message). For tests and local demos.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const FIXTURES = fileURLToPath(new URL('../../../fixtures/telegram/', import.meta.url));

/** A synthetic update from fixtures/telegram, such as `handoff-supergroup`. A fresh copy on every call. */
export function loadTelegramFixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(`${FIXTURES}${name}.json`, 'utf8')) as Record<string, unknown>;
}

export interface UpdateBase {
  updateId: number;
  messageId?: number;
  date?: number;
}

export interface Sender {
  id: number;
  firstName?: string;
  username?: string;
  isBot?: boolean;
}

export const DEFAULT_DATE = 1_795_600_000;

function user(sender: Sender): Record<string, unknown> {
  return {
    id: sender.id,
    is_bot: sender.isBot ?? false,
    first_name: sender.firstName ?? 'Alex',
    ...(sender.username === undefined ? {} : { username: sender.username }),
  };
}

/** A `bot_command` entity for a leading command token such as `/handoff@agsemo_bot`, or none. */
export function commandEntities(text: string): { type: string; offset: number; length: number }[] {
  const token = /^\/\S+/.exec(text)?.[0];
  return token === undefined ? [] : [{ type: 'bot_command', offset: 0, length: token.length }];
}

export interface GroupMessageOptions extends UpdateBase {
  chatId: number;
  from: Sender;
  text: string;
  title?: string;
  chatType?: 'group' | 'supergroup';
  /** Forum topic id. Sets is_topic_message. */
  topicId?: number;
  /** A reply-thread id of an ordinary group: carries a thread id but is not a topic. */
  replyThreadId?: number;
  username?: string;
  edited?: boolean;
}

export function groupMessage(options: GroupMessageOptions): Record<string, unknown> {
  const message = {
    message_id: options.messageId ?? 42,
    ...(options.topicId === undefined && options.replyThreadId === undefined
      ? {}
      : { message_thread_id: options.topicId ?? options.replyThreadId }),
    ...(options.topicId === undefined ? {} : { is_topic_message: true }),
    from: user(options.from),
    chat: {
      id: options.chatId,
      type: options.chatType ?? 'supergroup',
      title: options.title ?? 'Project group',
      ...(options.username === undefined ? {} : { username: options.username }),
    },
    date: options.date ?? DEFAULT_DATE,
    text: options.text,
    entities: commandEntities(options.text),
  };
  return { update_id: options.updateId, [options.edited === true ? 'edited_message' : 'message']: message };
}

export interface PrivateMessageOptions extends UpdateBase {
  from: Sender;
  text: string;
}

/** A message in the private chat with the bot. The chat id equals the user id. */
export function privateMessage(options: PrivateMessageOptions): Record<string, unknown> {
  return {
    update_id: options.updateId,
    message: {
      message_id: options.messageId ?? 7,
      from: user(options.from),
      chat: { id: options.from.id, type: 'private', first_name: options.from.firstName ?? 'Alex' },
      date: options.date ?? DEFAULT_DATE,
      text: options.text,
      entities: commandEntities(options.text),
    },
  };
}

export interface CallbackOptions extends UpdateBase {
  from: Sender;
  queryId?: string;
  data: string;
  /** Chat the button was in. Default: the private chat of the sender. */
  chat?: { id: number; type: 'private' | 'group' | 'supergroup' };
}

export function callbackQuery(options: CallbackOptions): Record<string, unknown> {
  const chat = options.chat ?? { id: options.from.id, type: 'private' as const };
  return {
    update_id: options.updateId,
    callback_query: {
      id: options.queryId ?? `cbq-${options.updateId}`,
      from: user(options.from),
      chat_instance: 'synthetic-instance',
      message: {
        message_id: options.messageId ?? 9,
        from: { id: 7_000_000_001, is_bot: true, first_name: 'agsemo' },
        chat,
        date: options.date ?? DEFAULT_DATE,
        text: 'notice',
      },
      data: options.data,
    },
  };
}

export function myChatMember(options: UpdateBase & { chatId: number; from: Sender; title?: string }): Record<string, unknown> {
  return {
    update_id: options.updateId,
    my_chat_member: {
      chat: { id: options.chatId, type: 'supergroup', title: options.title ?? 'Project group' },
      from: user(options.from),
      date: options.date ?? DEFAULT_DATE,
      old_chat_member: { status: 'left' },
      new_chat_member: { status: 'member' },
    },
  };
}
