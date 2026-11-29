// A complete local rig for end-to-end runs: the fake Telegram Bot API, the fake Notion API and the real
// app on a temporary SQLite file, wired through the same configuration the production server reads.
// Nothing here talks to a real provider and every value is synthetic.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ConfirmResponse,
  CreatePairingSessionResponse,
  InboxResponse,
  ItemDetailResponse,
  PairingStatusResponse,
  ProposalDto,
  ReceiptDto,
  TurnResponse,
} from '../../contracts/api.types.ts';
import { callbackQuery, groupMessage, privateMessage } from '../../src/adapters/telegram/builders.ts';
import { startFakeBotApi } from '../../src/adapters/telegram/fake-server.ts';
import type { FakeBotApi } from '../../src/adapters/telegram/fake-server.ts';
import { DATA_SOURCE_ID, FAKE_TOKEN, startFakeNotion } from '../../src/adapters/notion/fake-server.ts';
import type { FakeNotion } from '../../src/adapters/notion/fake-server.ts';
import { createTestClock } from '../../src/agsemo/core/clock.ts';
import type { TestClock } from '../../src/agsemo/core/clock.ts';
import type { Logger } from '../../src/agsemo/core/ports.ts';
import { createApp } from '../../apps/server/src/app.ts';
import type { App, CreateAppOptions } from '../../apps/server/src/app.ts';
import { loadConfig } from '../../apps/server/src/config.ts';
import type { Config } from '../../apps/server/src/config.ts';
import { applyServerTimeouts } from '../../apps/server/src/http/server.ts';
import { createLogger } from '../../apps/server/src/log.ts';

// Synthetic identities. The ids are above 32 bits on purpose.
export const BOT_TOKEN = '7000000001:AAFakeLocalRigTokenNotARealOne000000';
export const BOT_USERNAME = 'agsemo_local_bot';
export const WEBHOOK_SECRET = 'local-rig-webhook-secret';
export const OWNER = { id: 5_000_000_001, firstName: 'Demo Owner', username: 'demo_owner' };
export const COLLEAGUE = { id: 5_000_000_002, firstName: 'Demo Colleague', username: 'demo_colleague' };
export const GROUP_CHAT_ID = -1_001_000_000_001;
export const GROUP_TOPIC_ID = 77;
export const GROUP_TITLE = 'Demo Group';
export const BROWSER_ORIGIN = 'http://localhost:5173';

export interface RigOptions {
  /** Start instant for the app and synthetic Telegram updates. */
  clock?: TestClock;
  /** Extra environment variables, applied last. */
  env?: Record<string, string>;
  /** Replace individual adapters, for example with a real one that has a short timeout. */
  adapters?: (fakes: { telegram: FakeBotApi; notion: FakeNotion }) => NonNullable<CreateAppOptions['adapters']>;
  /** Runs against the fakes before the app starts. */
  prepare?: (fakes: { telegram: FakeBotApi; notion: FakeNotion }) => void;
  /** Start the outbox worker and the other background loops. Default true. */
  background?: boolean;
  /** Receive every log line. */
  onLog?: (line: string) => void;
}

export interface JsonReply<T = any> {
  status: number;
  headers: Headers;
  body: T;
}

export interface Rig {
  /** Deterministic app clock, also used for fixture Telegram timestamps. */
  clock: TestClock;
  telegram: FakeBotApi;
  notion: FakeNotion;
  app: App;
  config: Config;
  baseUrl: string;
  /** Every log line the app wrote. */
  logs: string[];
  /** Plain values the logs must never contain. */
  secrets: string[];
  databasePath: string;
  request<T = any>(method: string, path: string, options?: { token?: string; body?: unknown; headers?: Record<string, string> }): Promise<JsonReply<T>>;
  /** Delivers a Telegram update the way the webhook does, with the shared secret header. */
  deliver(update: Record<string, unknown>): Promise<JsonReply>;
  close(): Promise<void>;
}

export async function startRig(options: RigOptions = {}): Promise<Rig> {
  const clock = options.clock ?? createTestClock('2026-11-23T10:00:00.000Z');
  const telegram = await startFakeBotApi({ token: BOT_TOKEN });
  const notion = await startFakeNotion();
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-rig-'));
  const databasePath = join(dir, 'agsemo.db');
  options.prepare?.({ telegram, notion });

  const config = loadConfig({
    DATABASE_PATH: databasePath,
    ALLOWLISTED_ORIGINS: BROWSER_ORIGIN,
    WORKER_POLL_MS: '10',
    TELEGRAM_MODE: 'webhook',
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_BOT_USERNAME: BOT_USERNAME,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_API_BASE_URL: telegram.baseUrl,
    TELEGRAM_ALLOWED_CHAT_ID: String(GROUP_CHAT_ID),
    TELEGRAM_ALLOWED_THREAD_ID: String(GROUP_TOPIC_ID),
    TELEGRAM_OWNER_USER_IDS: String(OWNER.id),
    NOTION_TOKEN: FAKE_TOKEN,
    NOTION_API_BASE_URL: notion.baseUrl,
    NOTION_DATA_SOURCE_ID: DATA_SOURCE_ID,
    ...options.env,
  });

  const logs: string[] = [];
  const write = (line: string) => {
    logs.push(line);
    options.onLog?.(line);
  };
  const logger: Logger = createLogger({ level: 'debug', clock, write });
  const adapters = options.adapters?.({ telegram, notion });
  const app = createApp({ config, clock, logger, ...(adapters === undefined ? {} : { adapters }) });
  await app.preflight();

  const server: Server = createServer(app.handler);
  applyServerTimeouts(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (options.background !== false) app.startBackground();

  const request: Rig['request'] = async (method, path, init = {}) => {
    const headers: Record<string, string> = { ...init.headers };
    if (init.token !== undefined) headers.Authorization = `Bearer ${init.token}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text === '' ? null : JSON.parse(text) };
  };

  return {
    telegram,
    notion,
    clock,
    app,
    config,
    baseUrl,
    logs,
    secrets: [BOT_TOKEN, BOT_TOKEN.split(':')[1]!, WEBHOOK_SECRET, FAKE_TOKEN],
    databasePath,
    request,
    deliver: (update) => request('POST', '/v1/webhooks/telegram', { body: update, headers: { 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET } }),
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.close();
      await telegram.close();
      await notion.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Polls until the check returns a truthy value. Fails with the given label instead of hanging. */
export async function waitFor<T>(label: string, check: () => T | Promise<T>, timeoutMs = 5000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

let nextUpdateId = 1;
let nextMessageId = 100;

/** sendMessage requests aimed at a group, whether the fake answered them or not. */
export function groupSends(telegram: FakeBotApi): Record<string, unknown>[] {
  return telegram.sentMessages().filter((body) => typeof body.chat_id === 'number' && body.chat_id < 0);
}

/** sendMessage requests aimed at a private chat, such as command answers. */
export function privateSends(telegram: FakeBotApi): Record<string, unknown>[] {
  return telegram.sentMessages().filter((body) => typeof body.chat_id === 'number' && body.chat_id > 0);
}

export interface Paired {
  token: string;
  sessionId: string;
  pollSecret: string;
  tokenExpiresAt: string | null;
}

/** /start, the consent button and /pair CODE for one user, ending with the device token. */
export async function pairOwner(rig: Rig, user = OWNER): Promise<Paired> {
  const base = privateSends(rig.telegram).length;
  await rig.deliver(privateMessage({ updateId: nextUpdateId++, date: Math.floor(rig.clock.nowMs() / 1000), from: user, text: '/start' }));
  await waitFor('the consent notice', () => privateSends(rig.telegram).length >= base + 1);
  await rig.deliver(callbackQuery({ updateId: nextUpdateId++, date: Math.floor(rig.clock.nowMs() / 1000), from: user, data: 'consent:agree' }));
  await waitFor('the consent confirmation', () => privateSends(rig.telegram).length >= base + 2);

  const created = await rig.request<CreatePairingSessionResponse>('POST', '/v1/pairing/sessions', { body: { deviceLabel: 'local rig' } });
  if (created.status !== 201) throw new Error(`pairing session answered ${created.status}`);
  const before = await rig.request<PairingStatusResponse>('GET', `/v1/pairing/sessions/${created.body.sessionId}`, { token: created.body.pollSecret });
  if (before.body.status !== 'PENDING') throw new Error('a fresh pairing session must be PENDING');

  await rig.deliver(privateMessage({ updateId: nextUpdateId++, date: Math.floor(rig.clock.nowMs() / 1000), from: user, text: `/pair ${created.body.code}` }));
  await waitFor('the pairing confirmation', () => privateSends(rig.telegram).length >= base + 3);

  const ready = await rig.request<PairingStatusResponse>('GET', `/v1/pairing/sessions/${created.body.sessionId}`, { token: created.body.pollSecret });
  if (ready.body.status !== 'READY' || ready.body.token === null) throw new Error('pairing did not become READY');
  return { token: ready.body.token, sessionId: created.body.sessionId, pollSecret: created.body.pollSecret, tokenExpiresAt: ready.body.tokenExpiresAt };
}

/** An explicit /handoff@bot in the allowed topic. Returns the Telegram message id used. */
export async function sendHandoff(rig: Rig, text: string, user = OWNER): Promise<number> {
  const messageId = nextMessageId++;
  await rig.deliver(
    groupMessage({
      updateId: nextUpdateId++,
      date: Math.floor(rig.clock.nowMs() / 1000),
      messageId,
      chatId: GROUP_CHAT_ID,
      topicId: GROUP_TOPIC_ID,
      title: GROUP_TITLE,
      from: user,
      text: `/handoff@${BOT_USERNAME} ${text}`,
    }),
  );
  return messageId;
}

/** Edits an earlier handoff message. The text is sent as given, so it may or may not still be a handoff. */
export async function sendEdit(rig: Rig, messageId: number, text: string, user = OWNER): Promise<void> {
  await rig.deliver(
    groupMessage({ updateId: nextUpdateId++, messageId, date: Math.floor(rig.clock.nowMs() / 1000), chatId: GROUP_CHAT_ID, topicId: GROUP_TOPIC_ID, title: GROUP_TITLE, from: user, text, edited: true }),
  );
}

/** A message in the private chat with the bot, such as /forget. Waits for the bot's answer. */
export async function sendPrivate(rig: Rig, text: string, user = OWNER): Promise<void> {
  const base = privateSends(rig.telegram).length;
  await rig.deliver(privateMessage({ updateId: nextUpdateId++, date: Math.floor(rig.clock.nowMs() / 1000), from: user, text }));
  await waitFor('the bot answer', () => privateSends(rig.telegram).length > base);
}

/** /start and the consent button for one user, without pairing. */
export async function giveConsent(rig: Rig, user: typeof OWNER): Promise<void> {
  const base = privateSends(rig.telegram).length;
  await rig.deliver(privateMessage({ updateId: nextUpdateId++, date: Math.floor(rig.clock.nowMs() / 1000), from: user, text: '/start' }));
  await waitFor('the consent notice', () => privateSends(rig.telegram).length >= base + 1);
  await rig.deliver(callbackQuery({ updateId: nextUpdateId++, date: Math.floor(rig.clock.nowMs() / 1000), from: user, data: 'consent:agree' }));
  await waitFor('the consent confirmation', () => privateSends(rig.telegram).length >= base + 2);
}

export async function waitForInboxItem(rig: Rig, token: string): Promise<InboxResponse['items'][number]> {
  return waitFor('the handoff in the inbox', async () => {
    const inbox = await rig.request<InboxResponse>('GET', '/v1/inbox', { token });
    return inbox.body.items[0];
  });
}

export async function getItem(rig: Rig, token: string, itemId: string): Promise<ItemDetailResponse> {
  const reply = await rig.request<ItemDetailResponse>('GET', `/v1/items/${itemId}`, { token });
  if (reply.status !== 200) throw new Error(`item answered ${reply.status}`);
  return reply.body;
}

export async function draftTemplate(rig: Rig, token: string, itemId: string, templateId = 'ack_and_task'): Promise<ProposalDto> {
  const reply = await rig.request<TurnResponse>('POST', '/v1/turns', { token, body: { kind: 'TEMPLATE', itemId, templateId } });
  if (reply.status !== 200 || reply.body.status !== 'PROPOSAL') throw new Error(`turn answered ${reply.status}`);
  return reply.body.proposal;
}

export function confirmBody(proposal: ProposalDto): { revision: number; hash: string; nonce: string | null } {
  return { revision: proposal.revision, hash: proposal.canonicalHash, nonce: proposal.nonce };
}

export function confirm(rig: Rig, token: string, proposal: ProposalDto): Promise<JsonReply<ConfirmResponse>> {
  return rig.request<ConfirmResponse>('POST', `/v1/proposals/${proposal.id}/confirm`, { token, body: confirmBody(proposal) });
}

/** Waits until the receipt leaves PENDING, then returns it. */
export async function waitForReceipt(rig: Rig, token: string, receiptId: string): Promise<ReceiptDto> {
  return waitFor('a finished receipt', async () => {
    const reply = await rig.request<ReceiptDto>('GET', `/v1/receipts/${receiptId}`, { token });
    return reply.status === 200 && reply.body.outcome !== 'PENDING' ? reply.body : null;
  });
}

/** Pages the fake Notion service stored through POST /v1/pages. */
export function notionCreates(notion: FakeNotion): FakeNotion['requests'] {
  return notion.requests.filter((request) => request.method === 'POST' && request.path === '/v1/pages');
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
