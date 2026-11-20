// Parsing of Telegram updates. Input is untrusted JSON. Output is a sanitized copy that keeps only the
// fields the server uses. Identifiers must be safe integers (Telegram ids have at most 52 significant
// bits) and are turned into decimal strings by callers, never truncated.

import type {
  TelegramChat,
  TelegramMessage,
  TelegramUpdate,
  TelegramUser,
} from '../../../contracts/api.types.ts';

const MAX_TEXT = 8192;
const MAX_NAME = 256;
const MAX_ENTITIES = 100;
const CHAT_TYPES = new Set(['private', 'group', 'supergroup', 'channel']);
// Current and legacy Bot API fields that mark a forwarded message. The text of such a message was not
// written by the person who forwarded it.
const FORWARD_FIELDS = [
  'forward_origin',
  'forward_from',
  'forward_from_chat',
  'forward_sender_name',
  'forward_date',
  'is_automatic_forward',
];
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

function positiveInt(value: unknown): number | null {
  const n = safeInt(value);
  return n !== null && n > 0 ? n : null;
}

function str(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

function parseUser(raw: unknown): TelegramUser | null {
  if (!isRecord(raw)) return null;
  const id = positiveInt(raw.id);
  if (id === null) return null;
  const user: TelegramUser = { id };
  if (typeof raw.is_bot === 'boolean') user.is_bot = raw.is_bot;
  const firstName = str(raw.first_name, MAX_NAME);
  if (firstName !== undefined) user.first_name = firstName;
  const username = str(raw.username, MAX_NAME);
  if (username !== undefined) user.username = username;
  return user;
}

function parseChat(raw: unknown): TelegramChat | null {
  if (!isRecord(raw)) return null;
  const id = safeInt(raw.id);
  if (id === null || id === 0) return null;
  if (typeof raw.type !== 'string' || !CHAT_TYPES.has(raw.type)) return null;
  const chat: TelegramChat = { id, type: raw.type as TelegramChat['type'] };
  const title = str(raw.title, MAX_NAME);
  if (title !== undefined) chat.title = title;
  if (typeof raw.username === 'string' && USERNAME.test(raw.username)) chat.username = raw.username;
  return chat;
}

function parseMessage(raw: unknown, nested = false): TelegramMessage | null {
  if (!isRecord(raw)) return null;
  const messageId = positiveInt(raw.message_id);
  const chat = parseChat(raw.chat);
  const date = safeInt(raw.date);
  if (messageId === null || chat === null || date === null) return null;
  const message: TelegramMessage = { message_id: messageId, chat, date };
  const threadId = positiveInt(raw.message_thread_id);
  if (threadId !== null) message.message_thread_id = threadId;
  if (raw.is_topic_message === true) message.is_topic_message = true;
  if (FORWARD_FIELDS.some((field) => raw[field] !== undefined && raw[field] !== false)) message.is_forwarded = true;
  if (raw.from !== undefined) {
    const from = parseUser(raw.from);
    if (from !== null) message.from = from;
  }
  if (raw.text !== undefined) {
    if (typeof raw.text !== 'string' || raw.text.length > MAX_TEXT) return null;
    message.text = raw.text;
  }
  if (Array.isArray(raw.entities)) {
    const entities: NonNullable<TelegramMessage['entities']> = [];
    for (const entity of raw.entities.slice(0, MAX_ENTITIES)) {
      if (!isRecord(entity) || typeof entity.type !== 'string' || entity.type.length > 40) continue;
      const offset = safeInt(entity.offset);
      const length = safeInt(entity.length);
      if (offset === null || length === null || offset < 0 || length < 1) continue;
      entities.push({ type: entity.type, offset, length });
    }
    message.entities = entities;
  }
  if (!nested && raw.reply_to_message !== undefined) {
    const reply = parseMessage(raw.reply_to_message, true);
    if (reply !== null) {
      message.reply_to_message = { message_id: reply.message_id };
      if (reply.from !== undefined) message.reply_to_message.from = reply.from;
    }
  }
  return message;
}

/**
 * Validates and sanitizes a raw update. Returns null when it has no usable `update_id`. Update types the
 * server does not handle, and handled types with a malformed payload, come back as `{ update_id }` only,
 * so the caller can still record and acknowledge them.
 */
export function parseUpdate(raw: unknown): TelegramUpdate | null {
  if (!isRecord(raw)) return null;
  const updateId = safeInt(raw.update_id);
  if (updateId === null || updateId < 0) return null;
  const update: TelegramUpdate = { update_id: updateId };

  if (raw.message !== undefined) {
    const message = parseMessage(raw.message);
    if (message !== null) update.message = message;
  } else if (raw.edited_message !== undefined) {
    const message = parseMessage(raw.edited_message);
    if (message !== null) update.edited_message = message;
  } else if (isRecord(raw.callback_query)) {
    const query = raw.callback_query;
    const from = parseUser(query.from);
    const id = str(query.id, 256);
    if (from !== null && id !== undefined && id.length > 0) {
      update.callback_query = { id, from };
      if (typeof query.data === 'string' && Buffer.byteLength(query.data) <= 64) update.callback_query.data = query.data;
      if (query.message !== undefined) {
        const message = parseMessage(query.message);
        if (message !== null) update.callback_query.message = message;
      }
    }
  } else if (isRecord(raw.my_chat_member)) {
    const chat = parseChat(raw.my_chat_member.chat);
    const from = parseUser(raw.my_chat_member.from);
    if (chat !== null && from !== null) update.my_chat_member = { chat, from };
  }
  return update;
}

/** The kind of update, as stored with the dedupe row. */
export function updateType(update: TelegramUpdate): 'message' | 'edited_message' | 'callback_query' | 'my_chat_member' | 'unsupported' {
  if (update.message !== undefined) return 'message';
  if (update.edited_message !== undefined) return 'edited_message';
  if (update.callback_query !== undefined) return 'callback_query';
  if (update.my_chat_member !== undefined) return 'my_chat_member';
  return 'unsupported';
}

export interface BotCommand {
  /** Lower-case command name without the slash. */
  name: string;
  /** The `@bot` part, lower-case, or null. */
  botName: string | null;
  /** Everything after the command token, with surrounding whitespace removed. */
  args: string;
}

const COMMAND_TOKEN = /^\/([A-Za-z0-9_]{1,32})(?:@([A-Za-z0-9_]{1,64}))?$/;

/**
 * The command a message starts with. The command must be the very first token, as a bot_command
 * entity at offset 0. Messages that carry no entities at all are parsed by their leading token instead.
 */
export function parseCommand(message: TelegramMessage): BotCommand | null {
  const text = message.text;
  if (text === undefined || !text.startsWith('/')) return null;
  let token: string | undefined;
  const entities = message.entities ?? [];
  const entity = entities.find((candidate) => candidate.type === 'bot_command' && candidate.offset === 0);
  if (entity !== undefined) {
    token = text.slice(0, entity.length);
  } else if (!entities.some((candidate) => candidate.type === 'bot_command')) {
    token = /^\/\S*/.exec(text)?.[0];
  }
  if (token === undefined) return null;
  const match = COMMAND_TOKEN.exec(token);
  if (match === null) return null;
  return {
    name: match[1]!.toLowerCase(),
    botName: match[2]?.toLowerCase() ?? null,
    args: text.slice(token.length).trim(),
  };
}

/** The topic id of a message, or null. Reply threads of ordinary groups are not topics. */
export function topicId(message: TelegramMessage): string | null {
  return message.is_topic_message === true && message.message_thread_id !== undefined
    ? String(message.message_thread_id)
    : null;
}

/** Human-readable author: first name, else username, else a neutral label. No control characters. */
export function authorLabel(user: TelegramUser): string {
  const raw = user.first_name?.trim() || user.username?.trim() || 'Telegram user';
  return cleanLabel(raw, 64);
}

export function chatLabel(chat: TelegramChat): string {
  return cleanLabel(chat.title?.trim() || 'Telegram chat', 80);
}

function cleanLabel(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = [...cleaned];
  return (chars.length > max ? chars.slice(0, max).join('') : cleaned) || 'Telegram chat';
}

/**
 * A t.me link to a message: the public username form when the group has one, else the `c/` form of a
 * supergroup (chat id -100...). Basic groups have no message links, so the result is null.
 */
export function messageLink(chat: TelegramChat, threadId: string | null, messageId: number): string | null {
  const path = threadId === null ? `${messageId}` : `${threadId}/${messageId}`;
  if (chat.username !== undefined && USERNAME.test(chat.username)) return `https://t.me/${chat.username}/${path}`;
  const match = /^-100([1-9][0-9]{0,14})$/.exec(String(chat.id));
  return match === null ? null : `https://t.me/c/${match[1]}/${path}`;
}
