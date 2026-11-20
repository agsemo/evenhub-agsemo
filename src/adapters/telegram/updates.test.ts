import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { groupMessage, loadTelegramFixture, privateMessage } from './builders.ts';
import { authorLabel, chatLabel, messageLink, parseCommand, parseUpdate, topicId, updateType } from './updates.ts';

const FIXTURE_DIR = fileURLToPath(new URL('../../../fixtures/telegram/', import.meta.url));
const ALEX = { id: 5000000001, firstName: 'Alex' };

test('every Telegram fixture parses and has the expected type', () => {
  const expected: Record<string, string> = {
    'consent-callback': 'callback_query',
    'forget-private': 'message',
    'handoff-edited': 'edited_message',
    'handoff-forwarded': 'message',
    'handoff-forwarded-edited': 'edited_message',
    'handoff-large-ids': 'message',
    'handoff-other-group': 'message',
    'handoff-supergroup': 'message',
    'handoff-topic': 'message',
    'inbox-private': 'message',
    'my-chat-member': 'my_chat_member',
    'pair-private': 'message',
    'start-private': 'message',
    'unsupported-poll': 'unsupported',
  };
  const files = readdirSync(FIXTURE_DIR).filter((name) => name.endsWith('.json'));
  assert.deepEqual(files.map((name) => name.slice(0, -5)).sort(), Object.keys(expected).sort());
  for (const [name, type] of Object.entries(expected)) {
    const update = parseUpdate(loadTelegramFixture(name));
    assert.notEqual(update, null, name);
    assert.equal(updateType(update!), type, name);
  }
});

test('parseUpdate keeps only the fields the server uses', () => {
  const raw = groupMessage({ updateId: 1, chatId: -1001234567890, from: ALEX, text: '/handoff@bot hi' }) as {
    message: Record<string, unknown>;
  };
  raw.message.photo = [{ file_id: 'x' }];
  raw.message.forward_origin = { type: 'user' };
  (raw.message.from as Record<string, unknown>).language_code = 'en';
  const update = parseUpdate(raw)!;
  assert.deepEqual(Object.keys(update.message!).sort(), ['chat', 'date', 'entities', 'from', 'is_forwarded', 'message_id', 'text']);
  assert.deepEqual(Object.keys(update.message!.from!).sort(), ['first_name', 'id', 'is_bot']);
});

test('parseUpdate rejects what has no usable update_id', () => {
  for (const raw of [null, 5, 'x', [], {}, { update_id: '1' }, { update_id: 1.5 }, { update_id: -1 }, { update_id: 2 ** 53 }, { update_id: null }]) {
    assert.equal(parseUpdate(raw), null, JSON.stringify(raw));
  }
});

test('identifiers above 2^31 and near 2^52 survive as exact decimal strings', () => {
  const big = 4503599627370495;
  const raw = groupMessage({ updateId: big, chatId: -big, messageId: 2147483649, chatType: 'group', from: { id: big }, text: '/handoff x' });
  const update = parseUpdate(raw)!;
  assert.equal(String(update.update_id), '4503599627370495');
  assert.equal(String(update.message!.chat.id), '-4503599627370495');
  assert.equal(String(update.message!.from!.id), '4503599627370495');
  assert.equal(String(update.message!.message_id), '2147483649');
});

test('ids that are not safe integers make the message unusable instead of being truncated', () => {
  const unsafe = JSON.parse('{"update_id":1,"message":{"message_id":2,"date":1,"chat":{"id":-9007199254740993,"type":"group"},"text":"x"}}');
  assert.deepEqual(parseUpdate(unsafe), { update_id: 1 });
  assert.deepEqual(parseUpdate({ update_id: 1, message: { message_id: 0, date: 1, chat: { id: 5, type: 'private' } } }), { update_id: 1 });
  assert.deepEqual(parseUpdate({ update_id: 1, message: { message_id: 1, date: 1, chat: { id: 0, type: 'private' } } }), { update_id: 1 });
});

test('unsupported and malformed handled types come back as a bare update_id', () => {
  assert.deepEqual(parseUpdate({ update_id: 5, channel_post: { message_id: 1 } }), { update_id: 5 });
  assert.deepEqual(parseUpdate({ update_id: 5, message: 'text' }), { update_id: 5 });
  assert.deepEqual(parseUpdate({ update_id: 5, callback_query: { id: 'q' } }), { update_id: 5 });
  assert.deepEqual(parseUpdate({ update_id: 5, my_chat_member: { chat: { id: 1, type: 'group' } } }), { update_id: 5 });
});

test('a text longer than any Telegram message is not accepted', () => {
  const raw = privateMessage({ updateId: 1, from: ALEX, text: `/start ${'x'.repeat(9000)}` });
  assert.deepEqual(parseUpdate(raw), { update_id: 1 });
});

test('parseCommand reads the leading bot_command entity', () => {
  const command = (text: string) => parseCommand(parseUpdate(privateMessage({ updateId: 1, from: ALEX, text }))!.message!);
  assert.deepEqual(command('/handoff@Agsemo_Bot  Send it\nby Friday '), { name: 'handoff', botName: 'agsemo_bot', args: 'Send it\nby Friday' });
  assert.deepEqual(command('/pair ABCD2345'), { name: 'pair', botName: null, args: 'ABCD2345' });
  assert.deepEqual(command('/START'), { name: 'start', botName: null, args: '' });
  assert.equal(command('hello /handoff@bot'), null);
  assert.equal(command('//start'), null);
});

test('parseCommand refuses a command that is not at the start of the message', () => {
  const message = parseUpdate(privateMessage({ updateId: 1, from: ALEX, text: '/start' }))!.message!;
  message.entities = [{ type: 'bot_command', offset: 3, length: 6 }];
  message.text = '/x /start';
  assert.equal(parseCommand(message), null);
});

test('parseCommand falls back to the leading token only when no bot_command entity exists', () => {
  const message = parseUpdate(privateMessage({ updateId: 1, from: ALEX, text: '/inbox' }))!.message!;
  delete message.entities;
  assert.deepEqual(parseCommand(message), { name: 'inbox', botName: null, args: '' });
  message.entities = [{ type: 'bold', offset: 0, length: 6 }];
  assert.deepEqual(parseCommand(message), { name: 'inbox', botName: null, args: '' });
});

test('only a forum topic message has a topic id', () => {
  const topic = parseUpdate(groupMessage({ updateId: 1, chatId: -1001234567890, topicId: 7, from: ALEX, text: '/x' }))!.message!;
  const replyThread = parseUpdate(groupMessage({ updateId: 2, chatId: -1001234567890, replyThreadId: 7, from: ALEX, text: '/x' }))!.message!;
  const plain = parseUpdate(groupMessage({ updateId: 3, chatId: -1001234567890, from: ALEX, text: '/x' }))!.message!;
  assert.equal(topicId(topic), '7');
  assert.equal(replyThread.message_thread_id, 7);
  assert.equal(topicId(replyThread), null);
  assert.equal(topicId(plain), null);
});

test('messageLink builds t.me links and gives up where none exists', () => {
  const chat = (id: number, username?: string) => ({ id, type: 'supergroup' as const, ...(username === undefined ? {} : { username }) });
  assert.equal(messageLink(chat(-1001234567890), null, 42), 'https://t.me/c/1234567890/42');
  assert.equal(messageLink(chat(-1001234567890), '7', 77), 'https://t.me/c/1234567890/7/77');
  assert.equal(messageLink(chat(-1001234567890, 'public_group'), null, 42), 'https://t.me/public_group/42');
  assert.equal(messageLink(chat(-1001234567890, 'bad name'), null, 42), 'https://t.me/c/1234567890/42');
  assert.equal(messageLink(chat(-4503599627370495), null, 42), null);
  assert.equal(messageLink(chat(-1000), null, 42), null);
});

test('labels are short, single-line and never empty', () => {
  assert.equal(authorLabel({ id: 1, first_name: 'Alex', username: 'alex_example' }), 'Alex');
  assert.equal(authorLabel({ id: 1, username: 'alex_example' }), 'alex_example');
  assert.equal(authorLabel({ id: 1 }), 'Telegram user');
  assert.equal(authorLabel({ id: 1, first_name: 'A\nB\u0007C' }), 'A B C');
  assert.equal([...authorLabel({ id: 1, first_name: 'x'.repeat(200) })].length, 64);
  assert.equal(chatLabel({ id: -1, type: 'group' }), 'Telegram chat');
  assert.equal([...chatLabel({ id: -1, type: 'group', title: 'g'.repeat(200) })].length, 80);
});

test('forwarded messages are marked, whichever forward field the Bot API used', () => {
  const plain = parseUpdate(groupMessage({ updateId: 1, chatId: -1001234567890, from: ALEX, text: '/handoff@bot hi' }))!;
  assert.equal('is_forwarded' in plain.message!, false);
  for (const field of ['forward_origin', 'forward_from', 'forward_from_chat', 'forward_sender_name', 'forward_date', 'is_automatic_forward']) {
    const raw = groupMessage({ updateId: 1, chatId: -1001234567890, from: ALEX, text: '/handoff@bot hi' }) as { message: Record<string, unknown> };
    raw.message[field] = field === 'forward_date' ? 1795599000 : field === 'is_automatic_forward' ? true : field === 'forward_sender_name' ? 'Hidden' : { type: 'user' };
    assert.equal(parseUpdate(raw)!.message!.is_forwarded, true, field);
  }
  for (const name of ['handoff-forwarded', 'handoff-forwarded-edited']) {
    const update = parseUpdate(loadTelegramFixture(name))!;
    assert.equal((update.message ?? update.edited_message)!.is_forwarded, true, name);
  }
  const notForwarded = groupMessage({ updateId: 1, chatId: -1001234567890, from: ALEX, text: 'x' }) as { message: Record<string, unknown> };
  notForwarded.message.is_automatic_forward = false;
  assert.equal('is_forwarded' in parseUpdate(notForwarded)!.message!, false);
});
