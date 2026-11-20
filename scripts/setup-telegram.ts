// Registers the bot with Telegram and checks the result. Only the Bot API is used, and only with the bot token.
//
//   TELEGRAM_BOT_TOKEN=... node scripts/setup-telegram.ts --whoami
//   TELEGRAM_BOT_TOKEN=... node scripts/setup-telegram.ts --discover
//   TELEGRAM_BOT_TOKEN=... TELEGRAM_WEBHOOK_SECRET=... PUBLIC_API_BASE=https://<api-host> \
//     node scripts/setup-telegram.ts [--drop-pending] [--dry-run]
//   TELEGRAM_BOT_TOKEN=... node scripts/setup-telegram.ts --delete-webhook [--drop-pending]
//
// The token and the webhook secret are read from the environment only (the npm script loads .env), never from
// arguments, and are never printed. Message text is never read or printed: --discover shows chat, topic and user
// ids and the command name only.

import { isSafeApiBaseUrl } from '../src/adapters/notion/base-url.ts';
import { createBotApiClient } from '../src/adapters/telegram/client.ts';
import type { BotApiClient, BotApiOutcome } from '../src/adapters/telegram/client.ts';
import { ALLOWED_UPDATES } from '../src/adapters/telegram/poller.ts';
import { parseUpdate, topicId, updateType } from '../src/adapters/telegram/updates.ts';
import { printHelpIfAsked } from './help.ts';

/** The route the server registers for Telegram updates. A test ties this constant to the route table. */
export const WEBHOOK_PATH = '/v1/webhooks/telegram';

export const COMMANDS: readonly { command: string; description: string }[] = [
  { command: 'start', description: 'Show the privacy notice and agree to processing' },
  { command: 'pair', description: 'Link your glasses with the code they show' },
  { command: 'inbox', description: 'List your open items' },
  { command: 'forget', description: 'Delete your data and unlink your glasses' },
  { command: 'handoff', description: 'Hand a request in this group to the glasses owner' },
];

const DEFAULT_API_BASE_URL = 'https://api.telegram.org';
const TOKEN_SHAPE = /^(\d{1,20}):[A-Za-z0-9_-]{10,}$/;
const SECRET_SHAPE = /^[A-Za-z0-9_-]{1,256}$/;

export class SetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SetupError';
  }
}

export type Mode = 'setup' | 'whoami' | 'discover' | 'delete-webhook';

export interface SetupOptions {
  argv?: string[];
  fetch?: typeof fetch;
  /** Receives every line the script prints. Defaults to stdout. */
  write?: (line: string) => void;
}

export interface DiscoveredChat {
  chatId: string;
  chatType: string;
  title: string | null;
  topicIds: string[];
  commands: string[];
}

export interface DiscoveredUser {
  userId: string;
  username: string | null;
  seenIn: string[];
}

export interface SetupResult {
  mode: Mode;
  dryRun: boolean;
  botId: string | null;
  botUsername: string | null;
  webhookUrl: string | null;
  discovered: { chats: DiscoveredChat[]; users: DiscoveredUser[] } | null;
}

interface Args {
  mode: Mode;
  dropPending: boolean;
  dryRun: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  const flags = new Set<string>();
  for (const arg of argv) {
    const known = ['--whoami', '--discover', '--delete-webhook', '--drop-pending', '--dry-run'];
    if (!known.includes(arg)) {
      // Never echo the value: an argument such as --token=... must not end up in a terminal log.
      const name = arg.startsWith('--') ? arg.split('=')[0] : 'a positional argument';
      const hint = /token|secret/i.test(arg) ? ' The token and the secret are read from the environment only.' : '';
      throw new SetupError(`unknown argument: ${name}. Options: ${known.join(', ')}.${hint}`);
    }
    flags.add(arg);
  }
  const modes: Mode[] = [];
  if (flags.has('--whoami')) modes.push('whoami');
  if (flags.has('--discover')) modes.push('discover');
  if (flags.has('--delete-webhook')) modes.push('delete-webhook');
  if (modes.length > 1) throw new SetupError('use only one of --whoami, --discover and --delete-webhook.');
  const mode: Mode = modes[0] ?? 'setup';
  const dropPending = flags.has('--drop-pending');
  if (dropPending && mode !== 'setup' && mode !== 'delete-webhook') throw new SetupError('--drop-pending applies to the setup and to --delete-webhook only.');
  return { mode, dropPending, dryRun: flags.has('--dry-run') };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function explain(method: string, outcome: BotApiOutcome): string {
  if (outcome.kind === 'uncertain') {
    return `${method} did not complete (${outcome.reason}). Nothing is assumed about its effect. These calls are safe to repeat: run the script again.`;
  }
  if (outcome.kind === 'error') {
    const detail = outcome.description === null ? '' : ` (${outcome.description})`;
    if (outcome.status === 401) return `${method} was rejected with 401: Telegram does not accept TELEGRAM_BOT_TOKEN. Copy it again from BotFather.${detail}`;
    if (outcome.status === 429) return `${method} was rate limited${outcome.retryAfter === null ? '' : `: retry in ${outcome.retryAfter} s`}.`;
    return `${method} failed with HTTP ${outcome.status}${detail}.`;
  }
  return `${method} answered unexpectedly.`;
}

async function callOk(api: BotApiClient, method: string, params: Record<string, unknown>): Promise<unknown> {
  const outcome = await api.call(method, params);
  if (outcome.kind !== 'ok') throw new SetupError(explain(method, outcome));
  return outcome.result;
}

function loopback(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** The public API origin: https, no path, no trailing slash. Plain http only when the Bot API itself is a local fake. */
function webhookUrlFor(publicBase: string | null, apiBaseUrl: string): string {
  if (publicBase === null) throw new SetupError('PUBLIC_API_BASE is required, for example PUBLIC_API_BASE=https://api.example.com (the origin Caddy serves, no path).');
  let url: URL;
  try {
    url = new URL(publicBase);
  } catch {
    throw new SetupError('PUBLIC_API_BASE must be an absolute URL such as https://api.example.com.');
  }
  if (url.origin !== publicBase) throw new SetupError('PUBLIC_API_BASE must be an origin only: no path, query or trailing slash.');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback(apiBaseUrl))) {
    throw new SetupError('PUBLIC_API_BASE must use https: Telegram delivers webhooks to https addresses only.');
  }
  return `${url.origin}${WEBHOOK_PATH}`;
}

/** Runs the chosen action. Throws SetupError with a message that names the fix and never contains a secret. */
export async function setupTelegram(env: Record<string, string | undefined>, options: SetupOptions = {}): Promise<SetupResult> {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const args = parseArgs(options.argv ?? []);

  const token = env.TELEGRAM_BOT_TOKEN?.trim() || null;
  const secret = env.TELEGRAM_WEBHOOK_SECRET?.trim() || null;
  const publicBase = env.PUBLIC_API_BASE?.trim().replace(/\/+$/, '') || null;
  const apiBaseUrl = (env.TELEGRAM_API_BASE_URL?.trim() || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const configuredUsername = env.TELEGRAM_BOT_USERNAME?.trim().replace(/^@/, '') || null;

  if (!isSafeApiBaseUrl(apiBaseUrl)) throw new SetupError('TELEGRAM_API_BASE_URL must use https, or http only for localhost, 127.0.0.1 or [::1].');

  const result: SetupResult = { mode: args.mode, dryRun: args.dryRun, botId: null, botUsername: null, webhookUrl: null, discovered: null };

  if (args.mode === 'setup') {
    result.webhookUrl = webhookUrlFor(publicBase, apiBaseUrl);
    if (secret === null) throw new SetupError('TELEGRAM_WEBHOOK_SECRET is required: a random string of A-Z, a-z, 0-9, _ and - (for example the output of: openssl rand -hex 32).');
    if (!SECRET_SHAPE.test(secret)) throw new SetupError('TELEGRAM_WEBHOOK_SECRET may contain only A-Z, a-z, 0-9, _ and -, at most 256 characters.');
  }

  if (args.dryRun) {
    if (args.mode !== 'setup') throw new SetupError('--dry-run applies to the setup only.');
    write('Dry run: no request is sent.');
    write(`Would call getMe, setMyCommands (${COMMANDS.map((c) => `/${c.command}`).join(' ')}), setWebhook, getWebhookInfo on ${apiBaseUrl}.`);
    write(`Webhook URL: ${result.webhookUrl}`);
    write(`allowed_updates: ${ALLOWED_UPDATES.join(', ')}`);
    write(`drop_pending_updates: ${args.dropPending}`);
    write(`TELEGRAM_BOT_TOKEN: ${token === null ? 'MISSING (a real run needs it)' : 'set'}`);
    write('TELEGRAM_WEBHOOK_SECRET: set');
    return result;
  }

  if (token === null) throw new SetupError('TELEGRAM_BOT_TOKEN is required, set in the environment or in .env (the value is never printed).');
  const tokenMatch = TOKEN_SHAPE.exec(token);
  if (tokenMatch === null) throw new SetupError('TELEGRAM_BOT_TOKEN must look like <numeric bot id>:<secret>.');

  const api = createBotApiClient({ botToken: token, apiBaseUrl, ...(options.fetch === undefined ? {} : { fetch: options.fetch }) });

  // getMe first: it proves the token, and every mode prints who the bot is.
  const me = await callOk(api, 'getMe', {});
  if (!isRecord(me) || typeof me.id !== 'number' || typeof me.username !== 'string' || me.is_bot !== true) {
    throw new SetupError('getMe did not describe a bot. Check TELEGRAM_BOT_TOKEN and TELEGRAM_API_BASE_URL.');
  }
  result.botId = String(me.id);
  result.botUsername = me.username;
  if (result.botId !== tokenMatch[1]) throw new SetupError('getMe returned another bot id than the one in the token. Check TELEGRAM_BOT_TOKEN and TELEGRAM_API_BASE_URL.');
  write(`Bot: @${me.username} (id ${result.botId})`);
  if (me.can_read_all_group_messages === true) {
    write('WARNING: Privacy Mode is OFF for this bot, so it would see every message in its groups. In BotFather send /setprivacy, pick the bot and choose Enable. Then remove and re-add the bot to each group.');
  } else {
    write('Privacy Mode: on (the bot sees only commands addressed to it and replies to it).');
  }
  if (configuredUsername !== null && configuredUsername.toLowerCase() !== me.username.toLowerCase()) {
    write(`WARNING: TELEGRAM_BOT_USERNAME is set to another name than the bot has. Use TELEGRAM_BOT_USERNAME=${me.username}.`);
  } else if (configuredUsername === null) {
    write(`Put this in the server env file: TELEGRAM_BOT_USERNAME=${me.username}`);
  }

  if (args.mode === 'whoami') return result;

  if (args.mode === 'delete-webhook') {
    await callOk(api, 'deleteWebhook', { drop_pending_updates: args.dropPending });
    const info = await callOk(api, 'getWebhookInfo', {});
    const url = isRecord(info) && typeof info.url === 'string' ? info.url : null;
    if (url !== '') throw new SetupError('deleteWebhook answered ok but getWebhookInfo still reports a webhook URL. Run the script again.');
    write(`Webhook deleted${args.dropPending ? ' and pending updates dropped' : ''}. getWebhookInfo reports no URL.`);
    write('Polling mode: set TELEGRAM_MODE=polling in the server env file and restart the server. Never run polling and a webhook for the same bot.');
    return result;
  }

  if (args.mode === 'discover') {
    result.discovered = await discover(api, write);
    return result;
  }

  // setup
  await callOk(api, 'setMyCommands', { commands: COMMANDS });
  write(`Commands set: ${COMMANDS.map((c) => `/${c.command}`).join(' ')}`);

  await callOk(api, 'setWebhook', {
    url: result.webhookUrl,
    secret_token: secret,
    allowed_updates: [...ALLOWED_UPDATES],
    drop_pending_updates: args.dropPending,
  });
  write(`Webhook set: ${result.webhookUrl}`);

  const info = await callOk(api, 'getWebhookInfo', {});
  if (!isRecord(info)) throw new SetupError('getWebhookInfo answered unexpectedly.');
  const reportedUrl = typeof info.url === 'string' ? info.url : '';
  const allowed = Array.isArray(info.allowed_updates) ? (info.allowed_updates as unknown[]).map(String) : null;
  const problems: string[] = [];
  if (reportedUrl !== result.webhookUrl) problems.push('the registered URL is not the one just set');
  if (allowed !== null && (allowed.length !== ALLOWED_UPDATES.length || ALLOWED_UPDATES.some((name) => !allowed.includes(name)))) {
    problems.push('allowed_updates differs from what the server handles');
  }
  const pending = typeof info.pending_update_count === 'number' ? info.pending_update_count : 0;
  write(`Webhook info: url ${reportedUrl === result.webhookUrl ? 'matches' : 'DIFFERS'}, pending updates ${pending}, allowed_updates ${allowed === null ? 'default' : allowed.join(', ')}`);
  if (typeof info.last_error_message === 'string' && info.last_error_message !== '') {
    const when = typeof info.last_error_date === 'number' ? ` at ${new Date(info.last_error_date * 1000).toISOString()}` : '';
    write(`Telegram reports a delivery error${when}: ${info.last_error_message.slice(0, 200)}`);
    write('That error may predate this setup. If it persists after a new /handoff, check DNS, the certificate and the server (journalctl -u agsemo).');
  }
  if (problems.length > 0) throw new SetupError(`Webhook check failed: ${problems.join('; ')}.`);
  write('Webhook check: ok. The secret token is registered (its value is not shown).');

  write('');
  write('Next steps for S6 (issue #14):');
  write(`  1. Add @${me.username} to the test group. For a group with topics, use or create the test topic.`);
  write('  2. Put these in the server env file (/etc/agsemo/agsemo.env), then: sudo systemctl restart agsemo');
  write('       TELEGRAM_MODE=webhook');
  write('       TELEGRAM_ALLOWED_CHAT_ID=<negative chat id of the test group>');
  write('       TELEGRAM_ALLOWED_THREAD_ID=<topic id, only when the group has topics>');
  write('       TELEGRAM_OWNER_USER_IDS=<your own Telegram user id>');
  write(`       TELEGRAM_BOT_USERNAME=${me.username}`);
  write('     Do not know the ids yet? Run --delete-webhook, send /handoff@<bot> hello in the topic, run --discover,');
  write('     then run this setup again with --drop-pending.');
  write(`  3. In a private chat with @${me.username}: /start, agree to the notice, then /pair <code shown on the glasses>.`);
  write(`  4. In the test group, inside the topic: /handoff@${me.username} <a synthetic request>`);
  write('  5. The glasses (or GET /v1/inbox with the device token) must list one new item. Record S6 with that result.');
  return result;
}

/** Reads the update queue without confirming it, and prints ids and command names only. */
async function discover(api: BotApiClient, write: (line: string) => void): Promise<{ chats: DiscoveredChat[]; users: DiscoveredUser[] }> {
  const info = await callOk(api, 'getWebhookInfo', {});
  if (isRecord(info) && typeof info.url === 'string' && info.url !== '') {
    throw new SetupError('A webhook is active, so Telegram will not serve getUpdates. Run --delete-webhook first, send a message in the group, then run --discover. Run the setup again afterwards.');
  }
  // No offset: the updates stay queued and are not confirmed, so --discover can be repeated.
  const raw = await callOk(api, 'getUpdates', { timeout: 0, limit: 100, allowed_updates: [...ALLOWED_UPDATES] });
  if (!Array.isArray(raw)) throw new SetupError('getUpdates answered unexpectedly.');

  const chats = new Map<string, DiscoveredChat>();
  const users = new Map<string, DiscoveredUser>();
  let seen = 0;
  for (const entry of raw) {
    const update = parseUpdate(entry);
    if (update === null) continue;
    const message = update.message ?? update.edited_message ?? update.callback_query?.message;
    const chat = message?.chat ?? update.my_chat_member?.chat;
    const from = update.message?.from ?? update.edited_message?.from ?? update.callback_query?.from ?? update.my_chat_member?.from;
    if (chat === undefined) continue;
    seen += 1;
    const chatId = String(chat.id);
    const entryFor = chats.get(chatId) ?? { chatId, chatType: chat.type, title: chat.title ?? null, topicIds: [], commands: [] };
    chats.set(chatId, entryFor);
    const thread = message === undefined ? null : topicId(message);
    if (thread !== null && !entryFor.topicIds.includes(thread)) entryFor.topicIds.push(thread);
    const text = update.message?.text;
    const command = update.message?.entities?.find((entity) => entity.type === 'bot_command' && entity.offset === 0);
    if (text !== undefined && command !== undefined) {
      const name = text.slice(0, command.length);
      if (!entryFor.commands.includes(name)) entryFor.commands.push(name);
    }
    if (from !== undefined && updateType(update) !== 'unsupported') {
      const userId = String(from.id);
      const user = users.get(userId) ?? { userId, username: from.username ?? null, seenIn: [] };
      const where = chat.type === 'private' ? 'private chat' : `chat ${chatId}`;
      if (!user.seenIn.includes(where)) user.seenIn.push(where);
      users.set(userId, user);
    }
  }

  write(`Read ${raw.length} queued update(s), ${seen} usable. Message text is not shown.`);
  if (chats.size === 0) {
    write('Nothing to show. Add the bot to the group, send /handoff@<bot> hello in the topic, then run --discover again.');
    return { chats: [], users: [] };
  }
  const groups = [...chats.values()].filter((chat) => chat.chatType === 'group' || chat.chatType === 'supergroup');
  for (const chat of chats.values()) {
    const topics = chat.topicIds.length === 0 ? '' : `, topic ids ${chat.topicIds.join(', ')}`;
    const commands = chat.commands.length === 0 ? '' : `, commands ${chat.commands.join(' ')}`;
    write(`chat ${chat.chatId}  ${chat.chatType}${chat.title === null ? '' : `  "${chat.title.slice(0, 60)}"`}${topics}${commands}`);
  }
  for (const user of users.values()) write(`user ${user.userId}  ${user.username === null ? '(no username)' : `@${user.username}`}  seen in: ${user.seenIn.join(', ')}`);

  write('');
  if (groups.length === 0) {
    write('No group chat among the updates. Send /handoff@<bot> hello in the test group (or the topic) and run --discover again.');
  } else {
    if (groups.length > 1) write(`More than one group found (${groups.length}). Pick the test group.`);
    const group = groups[0]!;
    write('Candidate values for the server env file:');
    write(`  TELEGRAM_ALLOWED_CHAT_ID=${group.chatId}`);
    if (group.topicIds.length === 1) write(`  TELEGRAM_ALLOWED_THREAD_ID=${group.topicIds[0]}`);
    else if (group.topicIds.length > 1) write(`  TELEGRAM_ALLOWED_THREAD_ID=<one of ${group.topicIds.join(', ')}>`);
    else write('  (no topic seen: leave TELEGRAM_ALLOWED_THREAD_ID empty for a group without topics)');
    const owners = [...users.values()].filter((user) => user.seenIn.some((where) => where === 'private chat' || where === `chat ${group.chatId}`));
    write(`  TELEGRAM_OWNER_USER_IDS=${owners.map((user) => user.userId).join(',') || '<your Telegram user id>'}`);
    write('  Keep only your own user id in TELEGRAM_OWNER_USER_IDS: that account owns the group binding.');
  }
  return { chats: [...chats.values()], users: [...users.values()] };
}

if (import.meta.main && !printHelpIfAsked(process.argv.slice(2), import.meta.url)) {
  setupTelegram(process.env, { argv: process.argv.slice(2) }).catch((error: unknown) => {
    console.error(error instanceof SetupError ? error.message : 'setup-telegram failed unexpectedly.');
    process.exitCode = 1;
  });
}
