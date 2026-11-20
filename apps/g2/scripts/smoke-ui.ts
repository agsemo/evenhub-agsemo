import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_SOURCE_ID, FAKE_TOKEN, startFakeNotion } from '../../../src/adapters/notion/fake-server.ts';
import { callbackQuery, groupMessage, privateMessage } from '../../../src/adapters/telegram/builders.ts';
import { startFakeBotApi } from '../../../src/adapters/telegram/fake-server.ts';
import { systemClock } from '../../../src/agsemo/core/clock.ts';
import { createApp } from '../../../apps/server/src/app.ts';
import { loadConfig } from '../../../apps/server/src/config.ts';
import { applyServerTimeouts } from '../../../apps/server/src/http/server.ts';
import { createLogger } from '../../../apps/server/src/log.ts';
import { decodeRgbaPng, litPixels } from '../src/png.ts';

// P0-11 and screen captures against the real simulator. The server is the real app on a temporary
// SQLite file with a fake Telegram Bot API and a fake Notion API, all local, with synthetic data.
// A small proxy sits between the app and the server to count requests, so that "no write before the
// confirm gesture" is checked on the wire. Evidence goes to .smoke/ui-*. Nothing external is touched
// and the microphone is never opened.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, '.smoke');
mkdirSync(outDir, { recursive: true });

const children: ChildProcess[] = [];
const simulatorLog: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function stopProcesses(): void {
  for (const child of children) {
    if (child.pid === undefined || child.exitCode !== null) continue;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}
process.on('exit', stopProcesses);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    stopProcesses();
    process.exit(130);
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function start(command: string, args: string[], env: Record<string, string> = {}): ChildProcess {
  const child = spawn(command, args, {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, RUST_LOG: 'info', ...env },
  });
  children.push(child);
  const sink = (chunk: Buffer): void => {
    for (const line of chunk.toString('utf8').split('\n')) if (line.trim() !== '') simulatorLog.push(line);
  };
  child.stdout?.on('data', sink);
  child.stderr?.on('data', sink);
  return child;
}

async function waitFor<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch {
      /* not ready yet */
    }
    await sleep(200);
  }
  throw new Error(`timed out waiting for ${label}`);
}

// ---------------------------------------------------------------------------
// Local backend: real server, fake providers, request-counting proxy
// ---------------------------------------------------------------------------

const OWNER = { id: 5_000_000_001, firstName: 'Demo Owner', username: 'demo_owner' };
const GROUP = { chatId: -1_001_000_000_001, topicId: 77, title: 'Demo Group', bot: 'agsemo_demo_bot' };
const BOT_TOKEN = '7000000001:AADemoLocalFakeTokenNotReal000000';
const WEBHOOK_SECRET = 'demo-local-webhook-secret';

interface Seen {
  method: string;
  path: string;
  status: number;
}

const LONG_REPLY_TEXT = `${[
  'Thanks for sending this over. I have read the request and I will take care of the first part today.',
  'The migration timeline needs a second look with the support team, so I will book a short call tomorrow morning.',
  'The open risks list is complete, but two of the items still need an owner and a date.',
  'I will send the budget summary as soon as finance has signed it off, which should be before the end of the week.',
  'If anything changes before then I will write here right away.',
].join(' ')}\n\nSent by the agsemo bot on approval of Demo Owner.`;

/** Display fixture: lengthens the Telegram text of a proposal the glasses receive. The server is untouched. */
function lengthenReply(json: string): string {
  const parsed = JSON.parse(json) as { proposal?: { steps: Array<{ type: string; text?: string }> }; steps?: Array<{ type: string; text?: string }> };
  const steps = parsed.proposal?.steps ?? parsed.steps ?? [];
  for (const step of steps) if (step.type === 'telegram.reply') step.text = LONG_REPLY_TEXT;
  return JSON.stringify(parsed);
}

async function startBackend(vitePort: number) {
  const telegram = await startFakeBotApi({ token: BOT_TOKEN });
  const notion = await startFakeNotion();
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-g2-smoke-'));
  const origins = [`http://localhost:${vitePort}`, `http://127.0.0.1:${vitePort}`];
  const config = loadConfig({
    HOST: '127.0.0.1',
    PORT: '0',
    DATABASE_PATH: join(dir, 'smoke.db'),
    LOG_LEVEL: 'error',
    ALLOWLISTED_ORIGINS: origins.join(','),
    WORKER_POLL_MS: '100',
    TELEGRAM_MODE: 'webhook',
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_BOT_USERNAME: GROUP.bot,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_API_BASE_URL: telegram.baseUrl,
    TELEGRAM_ALLOWED_CHAT_ID: String(GROUP.chatId),
    TELEGRAM_ALLOWED_THREAD_ID: String(GROUP.topicId),
    TELEGRAM_OWNER_USER_IDS: String(OWNER.id),
    NOTION_TOKEN: FAKE_TOKEN,
    NOTION_API_BASE_URL: notion.baseUrl,
    NOTION_DATA_SOURCE_ID: DATA_SOURCE_ID,
  });
  const app = createApp({ config, logger: createLogger({ level: 'error', clock: systemClock }) });
  await app.preflight();
  const server: Server = createHttpServer(app.handler);
  applyServerTimeouts(server);
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const serverPort = (server.address() as AddressInfo).port;
  app.startBackground();

  const seen: Seen[] = [];
  const tamper = { longReply: false };
  let lastReceiptOutcome = '';
  let pairingCode: string | null = null;
  let inboxOrder: string[] = [];
  const proxy = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const upstream = httpRequest(
      { host: '127.0.0.1', port: serverPort, method: req.method, path: req.url, headers: req.headers },
      (answer) => {
        const chunks: Buffer[] = [];
        answer.on('data', (c: Buffer) => chunks.push(c));
        answer.on('end', () => {
          const body = Buffer.concat(chunks);
          const path = (req.url ?? '').split('?')[0] ?? '';
          if (req.method !== 'OPTIONS') seen.push({ method: req.method ?? '', path, status: answer.statusCode ?? 0 });
          if (req.method === 'POST' && path === '/v1/pairing/sessions' && answer.statusCode === 201) {
            pairingCode = (JSON.parse(body.toString('utf8')) as { code: string }).code;
          }
          if (req.method === 'GET' && path === '/v1/inbox' && answer.statusCode === 200) {
            inboxOrder = (JSON.parse(body.toString('utf8')) as { items: Array<{ summary: string }> }).items.map((i) => i.summary);
          }
          let out = body;
          if (/^\/v1\/receipts\//.test(path) && answer.statusCode === 200) {
            lastReceiptOutcome = (JSON.parse(body.toString('utf8')) as { outcome: string }).outcome;
          }
          if (tamper.longReply && answer.statusCode === 200 && (path === '/v1/turns' || /^\/v1\/proposals\/[^/]+$/.test(path))) {
            out = Buffer.from(lengthenReply(body.toString('utf8')));
            answer.headers['content-length'] = String(out.length);
          }
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          res.end(out);
        });
      },
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  await new Promise<void>((resolveListen, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolveListen);
  });
  const proxyPort = (proxy.address() as AddressInfo).port;

  let updateId = 1;
  let messageId = 100;
  const deliver = async (update: Record<string, unknown>): Promise<void> => {
    const res = await fetch(`http://127.0.0.1:${serverPort}/v1/webhooks/telegram`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
      body: JSON.stringify(update),
    });
    if (res.status !== 200) throw new Error(`webhook answered ${res.status}`);
  };

  cleanups.push(async () => {
    proxy.closeAllConnections();
    await new Promise<void>((r) => proxy.close(() => r()));
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await app.close();
    await telegram.close();
    await notion.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    apiBase: `http://127.0.0.1:${proxyPort}`,
    seen,
    telegram,
    notion,
    tamper,
    receiptOutcome: () => lastReceiptOutcome,
    code: () => pairingCode,
    inboxIndex: (prefix: string) => inboxOrder.findIndex((summary) => summary.startsWith(prefix)),
    inboxSize: () => inboxOrder.length,
    count: (method: string, pathPattern: RegExp) => seen.filter((s) => s.method === method && pathPattern.test(s.path)).length,
    async pairWith(code: string) {
      await deliver(privateMessage({ updateId: updateId++, from: OWNER, text: '/start' }));
      await deliver(callbackQuery({ updateId: updateId++, from: OWNER, data: 'consent:agree' }));
      await deliver(privateMessage({ updateId: updateId++, from: OWNER, text: `/pair ${code}` }));
    },
    async handoff(text: string) {
      await deliver(
        groupMessage({
          updateId: updateId++,
          messageId: messageId++,
          chatId: GROUP.chatId,
          topicId: GROUP.topicId,
          title: GROUP.title,
          from: OWNER,
          text: `/handoff@${GROUP.bot} ${text}`,
        }),
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Simulator driving
// ---------------------------------------------------------------------------

interface ConsoleEntry {
  id: number;
  message: string;
}

const results: Array<{ id: string; ok: boolean; detail: string }> = [];
function record(id: string, ok: boolean, detail: string): void {
  results.push({ id, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${detail}`);
}

async function main(): Promise<void> {
  const vitePort = await freePort();
  const autoPort = await freePort();
  const sim = `http://127.0.0.1:${autoPort}`;
  const backend = await startBackend(vitePort);

  start('./node_modules/.bin/vite', ['--port', String(vitePort), '--strictPort'], { AGSEMO_API_BASE: backend.apiBase });
  await waitFor('dev server', async () => ((await fetch(`http://localhost:${vitePort}/`)).ok ? true : undefined), 20_000);
  start('./node_modules/.bin/evenhub-simulator', [`http://localhost:${vitePort}`, '--automation-port', String(autoPort)]);
  await waitFor('automation server', async () => ((await (await fetch(`${sim}/api/ping`)).text()).trim() === 'pong' ? true : undefined), 30_000);

  let seenIds = -1;
  const lines: string[] = [];
  async function drain(): Promise<void> {
    const res = await fetch(`${sim}/api/console?since_id=${Math.max(seenIds, 0)}`);
    const body = (await res.json()) as { entries: ConsoleEntry[] };
    for (const entry of body.entries) {
      if (entry.id <= seenIds) continue;
      seenIds = entry.id;
      if (entry.message.startsWith('[agsemo]')) lines.push(entry.message);
    }
  }
  async function waitLine(pattern: RegExp, from: number, timeoutMs = 15_000): Promise<string> {
    return waitFor(`console ${pattern}`, async () => {
      await drain();
      return lines.slice(from).find((l) => pattern.test(l));
    }, timeoutMs);
  }
  const mark = async (): Promise<number> => {
    await drain();
    return lines.length;
  };
  async function shot(name: string): Promise<number> {
    const res = await fetch(`${sim}/api/screenshot/glasses`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    writeFileSync(resolve(outDir, `ui-${name}.png`), bytes);
    return litPixels(decodeRgbaPng(bytes));
  }
  async function press(action: string, settleMs = 700): Promise<void> {
    const res = await fetch(`${sim}/api/input`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action }),
    });
    if (!res.ok) throw new Error(`input ${action} failed with ${res.status}`);
    await sleep(settleMs);
  }
  const receiptOutcome = async (): Promise<string> => backend.receiptOutcome();
  const currentScreen = async (): Promise<string> => {
    await drain();
    const last = [...lines].reverse().find((l) => l.startsWith('[agsemo] screen '));
    return last === undefined ? '' : last.replace('[agsemo] screen ', '');
  };

  await waitLine(/app ready/, 0, 30_000);
  const pairingPixels = await shot('01-pairing');
  record('screen pairing', pairingPixels > 0 && backend.code() !== null, `${pairingPixels} lit pixels, an 8-character code was issued: ${(backend.code() ?? '').length === 8}`);

  // Pair through the fake bot chat. The code never appears in a log or a URL.
  await backend.pairWith(backend.code()!);
  await waitLine(/screen root/, 0, 30_000);
  await sleep(500);
  record('screen root (empty inbox)', (await shot('02-root-empty')) > 0, 'paired, token kept by the app');

  // Inbox, empty.
  let at = await mark();
  await press('click');
  await waitLine(/screen inbox/, at);
  await sleep(500);
  await shot('03-inbox-empty');
  await press('double_click');
  await waitLine(/screen root/, at);

  // Handoffs arrive.
  const ORION = 'Please send the Orion demo';
  const LONG = 'Prepare the full quarterly review pack';
  const VENUE = 'Confirm the venue booking';
  const LAUNCH = 'Share the launch checklist';
  const ROOM = 'Book the demo room';
  await backend.handoff('Please send the Orion demo by 16:00 today.');
  await backend.handoff(
    'Prepare the full quarterly review pack for the Orion customer, including the migration timeline, the open risks, the support plan and the budget summary, and send it to every stakeholder before the end of the week.',
  );
  await backend.handoff('Confirm the venue booking for the offsite.');
  await backend.handoff('Share the launch checklist with the team.');
  await backend.handoff('Book the demo room for Friday.');
  await waitFor('root shows 5 items', async () => {
    await sleep(2200);
    return backend.inboxSize() === 5 ? true : undefined;
  }, 30_000);
  await sleep(2300);
  await shot('04-root');

  const groupReplies = (): number => backend.telegram.sentMessages().filter((m) => m.chat_id === GROUP.chatId).length;
  const confirms = (): number => backend.count('POST', /\/confirm$/);

  // Opens an item from the inbox list by the start of its summary. The list highlight starts on the
  // first row each time the page is rebuilt, so the app is driven the way a user would: down, then click.
  async function openByPrefix(prefix: string): Promise<void> {
    await sleep(2300);
    const index = backend.inboxIndex(prefix);
    if (index < 0) throw new Error(`item not in the inbox: ${prefix}`);
    for (let i = 0; i < index; i += 1) await press('down', 400);
    const from = await mark();
    await press('click');
    await waitLine(/screen detail page=0/, from);
    await sleep(400);
  }
  async function draft(templateIndex: number): Promise<void> {
    let from = await mark();
    await press('click');
    await waitLine(/screen templates/, from);
    for (let i = 0; i < templateIndex; i += 1) await press('down', 400);
    from = await mark();
    await press('click');
    await waitLine(/screen preview page=0/, from, 20_000);
    await sleep(500);
  }
  async function previewPage(): Promise<number> {
    await drain();
    const line = [...lines].reverse().find((l) => l.startsWith('[agsemo] screen preview'));
    return Number(/page=(\d+)/.exec(line ?? '')?.[1] ?? '0');
  }
  async function toLastPage(): Promise<number> {
    let page = await previewPage();
    for (let i = 0; i < 12; i += 1) {
      const next = await (async () => {
        await press('down', 700);
        return previewPage();
      })();
      if (next === page) break;
      page = next;
    }
    return page;
  }

  // P0-11: a click without eventType opens the selected item (a list click), nothing is written.
  at = await mark();
  await press('click');
  await waitLine(/screen inbox/, at);
  await sleep(600);
  await shot('05-inbox-list');
  const itemRequestsBefore = backend.count('GET', /^\/v1\/items\//);
  await openByPrefix(ORION);
  record('P0-11 click without eventType opens the selected item', backend.count('GET', /^\/v1\/items\//) > itemRequestsBefore, 'screen detail after one click, item fetched');
  await shot('06-detail-1');
  await press('down');
  await shot('07-detail-2-related-tasks');
  await press('down');
  await shot('08-detail-3-related-tasks');
  await press('down');
  await shot('08b-detail-4-evidence');
  await press('up');
  await press('up');
  await press('up');

  // Deeper screens go back, they do not exit.
  at = await mark();
  await press('double_click');
  await waitLine(/screen inbox/, at);
  record('P0-11 double click on a deeper screen goes back', !lines.slice(at).some((l) => l.includes('effect shutdown')), 'detail -> inbox, no exit dialog');
  await openByPrefix(ORION);

  // Templates, draft, preview.
  at = await mark();
  await press('click');
  await waitLine(/screen templates/, at);
  await sleep(500);
  await shot('09-templates');
  at = await mark();
  await press('click');
  await waitLine(/screen preview page=0/, at, 20_000);
  await sleep(500);
  await shot('10-preview-1');
  record('P0-05 drafting writes nothing', confirms() === 0 && backend.notion.created.length === 0 && groupReplies() === 0, 'no confirm request, no Notion page, no Telegram reply in the group');

  // A long press on the first page does not confirm.
  await press('long_press', 900);
  await press('long_press_release', 500);
  record('P0-11 long press on a non-final preview page does not confirm', confirms() === 0, `confirm requests: ${confirms()}`);

  // Clicks page forward and never confirm.
  await press('click', 800);
  await shot('11-preview-2-last');
  const lastPage = await previewPage();
  await press('click', 800);
  await press('click', 800);
  record(
    'P0-11 a click never confirms',
    confirms() === 0 && backend.notion.created.length === 0 && groupReplies() === 0,
    `clicked through to the last page (${lastPage + 1}) and again, confirm requests: ${confirms()}`,
  );

  // Long press on the last page confirms exactly once.
  at = await mark();
  await sleep(600);
  await press('long_press', 900);
  await waitLine(/screen receipt/, at, 20_000);
  await press('long_press_release', 300);
  await waitFor('Telegram reply', async () => {
    await sleep(1500);
    return groupReplies() > 0 ? true : undefined;
  }, 20_000);
  await sleep(2500);
  await shot('12-receipt-succeeded');
  record(
    'P0-11 long press on the last preview page confirms once',
    confirms() === 1 && backend.notion.created.length === 1 && groupReplies() === 1,
    `confirm requests: ${confirms()}, Notion pages: ${backend.notion.created.length}, Telegram group replies: ${groupReplies()}`,
  );

  // Back to the inbox from the receipt.
  at = await mark();
  await press('click');
  await waitLine(/screen inbox/, at);

  // A long reply (display only: the proxy lengthens the text the glasses receive, the server draft is
  // not touched and is rejected below) shows the paging by byte size on the simulator.
  backend.tamper.longReply = true;
  await openByPrefix(LONG);
  await shot('13-detail-long-request');
  await draft(0);
  backend.tamper.longReply = false;
  await shot('14-preview-long-1');
  await press('down', 700);
  await shot('15-preview-long-2');
  const longLast = await toLastPage();
  await shot('16-preview-long-last');
  record('P0-11 a long draft is split into several pages, the last one carries the confirm gesture', longLast >= 2, `pages: ${longLast + 1}`);
  const confirmsBefore = confirms();
  await press('double_click', 900);
  await sleep(1000);
  record('rejecting a draft sends a cancel and no write', backend.count('POST', /\/cancel$/) === 1 && confirms() === confirmsBefore, `cancel requests: ${backend.count('POST', /\/cancel$/)}`);
  await shot('17-detail-after-reject');
  at = await mark();
  await press('double_click');
  await waitLine(/screen inbox/, at);

  // PARTIAL: Notion succeeds, Telegram refuses.
  await openByPrefix(VENUE);
  await draft(0);
  backend.telegram.rejectNext(400, 'Bad Request: chat not found');
  await toLastPage();
  await sleep(700);
  at = await mark();
  await press('long_press', 900);
  await waitLine(/screen receipt/, at, 20_000);
  await press('long_press_release', 300);
  await waitFor('PARTIAL receipt', async () => {
    await sleep(1500);
    return backend.notion.created.length >= 2 ? true : undefined;
  }, 20_000);
  await sleep(3500);
  await shot('18-receipt-partial');
  await press('click');
  await sleep(800);

  // UNKNOWN: Telegram accepts the request and never answers.
  await openByPrefix(LAUNCH);
  await draft(0);
  backend.telegram.hangNext();
  await toLastPage();
  await sleep(700);
  at = await mark();
  await press('long_press', 900);
  await waitLine(/screen receipt/, at, 20_000);
  await press('long_press_release', 300);
  await waitFor('UNKNOWN receipt', async () => {
    await sleep(2000);
    await drain();
    return (await shot('19-receipt-unknown')) > 0 && backend.seen.some((s) => s.method === 'GET' && /^\/v1\/receipts\//.test(s.path)) && (await receiptOutcome()) === 'UNKNOWN' ? true : undefined;
  }, 90_000);
  await press('click');
  await sleep(800);

  // A draft that is left alone expires: the preview turns into a notice and nothing is written.
  await openByPrefix(ROOM);
  await draft(0);
  const confirmsBeforeExpiry = confirms();
  await shot('20-preview-before-expiry');
  at = await mark();
  await waitLine(/screen notice/, at, 150_000);
  await sleep(600);
  await shot('21-notice-expired');
  await press('long_press', 900);
  record('P0-08 a draft left alone expires on screen and nothing is written', confirms() === confirmsBeforeExpiry, `confirm requests after expiry: ${confirms() - confirmsBeforeExpiry}`);
  await press('click');
  await sleep(600);

  // Root double click: the system exit dialog.
  for (let i = 0; i < 5 && !(await currentScreen()).startsWith('root'); i += 1) {
    await press('double_click', 900);
  }
  await waitLine(/screen root/, 0, 10_000);
  await sleep(600);
  await shot('22-root');
  at = await mark();
  await press('double_click', 900);
  await waitLine(/effect shutdown/, at, 10_000);
  await sleep(600);
  await shot('23-exit-dialog');
  record(
    'P0-11 root double click shows the system exit dialog',
    simulatorLog.some((l) => l.includes('ShutDownPageContainer')),
    'app called shutDownPageContainer(1), the simulator logged ShutDownPageContainer',
  );

  const requests = backend.seen.map((s) => `${s.method} ${s.path.replace(/\/[0-9a-zA-Z_-]{20,}/g, '/:id')} ${s.status}`);
  writeFileSync(resolve(outDir, 'ui-requests.txt'), `${requests.join('\n')}\n`);
  writeFileSync(resolve(outDir, 'ui-console.txt'), `${lines.join('\n')}\n`);
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`ui smoke aborted: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
} finally {
  stopProcesses();
  await sleep(500);
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch {
      /* best effort */
    }
  }
  writeFileSync(resolve(outDir, 'ui-result.json'), `${JSON.stringify({ checks: results }, null, 2)}\n`);
  writeFileSync(resolve(outDir, 'ui-process-log.txt'), `${simulatorLog.filter((l) => !/storage/i.test(l)).map((l) => l.replace(/[A-Za-z0-9_-]{24,}/g, '<redacted>')).join('\n')}\n`);
}
if (failed || results.some((r) => !r.ok) || results.length === 0) process.exit(1);
