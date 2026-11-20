// Local demo: the real server on a temporary SQLite file, talking to a fake Telegram Bot API and a fake
// Notion API that run in this process. Nothing leaves the machine, no real account or token is used,
// and the only data is synthetic: one demo user, one demo group and the synthetic Notion tasks.
//
//   npm run demo:local
//
// The prompt accepts commands that stand in for the Telegram user. The glasses (or the G2 simulator)
// talk to the printed API address like they would to a deployed server.

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type {
  ConfirmResponse,
  CreatePairingSessionResponse,
  InboxResponse,
  PairingStatusResponse,
  ProposalDto,
  ReceiptDto,
  TurnResponse,
} from '../contracts/api.types.ts';
import { DATA_SOURCE_ID, FAKE_TOKEN, startFakeNotion } from '../src/adapters/notion/fake-server.ts';
import type { FakeNotion } from '../src/adapters/notion/fake-server.ts';
import { callbackQuery, groupMessage, privateMessage } from '../src/adapters/telegram/builders.ts';
import { startFakeBotApi } from '../src/adapters/telegram/fake-server.ts';
import type { FakeBotApi } from '../src/adapters/telegram/fake-server.ts';
import { systemClock } from '../src/agsemo/core/clock.ts';
import { createApp } from '../apps/server/src/app.ts';
import type { App } from '../apps/server/src/app.ts';
import { loadConfig } from '../apps/server/src/config.ts';
import { applyServerTimeouts } from '../apps/server/src/http/server.ts';
import { createLogger } from '../apps/server/src/log.ts';

/** Synthetic identities. None of them refers to a real person, group or bot. */
export const DEMO = {
  owner: { id: 5_000_000_001, firstName: 'Demo Owner', username: 'demo_owner' },
  groupChatId: -1_001_000_000_001,
  groupTopicId: 77,
  groupTitle: 'Demo Group',
  botUsername: 'agsemo_demo_bot',
  botToken: '7000000001:AADemoLocalFakeTokenNotReal000000',
  webhookSecret: 'demo-local-webhook-secret',
  /** Origins of the Vite dev server that serves the G2 app for the simulator. */
  origins: ['http://localhost:5173', 'http://127.0.0.1:5173'],
} as const;

export interface DemoOptions {
  host?: string;
  port?: number;
  logLevel?: 'debug' | 'info' | 'warn' | 'error';
}

export interface Demo {
  baseUrl: string;
  telegram: FakeBotApi;
  notion: FakeNotion;
  app: App;
  /** Runs one prompt command and returns the lines to print. */
  run(line: string): Promise<string[]>;
  /** Lines describing what the fake providers received since the last call. */
  drain(): string[];
  close(): Promise<void>;
}

export const HELP = [
  'Commands (you play the Telegram user "Demo Owner"):',
  '  start             send /start to the bot in the private chat',
  '  agree             press the "I agree" consent button',
  '  glasses           create a pairing session like the glasses do and print its code',
  '  pair CODE         send /pair CODE in the private chat',
  '  poll              poll the pairing session once; the device token is kept for the commands below',
  '  handoff TEXT      send "/handoff@bot TEXT" in the allowed group topic',
  '  inbox             list the open items for the paired device',
  '  draft [TEMPLATE]  draft a proposal for the first item (default template: ack_and_task)',
  '  confirm           confirm the drafted proposal exactly as previewed',
  '  status            show the receipt and what the fake providers received',
  '  help | quit',
];

interface State {
  updateId: number;
  messageId: number;
  session: { id: string; secret: string } | null;
  token: string | null;
  proposal: ProposalDto | null;
  printedCalls: number;
  printedPages: number;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export async function startDemo(options: DemoOptions = {}): Promise<Demo> {
  // The demo has a fixed, published webhook secret, so anything that can reach it can forge updates.
  if (options.host !== undefined && !LOOPBACK_HOSTS.has(options.host)) {
    throw new RangeError('the local demo only listens on a loopback address (127.0.0.1, ::1 or localhost)');
  }
  const telegram = await startFakeBotApi({ token: DEMO.botToken });
  const notion = await startFakeNotion();
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-demo-'));

  const config = loadConfig({
    HOST: options.host ?? '127.0.0.1',
    PORT: String(options.port ?? 8787),
    DATABASE_PATH: join(dir, 'demo.db'),
    LOG_LEVEL: options.logLevel ?? 'warn',
    ALLOWLISTED_ORIGINS: DEMO.origins.join(','),
    WORKER_POLL_MS: '100',
    TELEGRAM_MODE: 'webhook',
    TELEGRAM_BOT_TOKEN: DEMO.botToken,
    TELEGRAM_BOT_USERNAME: DEMO.botUsername,
    TELEGRAM_WEBHOOK_SECRET: DEMO.webhookSecret,
    TELEGRAM_API_BASE_URL: telegram.baseUrl,
    TELEGRAM_ALLOWED_CHAT_ID: String(DEMO.groupChatId),
    TELEGRAM_ALLOWED_THREAD_ID: String(DEMO.groupTopicId),
    TELEGRAM_OWNER_USER_IDS: String(DEMO.owner.id),
    NOTION_TOKEN: FAKE_TOKEN,
    NOTION_API_BASE_URL: notion.baseUrl,
    NOTION_DATA_SOURCE_ID: DATA_SOURCE_ID,
  });
  const logger = createLogger({ level: config.logLevel, clock: systemClock });
  const app = createApp({ config, logger });
  await app.preflight();
  const server: Server = createServer(app.handler);
  applyServerTimeouts(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.http.port, config.http.host, resolve);
  });
  const address = server.address() as AddressInfo;
  const baseUrl = `http://${config.http.host}:${address.port}`;
  app.startBackground();

  const state: State = { updateId: 1, messageId: 100, session: null, token: null, proposal: null, printedCalls: 0, printedPages: 0 };

  async function call<T>(method: string, path: string, init: { token?: string | null; body?: unknown; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { ...init.headers };
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  }

  async function deliver(update: Record<string, unknown>): Promise<string> {
    const reply = await call('POST', '/v1/webhooks/telegram', {
      body: update,
      headers: { 'X-Telegram-Bot-Api-Secret-Token': DEMO.webhookSecret },
    });
    return reply.status === 200 ? 'sent to the bot' : `the webhook answered ${reply.status}`;
  }

  function drain(): string[] {
    const lines: string[] = [];
    const calls = telegram.calls;
    for (; state.printedCalls < calls.length; state.printedCalls += 1) {
      const entry = calls[state.printedCalls]!;
      if (entry.method !== 'sendMessage' || entry.body === null) continue;
      const where = typeof entry.body.chat_id === 'number' && entry.body.chat_id < 0 ? 'group' : 'private chat';
      lines.push(`[telegram] bot -> ${where}:`);
      for (const text of String(entry.body.text).split('\n')) lines.push(`    ${text}`);
    }
    for (; state.printedPages < notion.created.length; state.printedPages += 1) {
      const page = notion.created[state.printedPages] as { id: string; properties: { Name: { title: { plain_text: string }[] } } };
      lines.push(`[notion] page created: ${page.properties.Name.title[0]?.plain_text ?? ''} (${page.id})`);
    }
    return lines;
  }

  function need<T>(value: T | null, message: string): T {
    if (value === null) throw new Error(message);
    return value;
  }

  async function execute(line: string): Promise<string[]> {
    const [command = '', ...rest] = line.trim().split(/\s+/);
    const argument = line.trim().slice(command.length).trim();
    switch (command.toLowerCase()) {
      case '':
        return [];
      case 'help':
        return HELP;
      case 'start':
        return [await deliver(privateMessage({ updateId: state.updateId++, from: DEMO.owner, text: '/start' }))];
      case 'agree':
        return [await deliver(callbackQuery({ updateId: state.updateId++, from: DEMO.owner, data: 'consent:agree' }))];
      case 'glasses': {
        const created = await call<CreatePairingSessionResponse>('POST', '/v1/pairing/sessions', { body: {} });
        state.session = { id: created.body.sessionId, secret: created.body.pollSecret };
        return [`pairing code: ${created.body.code} (valid until ${created.body.expiresAt})`, `now type: pair ${created.body.code}`];
      }
      case 'pair': {
        if (rest.length === 0) return ['usage: pair CODE'];
        return [await deliver(privateMessage({ updateId: state.updateId++, from: DEMO.owner, text: `/pair ${rest[0]}` }))];
      }
      case 'poll': {
        const session = need(state.session, 'create a session first with: glasses');
        const reply = await call<PairingStatusResponse>('GET', `/v1/pairing/sessions/${session.id}`, { token: session.secret });
        if (reply.body.token !== null) state.token = reply.body.token;
        return [`pairing status: ${reply.body.status}${reply.body.token !== null ? ', device token received and kept for this demo' : ''}`];
      }
      case 'handoff': {
        if (argument === '') return ['usage: handoff TEXT'];
        return [
          await deliver(
            groupMessage({
              updateId: state.updateId++,
              messageId: state.messageId++,
              chatId: DEMO.groupChatId,
              topicId: DEMO.groupTopicId,
              title: DEMO.groupTitle,
              from: DEMO.owner,
              text: `/handoff@${DEMO.botUsername} ${argument}`,
            }),
          ),
        ];
      }
      case 'inbox': {
        const token = need(state.token, 'pair first: glasses, pair CODE, poll');
        const reply = await call<InboxResponse>('GET', '/v1/inbox', { token });
        if (reply.body.items.length === 0) return ['the inbox is empty'];
        return reply.body.items.map((item) => `${item.id}  ${item.status}  ${item.summary}  (${item.sourceLabel})`);
      }
      case 'draft': {
        const token = need(state.token, 'pair first: glasses, pair CODE, poll');
        const inbox = await call<InboxResponse>('GET', '/v1/inbox', { token });
        const item = need(inbox.body.items[0] ?? null, 'the inbox is empty, send a handoff first');
        const turn = await call<TurnResponse>('POST', '/v1/turns', {
          token,
          body: { kind: 'TEMPLATE', itemId: item.id, templateId: rest[0] ?? 'ack_and_task' },
        });
        if (turn.body.status !== 'PROPOSAL') return [`no proposal: ${JSON.stringify(turn.body)}`];
        state.proposal = turn.body.proposal;
        const lines = [`proposal ${turn.body.proposal.id} (${turn.body.proposal.state}), nothing has been sent yet:`];
        for (const step of turn.body.proposal.steps) {
          lines.push(step.type === 'notion.create_task' ? `  notion.create_task: ${step.title}` : '  telegram.reply:');
          if (step.type === 'telegram.reply') for (const text of step.text.split('\n')) lines.push(`      ${text}`);
        }
        return [...lines, 'now type: confirm'];
      }
      case 'confirm': {
        const token = need(state.token, 'pair first: glasses, pair CODE, poll');
        const proposal = need(state.proposal, 'draft a proposal first');
        const reply = await call<ConfirmResponse>('POST', `/v1/proposals/${proposal.id}/confirm`, {
          token,
          body: { revision: proposal.revision, hash: proposal.canonicalHash, nonce: proposal.nonce },
        });
        return [`confirm answered ${reply.status}: ${JSON.stringify(reply.body)}`, 'the worker runs in the background; type status in a moment'];
      }
      case 'status': {
        const lines = [`telegram sendMessage calls: ${telegram.callsTo('sendMessage').length}`, `notion pages created: ${notion.created.length}`];
        if (state.token !== null && state.proposal !== null) {
          const receipt = await call<ReceiptDto>('GET', `/v1/receipts/${state.proposal.id}`, { token: state.token });
          lines.push(`receipt: ${receipt.body.outcome}`);
          for (const step of receipt.body.steps) lines.push(`  ${step.type}: ${step.status}${step.providerRef === null ? '' : ` (${step.providerRef})`}`);
        }
        return lines;
      }
      default:
        return [`unknown command "${command}", type help`];
    }
  }

  return {
    baseUrl,
    telegram,
    notion,
    app,
    async run(line) {
      try {
        return await execute(line);
      } catch (error) {
        return [error instanceof Error ? error.message : String(error)];
      }
    },
    drain,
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

export function instructions(baseUrl: string): string[] {
  const port = new URL(baseUrl).port;
  return [
    'agsemo local demo. Everything here is a local fake with synthetic data.',
    '',
    `  API              ${baseUrl}`,
    `  fake Telegram    in-process Bot API, bot @${DEMO.botUsername}, group "${DEMO.groupTitle}" (topic ${DEMO.groupTopicId}), user "${DEMO.owner.firstName}"`,
    '  fake Notion      in-process, preloaded with the synthetic tasks from fixtures/notion',
    '  database         a temporary SQLite file, removed when you quit',
    '',
    'Drive it from the prompt below, in this order:',
    '  start, agree, glasses, pair CODE, poll, handoff Send the launch checklist to the team, inbox, draft, confirm, status',
    '',
    'Or point the G2 simulator at it instead of the glasses commands (in another terminal):',
    `  cd apps/g2 && AGSEMO_API_BASE=${baseUrl} npm run dev`,
    '  cd apps/g2 && npm run simulate',
    `  The server allows the origins ${DEMO.origins.join(' and ')} (the Vite dev server). Keep the port ${port} in AGSEMO_API_BASE.`,
    '  The simulator shows a pairing code: type "pair CODE" here, then "handoff ..." and use the glasses UI.',
    '',
    'Telegram bot messages and Notion pages appear here as they happen. Press Ctrl+C or type quit to stop.',
  ];
}

async function main(): Promise<void> {
  const demo = await startDemo({
    ...(process.env.HOST === undefined ? {} : { host: process.env.HOST }),
    ...(process.env.PORT === undefined ? {} : { port: Number(process.env.PORT) }),
  });
  for (const line of instructions(demo.baseUrl)) console.log(line);

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'demo> ' });
  const flush = () => {
    for (const line of demo.drain()) console.log(line);
  };
  const timer = setInterval(flush, 150);
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    rl.close();
    await demo.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());

  // Piped input closes the interface at end of file while earlier lines are still being handled.
  let inputClosed = false;
  rl.on('close', () => {
    inputClosed = true;
  });
  const prompt = () => {
    if (!inputClosed) rl.prompt();
  };

  prompt();
  for await (const line of rl) {
    if (/^\s*(quit|exit)\s*$/i.test(line)) break;
    for (const out of await demo.run(line)) console.log(out);
    await new Promise((resolve) => setTimeout(resolve, 250));
    flush();
    prompt();
  }
  await stop();
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
