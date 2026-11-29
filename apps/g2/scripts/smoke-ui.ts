import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAKE_ANTHROPIC_KEY, startFakeAnthropic } from '../../../src/adapters/anthropic/fake-server.ts';
import { DATA_SOURCE_ID, FAKE_TOKEN, startFakeNotion } from '../../../src/adapters/notion/fake-server.ts';
import { callbackQuery, groupMessage, privateMessage } from '../../../src/adapters/telegram/builders.ts';
import { createTelegramReplier } from '../../../src/adapters/telegram/index.ts';
import { startFakeBotApi } from '../../../src/adapters/telegram/fake-server.ts';
import { systemClock } from '../../../src/agsemo/core/clock.ts';
import type { Clock } from '../../../src/agsemo/core/ports.ts';
import { createApp } from '../../../apps/server/src/app.ts';
import { loadConfig } from '../../../apps/server/src/config.ts';
import { applyServerTimeouts } from '../../../apps/server/src/http/server.ts';
import { createLogger } from '../../../apps/server/src/log.ts';
import { decodeRgbaPng, litPixels } from '../src/png.ts';
import { futureDueFixture } from './smoke-ui-fixtures.ts';

// P0-11 and screen captures against the real simulator. The server is the real app on a temporary
// SQLite file with a fake Telegram Bot API, a fake Notion API and a fake Claude Messages API (the real
// planner and the real Claude adapter talk to it), all local, with synthetic data.
// A small proxy sits between the app and the server to count requests, so that "no write before the
// confirm gesture" is checked on the wire. Evidence goes to .smoke/ui-*. Nothing external is touched
// and the microphone is never opened.
//
// The run is split into several short simulator sessions. The simulator is a native window with a web
// view, and a web view in a window that is hidden or covered gets its timers throttled and, after about
// 80 seconds, suspended: the page then stops polling and the script waits for a screen that never comes.
// A fresh simulator per scenario group keeps every page well under that time, and every group starts from
// the server state (the app restores or pairs again), which shows that the server state, not the glasses, holds the inbox and the drafts. Two more
// things keep the run short without weakening a check:
//   - the server runs on a clock the script can move forward, so the 120 s draft expiry does not need a
//     real two minute wait. The server expires the draft on its own, the glasses only show what it says.
//   - the Telegram client of the server has a 3 s timeout (the production default is 10 s), so a Bot API
//     call that never answers ends UNKNOWN in seconds. The outcome mapping is the same.
// Two features of the P0 loop get their own checks: the due date question (the server answers NEEDS_CLARIFICATION
// and the glasses ask; a click answers "no due date") and the AI draft (the reply list offers it first only when
// the server says drafting is available). The planner is configured the way a deployment configures it, through
// PLANNER_PROVIDER, PLANNER_API_KEY and PLANNER_API_BASE_URL, and points at the local fake. The sessions that
// check the template flow hide the `aiDraft` flag in the item answer (a display fixture of the proxy), so the
// reply list there is the plain template list; the AI session shows the server's own answer.
// `--docs` copies the curated screenshots into docs/screens/ when every check passed.

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, '.smoke');
mkdirSync(outDir, { recursive: true });
// Screenshots of an earlier run are removed so the folder shows only this run.
for (const file of readdirSync(outDir)) if (/^ui-.*\.png$/.test(file)) rmSync(resolve(outDir, file));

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

/** What the fake model answers: a valid draft that names the issued reply target and the one evidence snippet. */
const AI_REPLY_TEXT = 'Thanks, I will send the pricing sheet to the Orion team.';
const AI_TASK_NAME = 'Send the pricing sheet to the Orion team';

interface Seen {
  method: string;
  path: string;
  status: number;
  at: number;
}

/** A turn request as it crossed the proxy, with what the server answered. */
interface TurnSeen {
  request: { kind?: string; itemId?: string; noDueDate?: boolean; templateId?: string };
  status: string;
  field: string | null;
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

/** Server clock that can be moved forward. Everything else about time stays real. */
const skew = { ms: 0 };
const skewedClock: Clock = {
  now: () => new Date(Date.now() + skew.ms),
  nowMs: () => Date.now() + skew.ms,
};

async function startBackend(vitePort: number) {
  const telegram = await startFakeBotApi({ token: BOT_TOKEN });
  const notion = await startFakeNotion();
  const claude = await startFakeAnthropic({ apiKey: FAKE_ANTHROPIC_KEY });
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
    PLANNER_PROVIDER: 'anthropic',
    PLANNER_API_KEY: FAKE_ANTHROPIC_KEY,
    PLANNER_API_BASE_URL: claude.baseUrl,
    PLANNER_TIMEOUT_MS: '10000',
    DEFAULT_TIMEZONE: 'Europe/Berlin',
  });
  const app = createApp({
    config,
    clock: skewedClock,
    logger: createLogger({ level: 'error', clock: systemClock }),
    adapters: {
      telegram: createTelegramReplier({
        botToken: BOT_TOKEN,
        apiBaseUrl: telegram.baseUrl,
        allowedChatId: String(GROUP.chatId),
        allowedThreadId: String(GROUP.topicId),
        timeoutMs: 3000,
      }),
    },
  });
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
  const tamper = { longReply: false, hideAiDraft: true };
  const turns: TurnSeen[] = [];
  let lastReceiptOutcome = '';
  let pairingCode: string | null = null;
  let pairingsIssued = 0;
  let inboxOrder: string[] = [];
  const proxy = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    const requestChunks: Buffer[] = [];
    req.on('data', (c: Buffer) => requestChunks.push(c));
    const upstream = httpRequest(
      { host: '127.0.0.1', port: serverPort, method: req.method, path: req.url, headers: req.headers },
      (answer) => {
        const chunks: Buffer[] = [];
        answer.on('data', (c: Buffer) => chunks.push(c));
        answer.on('end', () => {
          const body = Buffer.concat(chunks);
          const path = (req.url ?? '').split('?')[0] ?? '';
          if (req.method !== 'OPTIONS') seen.push({ method: req.method ?? '', path, status: answer.statusCode ?? 0, at: Date.now() });
          if (req.method === 'POST' && path === '/v1/pairing/sessions' && answer.statusCode === 201) {
            pairingCode = (JSON.parse(body.toString('utf8')) as { code: string }).code;
            pairingsIssued += 1;
          }
          if (req.method === 'GET' && path === '/v1/inbox' && answer.statusCode === 200) {
            inboxOrder = (JSON.parse(body.toString('utf8')) as { items: Array<{ summary: string }> }).items.map((i) => i.summary);
          }
          let out = body;
          if (req.method === 'POST' && path === '/v1/turns') {
            try {
              const sent = JSON.parse(Buffer.concat(requestChunks).toString('utf8')) as TurnSeen['request'];
              const answered = JSON.parse(body.toString('utf8')) as { status?: string; field?: string };
              turns.push({ request: sent, status: answered.status ?? '', field: answered.field ?? null });
            } catch {
              /* not JSON: the server rejected it, nothing to record */
            }
          }
          if (tamper.hideAiDraft && req.method === 'GET' && answer.statusCode === 200 && /^\/v1\/items\/[^/]+$/.test(path)) {
            const detail = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
            delete detail.aiDraft;
            out = Buffer.from(JSON.stringify(detail));
            answer.headers['content-length'] = String(out.length);
          }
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
    await claude.close();
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    apiBase: `http://127.0.0.1:${proxyPort}`,
    seen,
    telegram,
    notion,
    claude,
    tamper,
    turns,
    receiptOutcome: () => lastReceiptOutcome,
    code: () => pairingCode,
    pairingsIssued: () => pairingsIssued,
    lastRequestAt: () => seen[seen.length - 1]?.at ?? 0,
    /** Display fixture: Telegram ingestion leaves due_at unset, so set it on the stored item. */
    setDue(summaryPrefix: string, dueAt: string): void {
      const row = app.deps.db.prepare('SELECT id FROM work_items WHERE summary LIKE ?').get(`${summaryPrefix}%`) as { id: string } | undefined;
      if (row === undefined) throw new Error(`no stored item starts with: ${summaryPrefix}`);
      app.deps.db
        .prepare('UPDATE work_items SET due_at = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(dueAt, skewedClock.now().toISOString(), row.id);
    },
    /** Scripts the fake model: a valid draft for the item, bound to the item's issued reply target and its one evidence snippet. */
    queueAiDraft(summaryPrefix: string): void {
      const row = app.deps.db.prepare('SELECT targets_json FROM work_items WHERE summary LIKE ?').get(`${summaryPrefix}%`) as { targets_json: string } | undefined;
      if (row === undefined) throw new Error(`no stored item starts with: ${summaryPrefix}`);
      const targets = JSON.parse(row.targets_json) as Array<{ targetRef: string }>;
      const targetRef = targets[0]?.targetRef;
      if (targetRef === undefined) throw new Error('the stored item has no reply target');
      claude.behaviors.push({
        kind: 'text',
        text: JSON.stringify({
          replyText: AI_REPLY_TEXT,
          taskName: AI_TASK_NAME,
          dueCandidate: null,
          duePhrase: null,
          targetRef,
          ambiguityFlags: [],
          evidenceRefs: ['ev_1'],
          claims: [
            { text: 'The Orion team wants the pricing sheet', evidenceRef: 'ev_1', assumption: false },
            { text: 'The sheet is ready to send', evidenceRef: null, assumption: true },
          ],
          needsClarification: false,
        }),
        model: 'claude-opus-5-5',
        requestId: 'req_smoke_ai_1',
      });
    },
    inboxIndex: (prefix: string) => inboxOrder.findIndex((summary) => summary.startsWith(prefix)),
    inboxSize: () => inboxOrder.length,
    count: (method: string, pathPattern: RegExp) => seen.filter((s) => s.method === method && pathPattern.test(s.path)).length,
    async pairWith(code: string) {
      await deliver(privateMessage({ updateId: updateId++, from: OWNER, text: '/start' }));
      await deliver(callbackQuery({ updateId: updateId++, from: OWNER, data: 'consent:agree' }));
      await deliver(privateMessage({ updateId: updateId++, from: OWNER, text: `/pair ${code}` }));
    },
    async handoff(text: string) {
      const fixture = futureDueFixture(skewedClock.nowMs());
      await deliver(
        groupMessage({
          updateId: updateId++,
          messageId: messageId++,
          date: fixture.messageDate,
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

/** Screenshots written in this run, in order. */
const shots: string[] = [];
/** Console lines of every finished session, for ui-console.txt. */
const consoleLog: string[] = [];
const sessionTimes: string[] = [];

/** One simulator session: a fresh simulator window and a fresh page. */
interface Sim {
  label: string;
  child: ChildProcess;
  api: string;
  seenIds: number;
  lines: string[];
  logFrom: number;
  startedAt: number;
  pairingsAtStart: number;
}
let sim!: Sim;

async function drain(): Promise<void> {
  const res = await fetch(`${sim.api}/api/console?since_id=${Math.max(sim.seenIds, 0)}`);
  const body = (await res.json()) as { entries: ConsoleEntry[] };
  for (const entry of body.entries) {
    if (entry.id <= sim.seenIds) continue;
    sim.seenIds = entry.id;
    if (entry.message.startsWith('[agsemo]')) sim.lines.push(entry.message);
  }
}

let backendRef: Awaited<ReturnType<typeof startBackend>> | null = null;

async function waitLine(pattern: RegExp, from: number, timeoutMs = 15_000): Promise<string> {
  try {
    return await waitFor(
      `console ${pattern}`,
      async () => {
        await drain();
        return sim.lines.slice(from).find((l) => pattern.test(l));
      },
      timeoutMs,
    );
  } catch (error) {
    const quiet = backendRef === null || backendRef.lastRequestAt() === 0 ? 'never' : `${Math.round((Date.now() - backendRef.lastRequestAt()) / 1000)} s ago`;
    const age = Math.round((Date.now() - sim.startedAt) / 1000);
    throw new Error(`${error instanceof Error ? error.message : String(error)} (session ${sim.label}, page age ${age} s, last request through the proxy: ${quiet}, last screen: ${await currentScreen()})`);
  }
}

async function mark(): Promise<number> {
  await drain();
  return sim.lines.length;
}

async function currentScreen(): Promise<string> {
  await drain();
  const last = [...sim.lines].reverse().find((l) => l.startsWith('[agsemo] screen '));
  return last === undefined ? '' : last.replace('[agsemo] screen ', '');
}

async function shot(name: string): Promise<number> {
  const res = await fetch(`${sim.api}/api/screenshot/glasses`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const file = `ui-${name}.png`;
  writeFileSync(resolve(outDir, file), bytes);
  if (!shots.includes(file)) shots.push(file);
  return litPixels(decodeRgbaPng(bytes));
}

async function press(action: string, settleMs = 700): Promise<void> {
  const res = await fetch(`${sim.api}/api/input`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action }),
  });
  if (!res.ok) throw new Error(`input ${action} failed with ${res.status}`);
  await sleep(settleMs);
}

/** Text the simulator was asked to draw since the session started. */
const drawn = (needle: string, from: number = sim.logFrom): boolean => simulatorLog.slice(from).some((l) => l.includes(needle));

async function openSim(label: string, vitePort: number): Promise<void> {
  const autoPort = await freePort();
  const child = start('./node_modules/.bin/evenhub-simulator', [`http://localhost:${vitePort}`, '--automation-port', String(autoPort)]);
  sim = {
    label,
    child,
    api: `http://127.0.0.1:${autoPort}`,
    seenIds: -1,
    lines: [],
    logFrom: simulatorLog.length,
    startedAt: Date.now(),
    pairingsAtStart: backendRef?.pairingsIssued() ?? 0,
  };
  await waitFor('automation server', async () => ((await (await fetch(`${sim.api}/api/ping`)).text()).trim() === 'pong' ? true : undefined), 30_000);
  await waitLine(/app ready/, 0, 30_000);
  console.log(`-- session ${label} started`);
}

async function closeSim(): Promise<void> {
  await drain().catch(() => undefined);
  const seconds = Math.round((Date.now() - sim.startedAt) / 1000);
  sessionTimes.push(`${sim.label}: ${seconds} s`);
  console.log(`-- session ${sim.label} finished after ${seconds} s`);
  consoleLog.push(`--- session ${sim.label} ---`, ...sim.lines);
  const { child } = sim;
  const gone = new Promise<void>((r) => child.once('exit', () => r()));
  if (child.pid !== undefined && child.exitCode === null) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  await Promise.race([gone, sleep(5000)]);
}

/** Pairs through the fake bot chat when the app shows a pairing code that was issued in this session. */
async function pairNow(backend: NonNullable<typeof backendRef>): Promise<void> {
  await waitFor('a pairing code of this session', () => (backend.pairingsIssued() > sim.pairingsAtStart ? true : undefined), 20_000);
  const code = backend.code()!;
  await waitFor('the code on the glasses', () => (drawn(code) ? true : undefined), 20_000);
  await sleep(500);
  await backend.pairWith(code);
  await waitLine(/screen root/, 0, 30_000);
  await sleep(500);
}

/** Boots into root whatever the app restored: pairs again when the simulator did not keep the token. */
async function reachRoot(backend: NonNullable<typeof backendRef>): Promise<{ restoredToken: boolean }> {
  await sleep(1500);
  let restoredToken = true;
  for (let i = 0; i < 8; i += 1) {
    const screen = await currentScreen();
    if (screen.startsWith('root')) return { restoredToken };
    if (screen.startsWith('pairing')) {
      restoredToken = false;
      await pairNow(backend);
      continue;
    }
    if (screen.startsWith('preview')) throw new Error('the app came back on a preview, that would risk a confirm');
    const at = await mark();
    await press(screen.startsWith('receipt') || screen.startsWith('notice') ? 'click' : 'double_click', 900);
    await waitLine(/screen /, at, 10_000).catch(() => undefined);
    await sleep(400);
  }
  throw new Error('could not reach the root screen');
}

async function toInbox(backend: NonNullable<typeof backendRef>): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    const screen = await currentScreen();
    if (screen.startsWith('inbox')) return;
    if (screen.startsWith('preview')) throw new Error('refusing to leave a preview with a gesture that could reject the draft');
    if (screen.startsWith('pairing')) {
      await pairNow(backend);
      continue;
    }
    const at = await mark();
    if (screen.startsWith('root')) {
      await press('click');
      await waitLine(/screen inbox/, at);
      await sleep(500);
      return;
    }
    await press(screen.startsWith('receipt') || screen.startsWith('notice') ? 'click' : 'double_click', 900);
    await sleep(500);
  }
  throw new Error('could not reach the inbox');
}

// Opens an item from the inbox list by the start of its summary. The list highlight starts on the
// first row each time the page is rebuilt, so the app is driven the way a user would: down, then click.
async function openByPrefix(backend: NonNullable<typeof backendRef>, prefix: string): Promise<void> {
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
  const line = [...sim.lines].reverse().find((l) => l.startsWith('[agsemo] screen preview'));
  return Number(/page=(\d+)/.exec(line ?? '')?.[1] ?? '0');
}

async function toLastPage(): Promise<number> {
  let page = await previewPage();
  for (let i = 0; i < 12; i += 1) {
    await press('down', 700);
    const next = await previewPage();
    if (next === page) break;
    page = next;
  }
  return page;
}

async function main(): Promise<void> {
  const vitePort = await freePort();
  const backend = await startBackend(vitePort);
  backendRef = backend;

  start('./node_modules/.bin/vite', ['--port', String(vitePort), '--strictPort'], { AGSEMO_API_BASE: backend.apiBase });
  await waitFor('dev server', async () => ((await fetch(`http://localhost:${vitePort}/`)).ok ? true : undefined), 20_000);

  const ORION = 'Please send the Orion demo';
  const LONG = 'Prepare the full quarterly review pack';
  const VENUE = 'Confirm the venue booking';
  const LAUNCH = 'Share the launch checklist';
  const ROOM = 'Book the demo room';
  const PRICING = 'Please send the pricing sheet';
  const groupReplies = (): number => backend.telegram.sentMessages().filter((m) => m.chat_id === GROUP.chatId).length;
  const groupSendCalls = (): number => backend.telegram.callsTo('sendMessage').length;
  const confirms = (): number => backend.count('POST', /\/confirm$/);
  let at = 0;

  // =========================================================================
  // Session 1: pairing, root, inbox, the handoffs arrive
  // =========================================================================
  await openSim('1 pairing', vitePort);
  await waitFor('the pairing code', () => (backend.pairingsIssued() > sim.pairingsAtStart ? true : undefined), 20_000);
  await waitFor('the code on the glasses', () => (drawn(backend.code() ?? '-') ? true : undefined), 20_000);
  await sleep(600);
  const pairingPixels = await shot('01-pairing');
  record('screen pairing', pairingPixels > 0 && backend.code() !== null, `${pairingPixels} lit pixels, an 8-character code was issued: ${(backend.code() ?? '').length === 8}`);

  // Pair through the fake bot chat. The code never appears in a log or a URL.
  await backend.pairWith(backend.code()!);
  await waitLine(/screen root/, 0, 30_000);
  await sleep(500);
  record('screen root (empty inbox)', (await shot('02-root-empty')) > 0, 'paired, token kept by the app');

  // Inbox, empty.
  at = await mark();
  await press('click');
  await waitLine(/screen inbox/, at);
  await sleep(500);
  await shot('03-inbox-empty');
  await press('double_click');
  await waitLine(/screen root/, at);

  // Handoffs arrive.
  await backend.handoff('Please send the Orion demo before the customer review.');
  await backend.handoff(
    'Prepare the full quarterly review pack for the Orion customer, including the migration timeline, the open risks, the support plan and the budget summary, and send it to every stakeholder before the end of the week.',
  );
  await backend.handoff('Confirm the venue booking for the offsite.');
  await backend.handoff('Share the launch checklist with the team.');
  const roomDue = futureDueFixture(skewedClock.nowMs()).dueDate;
  await backend.handoff(`Book the demo room on ${roomDue}.`);
  // The room request has an explicit future date in its text. Separately, set a synthetic due_at on
  // the Orion item so its card and preview show an absolute date with its zone before draft parsing.
  const due = new Date(skewedClock.nowMs() + 3 * 86_400_000);
  due.setUTCHours(15, 0, 0, 0);
  backend.setDue(ORION, due.toISOString());
  await waitFor('root shows 5 items', async () => {
    await sleep(2200);
    return backend.inboxSize() === 5 ? true : undefined;
  }, 30_000);
  await sleep(2300);
  await shot('04-root');
  await closeSim();

  // =========================================================================
  // Session 2: click opens an item, drafting writes nothing, the confirm gesture, receipt SUCCEEDED
  // =========================================================================
  await openSim('2 confirm', vitePort);
  const restored = await reachRoot(backend);
  record('new session: the app pairs again and shows the server state', backend.inboxSize() === 5, `a new simulator and page, ${restored.restoredToken ? 'the stored token was reused' : 'the simulator kept no token, paired again'}, the inbox still lists ${backend.inboxSize()} items`);
  await sleep(2300);
  at = await mark();
  await press('click');
  await waitLine(/screen inbox/, at);
  await sleep(600);
  await shot('05-inbox-list');

  // P0-11: a click without eventType opens the selected item (a list click), nothing is written.
  const itemRequestsBefore = backend.count('GET', /^\/v1\/items\//);
  await openByPrefix(backend, ORION);
  record('P0-11 click without eventType opens the selected item', backend.count('GET', /^\/v1\/items\//) > itemRequestsBefore, 'screen detail after one click, item fetched');
  await shot('06-detail');
  await press('down');
  await shot('07-detail-related-tasks');
  await press('down');
  await shot('08-detail-related-tasks-2');
  await press('down');
  await shot('09-detail-evidence');
  await press('up');
  await press('up');
  await press('up');

  // Deeper screens go back, they do not exit.
  at = await mark();
  await press('double_click');
  await waitLine(/screen inbox/, at);
  record('P0-11 double click on a deeper screen goes back', !sim.lines.slice(at).some((l) => l.includes('effect shutdown')), 'detail -> inbox, no exit dialog');
  await openByPrefix(backend, ORION);

  // Templates, draft, preview.
  at = await mark();
  await press('click');
  await waitLine(/screen templates/, at);
  await sleep(500);
  await shot('10-templates');
  record(
    'reply list without AI drafting offers the templates only',
    drawn('"Got it, add a task", "Need time, add a task", "Ask for details", "Received"') && !drawn('AI draft'),
    'the server reports no AI drafting for this item (the proxy drops the flag from the item answer; the real no-planner server is covered by tests/e2e/ai-draft.test.ts), the list is the four templates and has no "AI draft" row',
  );
  at = await mark();
  await press('click');
  await waitLine(/screen preview page=0/, at, 20_000);
  await sleep(500);
  await shot('11-preview-1');
  record('P0-05 drafting writes nothing', confirms() === 0 && backend.notion.created.length === 0 && groupReplies() === 0, 'no confirm request, no Notion page, no Telegram reply in the group');

  // A long press on the first page does not confirm.
  await press('long_press', 900);
  await press('long_press_release', 500);
  record('P0-11 long press on a non-final preview page does not confirm', confirms() === 0, `confirm requests: ${confirms()}`);

  // Clicks page forward and never confirm.
  await press('click', 800);
  await shot('12-preview-last-due');
  const lastPage = await previewPage();
  record(
    'screen preview shows the task title and an absolute due date with its zone',
    drawn('Task: Follow up: Please send the Orion demo') && /Due: \w{3} \d{1,2}, \d{4}, \d{2}:\d{2} UTC[+-]\d{2}:\d{2} \(Europe\/Berlin\)/.test(simulatorLog.slice(sim.logFrom).join('\n')),
    'last preview page: the task title and a due line with date, time, offset and the Europe/Berlin zone',
  );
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
  await shot('13-receipt-succeeded');
  record(
    'P0-11 long press on the last preview page confirms once',
    confirms() === 1 && backend.notion.created.length === 1 && groupReplies() === 1,
    `confirm requests: ${confirms()}, Notion pages: ${backend.notion.created.length}, Telegram group replies: ${groupReplies()}`,
  );
  record('screen receipt SUCCEEDED', backend.receiptOutcome() === 'SUCCEEDED' && drawn('Notion: created') && drawn('Telegram: sent'), 'receipt shows "Notion: created" and "Telegram: sent"');
  await closeSim();

  // =========================================================================
  // Session 3: a long draft is paged by byte size, reject sends a cancel
  // =========================================================================
  await openSim('3 long draft', vitePort);
  await reachRoot(backend);
  await toInbox(backend);

  // The request says "before the end of the week": the server cannot turn that into one date, so it asks
  // instead of guessing. A long reply (display only: the proxy lengthens the text the glasses receive, the
  // server draft is not touched and is rejected below) shows the paging by byte size on the simulator.
  backend.tamper.longReply = true;
  await openByPrefix(backend, LONG);
  await shot('14-detail-long-request');
  const notionBeforeDue = backend.notion.created.length;
  const repliesBeforeDue = groupReplies();
  const confirmsBeforeDue = confirms();
  const turnsBeforeDue = backend.turns.length;
  const quiet = (): boolean => confirms() === confirmsBeforeDue && backend.notion.created.length === notionBeforeDue && groupReplies() === repliesBeforeDue;

  at = await mark();
  await press('click');
  await waitLine(/screen templates/, at);
  at = await mark();
  await press('click');
  await waitLine(/screen due_choice/, at, 20_000);
  await sleep(500);
  await shot('25-due-question');
  const asked = backend.turns[backend.turns.length - 1];
  record(
    'due question: an unclear due date shows the question and writes nothing',
    backend.turns.length === turnsBeforeDue + 1 &&
      asked?.status === 'NEEDS_CLARIFICATION' &&
      asked.field === 'DUE' &&
      asked.request.kind === 'TEMPLATE' &&
      asked.request.noDueDate === undefined &&
      drawn('Click: no due date') &&
      drawn('Double click: back') &&
      quiet(),
    `the server answered NEEDS_CLARIFICATION for the DUE field, the glasses show the question with "Click: no due date", no proposal, no confirm request, no Notion page, no Telegram reply`,
  );

  // A long press does not answer the question and does not write.
  await press('long_press', 900);
  await press('long_press_release', 500);
  record('due question: a long press neither answers nor writes', (await currentScreen()).startsWith('due_choice') && backend.turns.length === turnsBeforeDue + 1 && quiet(), 'still on the question, no second turn request, nothing written');

  // A double click goes back to the item and sends nothing.
  at = await mark();
  await press('double_click', 900);
  await waitLine(/screen detail/, at);
  record('due question: a double click goes back to the item', backend.turns.length === turnsBeforeDue + 1 && quiet(), 'due question -> detail, no turn request, nothing written');

  // Ask again and answer: a click means "no due date" and the same request is sent once more with noDueDate.
  await sleep(500);
  at = await mark();
  await press('click');
  await waitLine(/screen templates/, at);
  at = await mark();
  await press('click');
  await waitLine(/screen due_choice/, at, 20_000);
  await sleep(500);
  at = await mark();
  await press('click');
  await waitLine(/screen preview page=0/, at, 20_000);
  backend.tamper.longReply = false;
  await sleep(500);
  const answered = backend.turns[backend.turns.length - 1];
  record(
    'due question: a click answers "no due date" and leads to a preview',
    answered?.request.noDueDate === true &&
      answered.request.kind === 'TEMPLATE' &&
      answered.request.itemId === asked?.request.itemId &&
      answered.status === 'PROPOSAL' &&
      backend.turns.length === turnsBeforeDue + 3 &&
      quiet(),
    `the same request was sent again with noDueDate true (turn requests: ${backend.turns.length - turnsBeforeDue}), the server answered PROPOSAL, the preview opened, nothing written yet`,
  );
  await shot('15-preview-long-1');
  await press('down', 700);
  await shot('16-preview-long-2');
  const lastPageFrom = simulatorLog.length;
  const longLast = await toLastPage();
  await shot('17-preview-long-last');
  record(
    'due question: the last preview page says "No due date will be set" and nothing is written before the long press',
    drawn('No due date will be set', lastPageFrom) && drawn('Task: ', lastPageFrom) && quiet(),
    `last page (${longLast + 1}) shows the task title and "No due date will be set", confirm requests since the question: ${confirms() - confirmsBeforeDue}, Notion pages: ${backend.notion.created.length - notionBeforeDue}, Telegram replies: ${groupReplies() - repliesBeforeDue}`,
  );
  record('P0-11 a long draft is split into several pages, the last one carries the confirm gesture', longLast >= 2, `pages: ${longLast + 1}`);
  const confirmsBefore = confirms();
  await press('double_click', 900);
  await sleep(1000);
  record('rejecting a draft sends a cancel and no write', backend.count('POST', /\/cancel$/) === 1 && confirms() === confirmsBefore, `cancel requests: ${backend.count('POST', /\/cancel$/)}`);
  await shot('18-detail-after-reject');
  await closeSim();

  // =========================================================================
  // Session 4: PARTIAL and UNKNOWN receipts, then a draft is left waiting
  // =========================================================================
  await openSim('4 partial and unknown', vitePort);
  await reachRoot(backend);
  await toInbox(backend);

  // PARTIAL: Notion succeeds, Telegram refuses.
  await openByPrefix(backend, VENUE);
  await draft(0);
  backend.telegram.rejectNext(400, 'Bad Request: chat not found', 'sendMessage');
  await toLastPage();
  await sleep(700);
  at = await mark();
  const notionBeforePartial = backend.notion.created.length;
  await press('long_press', 900);
  await waitLine(/screen receipt/, at, 20_000);
  await press('long_press_release', 300);
  await waitFor('PARTIAL receipt', async () => {
    await sleep(1000);
    return backend.receiptOutcome() === 'PARTIAL' && drawn('Telegram: failed') ? true : undefined;
  }, 30_000);
  await sleep(1500);
  await shot('19-receipt-partial');
  record(
    'screen receipt PARTIAL',
    backend.notion.created.length === notionBeforePartial + 1 && drawn('Notion: created') && drawn('Telegram: failed'),
    'receipt shows "Notion: created" and "Telegram: failed", the Notion page exists and the reply was refused',
  );
  await press('click');
  await sleep(800);

  // UNKNOWN: Telegram accepts the request and never answers, the server stops waiting after 3 s.
  await openByPrefix(backend, LAUNCH);
  await draft(0);
  backend.telegram.hangNext('sendMessage');
  await toLastPage();
  await sleep(700);
  at = await mark();
  const sendCallsBefore = groupSendCalls();
  await press('long_press', 900);
  await waitLine(/screen receipt/, at, 20_000);
  await press('long_press_release', 300);
  await waitFor('UNKNOWN receipt', async () => {
    await sleep(1000);
    return backend.receiptOutcome() === 'UNKNOWN' && drawn('Telegram result unknown. Do not retry yet.') ? true : undefined;
  }, 30_000);
  await sleep(1500);
  await shot('20-receipt-unknown');
  await sleep(4000);
  record(
    'screen receipt UNKNOWN',
    drawn('Notion: created') && groupSendCalls() === sendCallsBefore + 1,
    'receipt shows "Telegram result unknown. Do not retry yet.", the reply was attempted once and not retried',
  );
  await press('click');
  await sleep(800);

  // A draft is left waiting for the next session.
  await openByPrefix(backend, ROOM);
  await draft(0);
  await shot('21-preview-before-expiry');
  await closeSim();

  // =========================================================================
  // Session 5: new session with a waiting draft, expiry, root exit dialog
  // =========================================================================
  await openSim('5 expiry and exit', vitePort);
  const confirmsAtRestart = confirms();
  const reached = await reachRoot(backend);
  await toInbox(backend);
  await openByPrefix(backend, ROOM);
  await shot('22-detail-waiting-draft');
  record(
    'new session never confirms a waiting draft',
    confirms() === confirmsAtRestart && !sim.lines.some((l) => l.includes('effect confirm')) && drawn('Draft waiting'),
    `the app came back on ${reached.restoredToken ? 'a stored token' : 'a new pairing'}, the draft is still waiting on the server, confirm requests since the new session: ${confirms() - confirmsAtRestart}`,
  );

  // The draft is left alone past its 120 s expiry (the server clock is moved forward, the server expires
  // it on its own and the glasses show what the server says). Nothing is written.
  at = await mark();
  await press('click');
  await waitLine(/screen (preview|templates)/, at, 20_000);
  if ((await currentScreen()).startsWith('templates')) await draft(0);
  await sleep(500);
  const confirmsBeforeExpiry = confirms();
  at = await mark();
  skew.ms += 121_000;
  await waitLine(/screen notice/, at, 30_000);
  await sleep(600);
  await shot('23-notice-expired');
  await press('long_press', 900);
  record('P0-08 a draft left alone expires on screen and nothing is written', confirms() === confirmsBeforeExpiry && drawn('The draft expired'), `server clock moved 121 s forward, notice on the glasses, confirm requests after expiry: ${confirms() - confirmsBeforeExpiry}`);
  await press('click');
  await sleep(600);

  // Root double click: the system exit dialog.
  for (let i = 0; i < 5 && !(await currentScreen()).startsWith('root'); i += 1) {
    await press('double_click', 900);
  }
  await waitLine(/screen root/, 0, 10_000);
  await sleep(600);
  await shot('24-root');
  at = await mark();
  const logFromExit = simulatorLog.length;
  await press('double_click', 900);
  await waitLine(/effect shutdown/, at, 10_000);
  await sleep(600);
  record(
    'P0-11 root double click shows the system exit dialog',
    simulatorLog.slice(logFromExit).some((l) => l.includes('ShutDownPageContainer')),
    'app called shutDownPageContainer(1), the simulator logged ShutDownPageContainer',
  );
  await closeSim();

  // =========================================================================
  // Session 6: AI draft. The server offers it, the fake model answers, one confirm writes once
  // =========================================================================
  // The proxy now shows the item answer as the server sent it, with the aiDraft flag. A new handoff keeps
  // the earlier sessions' inbox and counts as they were.
  backend.tamper.hideAiDraft = false;
  await backend.handoff('Please send the pricing sheet to the Orion team.');
  await openSim('6 AI draft', vitePort);
  await reachRoot(backend);
  await waitFor('the new handoff in the inbox', async () => {
    await sleep(2200);
    return backend.inboxIndex(PRICING) >= 0 ? true : undefined;
  }, 30_000);
  await toInbox(backend);
  await openByPrefix(backend, PRICING);
  const aiConfirmsBefore = confirms();
  const aiNotionBefore = backend.notion.created.length;
  const aiRepliesBefore = groupReplies();
  const modelCallsBefore = backend.claude.calls.length;

  at = await mark();
  await press('click');
  await waitLine(/screen templates/, at);
  await sleep(600);
  await shot('26-reply-list-ai');
  record(
    'AI draft row: the reply list offers "AI draft" first when the server supports it',
    /item_name: Some\(\["AI draft", "Got it, add a task", "Need time, add a task", "Ask for details", "Received"\]\)/.test(simulatorLog.slice(sim.logFrom).join('\n')) && backend.claude.calls.length === modelCallsBefore,
    'the list is "AI draft" then the four templates, the model was not called to show it',
  );

  backend.queueAiDraft(PRICING);
  at = await mark();
  await press('click');
  await waitLine(/screen preview page=0/, at, 30_000);
  await sleep(600);
  await shot('27-ai-preview');
  const aiCall = backend.claude.calls[backend.claude.calls.length - 1];
  record(
    'AI draft: the fake model was asked once, with the planner key and no real network',
    backend.claude.calls.length === modelCallsBefore + 1 && aiCall?.authorized === true && aiCall.path === '/v1/messages' && aiCall.method === 'POST',
    `one POST /v1/messages to the local fake (${backend.claude.baseUrl.replace(/:\d+$/, ':<port>')}), the key was accepted`,
  );
  const aiTurn = backend.turns[backend.turns.length - 1];
  record(
    'AI draft: the preview carries the AI label and the drafted text, nothing is written yet',
    aiTurn?.request.kind === 'AI_DRAFT' &&
      aiTurn.status === 'PROPOSAL' &&
      drawn('Written by AI. Read every line before you confirm.') &&
      /Review 1\/\d+ · AI draft/.test(simulatorLog.slice(sim.logFrom).join('\n')) &&
      confirms() === aiConfirmsBefore &&
      backend.notion.created.length === aiNotionBefore &&
      groupReplies() === aiRepliesBefore,
    'first preview page is titled "AI draft" and says "Written by AI. Read every line before you confirm.", with the claims the draft rests on, no confirm request, no write',
  );
  await press('down', 800);
  await shot('28-ai-preview-reply');
  record(
    'AI draft: the reply page shows the drafted text and its attribution',
    drawn(AI_REPLY_TEXT) && drawn('Sent by the agsemo bot on approval of'),
    'second preview page: the text the fake model wrote, then the attribution line the server adds',
  );
  const aiLast = await toLastPage();
  record('AI draft: the task page shows the drafted title', drawn(`Task: ${AI_TASK_NAME}`) && aiLast >= 2, `last page (${aiLast + 1}): the task title from the draft`);

  at = await mark();
  await sleep(600);
  await press('long_press', 900);
  await waitLine(/screen receipt/, at, 20_000);
  await press('long_press_release', 300);
  await waitFor('AI draft receipt', async () => {
    await sleep(1200);
    return backend.receiptOutcome() === 'SUCCEEDED' && groupReplies() > aiRepliesBefore ? true : undefined;
  }, 30_000);
  await sleep(2500);
  await shot('29-ai-receipt');
  const lastReply = backend.telegram.sentMessages().filter((m) => m.chat_id === GROUP.chatId).pop();
  const notionPage = backend.notion.created[backend.notion.created.length - 1];
  record(
    'AI draft: one long press writes exactly one Notion page and one Telegram reply',
    confirms() === aiConfirmsBefore + 1 &&
      backend.notion.created.length === aiNotionBefore + 1 &&
      groupReplies() === aiRepliesBefore + 1 &&
      JSON.stringify(notionPage).includes(AI_TASK_NAME) &&
      typeof lastReply?.text === 'string' &&
      lastReply.text.startsWith(AI_REPLY_TEXT) &&
      backend.claude.calls.length === modelCallsBefore + 1,
    `confirm requests: ${confirms() - aiConfirmsBefore}, Notion pages: ${backend.notion.created.length - aiNotionBefore}, Telegram group replies: ${groupReplies() - aiRepliesBefore}, model calls: ${backend.claude.calls.length - modelCallsBefore}`,
  );
  record('AI draft: receipt SUCCEEDED', backend.receiptOutcome() === 'SUCCEEDED' && drawn('Notion: created') && drawn('Telegram: sent'), 'receipt shows "Notion: created" and "Telegram: sent"');
  await closeSim();

  const t0 = backend.seen[0]?.at ?? 0;
  const requests = backend.seen.map((s) => `+${((s.at - t0) / 1000).toFixed(1)}s ${s.method} ${s.path.replace(/\/[0-9a-zA-Z_-]{20,}/g, '/:id')} ${s.status}`);
  writeFileSync(resolve(outDir, 'ui-requests.txt'), `${requests.join('\n')}\n`);
}

/**
 * Screens that go into docs/screens. Near or exact duplicates are left out: the second related-tasks page,
 * the first preview page again before the expiry, and the long request's detail card again after the reject.
 */
const CURATED_SKIP = new Set(['ui-08-detail-related-tasks-2.png', 'ui-18-detail-after-reject.png', 'ui-21-preview-before-expiry.png']);

function copyScreens(): void {
  const dest = resolve(root, 'docs', 'screens');
  mkdirSync(dest, { recursive: true });
  const wanted = shots.filter((f) => !CURATED_SKIP.has(f));
  for (const file of readdirSync(dest)) if (file.startsWith('ui-') && file.endsWith('.png') && !wanted.includes(file)) rmSync(resolve(dest, file));
  for (const file of wanted) copyFileSync(resolve(outDir, file), resolve(dest, file));
  console.log(`copied ${wanted.length} screenshots to docs/screens/`);
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`ui smoke aborted: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  if (sim !== undefined) {
    try {
      await drain();
      consoleLog.push(`--- aborted session ${sim.label} ---`, ...sim.lines);
    } catch {
      /* the simulator is gone */
    }
  }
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
  writeFileSync(resolve(outDir, 'ui-console.txt'), `${consoleLog.join('\n')}\n`);
  writeFileSync(resolve(outDir, 'ui-result.json'), `${JSON.stringify({ checks: results, sessions: sessionTimes }, null, 2)}\n`);
  writeFileSync(resolve(outDir, 'ui-process-log.txt'), `${simulatorLog.filter((l) => !/storage/i.test(l)).map((l) => l.replace(/[A-Za-z0-9_-]{24,}/g, '<redacted>')).join('\n')}\n`);
}
const allPassed = !failed && results.length > 0 && results.every((r) => r.ok);
if (allPassed && process.argv.includes('--docs')) copyScreens();
console.log(`${results.filter((r) => r.ok).length}/${results.length} checks passed`);
if (!allPassed) process.exit(1);
