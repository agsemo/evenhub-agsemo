// Helpers for the work item and proposal tests: a database with only the migrations those modules
// depend on, the identity services wired like app.ts wires them, local fakes for every adapter and
// a real HTTP listener with the inbox and proposal routes.

import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResolvedTarget, WorkItem } from '../../../../contracts/agsemo.types.ts';
import { createTestClock } from '../../../../src/agsemo/core/clock.ts';
import type { TestClock } from '../../../../src/agsemo/core/clock.ts';
import { newId } from '../../../../src/agsemo/core/ids.ts';
import type {
  AdapterResult,
  Logger,
  NotionCreateTaskRequest,
  NotionReadResult,
  NotionTaskSummary,
  PlannerInput,
  PlannerResult,
  TelegramReplyRequest,
  TranscribeRequest,
  TranscribeResult,
} from '../../../../src/agsemo/core/ports.ts';
import type { Adapters } from '../adapters.ts';
import type { AppDeps } from '../app.ts';
import { loadConfig } from '../config.ts';
import type { Config } from '../config.ts';
import { MIGRATIONS_DIR, openDatabase, runMigrations } from '../db.ts';
import type { Db } from '../db.ts';
import { applyServerTimeouts, createRequestHandler } from '../http/server.ts';
import { inboxRoutes } from '../routes/inbox.ts';
import { proposalRoutes } from '../routes/proposals.ts';
import { receiptRoutes } from '../routes/receipts.ts';
import { createConsentService } from './consent.ts';
import { createPrincipalDirectory } from './directory.ts';
import type { AuthContext, ConsentService, PrincipalDirectory, ProposalService, ReceiptService, SessionService, Services, WorkItemService } from './index.ts';
import { createProposalService } from './proposals.ts';
import { createReceiptService } from './receipts.ts';
import { createSessionService } from './sessions.ts';
import { createWorkItemService } from './work-items.ts';

const OWN_MIGRATIONS = /^(001|1\d\d|2\d\d)_.*\.sql$/;

export const CHAT_ID = '-1001234567890';
export const THREAD_ID = '77';

export interface Fakes {
  telegramCalls: TelegramReplyRequest[];
  notionCalls: NotionCreateTaskRequest[];
  notionReads: number;
  notionTasks: NotionTaskSummary[];
  /** Overrides the Notion read answer. Null: answer with `notionTasks`. */
  notionRead: (() => NotionReadResult) | null;
  planner: { handler: ((input: PlannerInput) => PlannerResult) | null; calls: PlannerInput[] };
  transcriber: { handler: ((request: TranscribeRequest) => TranscribeResult) | null; calls: TranscribeRequest[] };
}

export interface FlowOptions {
  env?: Record<string, string>;
}

export interface User {
  principalId: string;
  workspaceId: string;
  telegramUserId: string;
  token: string;
  auth: AuthContext;
}

export interface Flow {
  db: Db;
  clock: TestClock;
  config: Config;
  logger: Logger;
  /** Every logged event and its fields as one JSON string. */
  logs: string[];
  fakes: Fakes;
  adapters: Adapters;
  consent: ConsentService;
  directory: PrincipalDirectory;
  sessions: SessionService;
  workItems: WorkItemService;
  proposals: ProposalService;
  receipts: ReceiptService;
  addUser(options?: { telegramUserId?: string; name?: string | null; timezone?: string; workspaceId?: string }): User;
  addItem(owner: User, options?: ItemOptions): WorkItem;
  count(table: string, where?: string, ...params: (string | number)[]): number;
  close(): void;
}

export interface ItemOptions {
  messageId?: number;
  text?: string;
  revision?: number;
  dueAt?: string | null;
  targets?: ResolvedTarget[];
  sourceUrl?: string | null;
}

let sequence = 0;
const next = (): number => {
  sequence += 1;
  return sequence;
};

export function createFlow(options: FlowOptions = {}): Flow {
  const clock = createTestClock();
  const logs: string[] = [];
  const record = (event: string, fields?: Record<string, unknown>) => {
    logs.push(JSON.stringify({ event, fields }));
  };
  const logger: Logger = { debug: record, info: record, warn: record, error: record };
  const config = loadConfig({ DATABASE_PATH: ':memory:', ...options.env });

  const dir = mkdtempSync(join(tmpdir(), 'agsemo-work-'));
  for (const name of readdirSync(MIGRATIONS_DIR)) {
    if (OWN_MIGRATIONS.test(name)) copyFileSync(join(MIGRATIONS_DIR, name), join(dir, name));
  }
  const db = openDatabase(':memory:');
  runMigrations(db, clock, dir);
  rmSync(dir, { recursive: true, force: true });

  const fakes: Fakes = {
    telegramCalls: [],
    notionCalls: [],
    notionReads: 0,
    notionTasks: [],
    notionRead: null,
    planner: { handler: null, calls: [] },
    transcriber: { handler: null, calls: [] },
  };
  const ok = (providerRef: string): AdapterResult => ({ status: 'SUCCEEDED', providerRef, errorCode: null });
  const adapters: Adapters = {
    telegram: {
      sendReply: async (request) => {
        fakes.telegramCalls.push(request);
        return ok('1');
      },
    },
    notion: {
      createTask: async (request) => {
        fakes.notionCalls.push(request);
        return ok('page_1');
      },
    },
    notionContext: {
      listOpenTasks: async () => {
        fakes.notionReads += 1;
        return fakes.notionRead === null ? { ok: true, tasks: fakes.notionTasks } : fakes.notionRead();
      },
    },
    notionSchema: null,
    transcriber: {
      transcribe: async (request) => {
        fakes.transcriber.calls.push(request);
        return fakes.transcriber.handler === null
          ? { ok: false, errorCode: 'ADAPTER_NOT_CONFIGURED' }
          : fakes.transcriber.handler(request);
      },
    },
    planner: {
      plan: async (input) => {
        fakes.planner.calls.push(input);
        return fakes.planner.handler === null ? { ok: false, errorCode: 'ADAPTER_NOT_CONFIGURED' } : fakes.planner.handler(input);
      },
    },
  };

  const base = { db, clock, logger, config };
  const consent = createConsentService(base);
  const directory = createPrincipalDirectory(base);
  const sessions = createSessionService(base);
  const workItems = createWorkItemService({ ...base, notionContext: adapters.notionContext, directory });
  const proposals = createProposalService({
    ...base,
    consent,
    directory,
    workItems,
    planner: adapters.planner,
    transcriber: adapters.transcriber,
  });
  const receipts = createReceiptService(base);

  return {
    db,
    clock,
    config,
    logger,
    logs,
    fakes,
    adapters,
    consent,
    directory,
    sessions,
    workItems,
    proposals,
    receipts,

    addUser(opts = {}) {
      const n = next();
      const telegramUserId = opts.telegramUserId ?? String(2000 + n);
      const principalId = newId('prn');
      const workspaceId = opts.workspaceId ?? 'ws_demo';
      const at = clock.now().toISOString();
      db.prepare(
        `INSERT INTO principals (id, workspace_id, telegram_user_id, display_name, timezone, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(principalId, workspaceId, telegramUserId, opts.name === undefined ? 'Demo Owner' : opts.name, opts.timezone ?? 'Europe/Berlin', at, at);
      consent.grant(telegramUserId);
      const issued = sessions.issue(principalId);
      const auth = sessions.authenticate(issued.token);
      if (auth === null) throw new Error('a fresh session must authenticate');
      return { principalId, workspaceId, telegramUserId, token: issued.token, auth };
    },

    addItem(owner, opts = {}) {
      const n = next();
      const messageId = opts.messageId ?? 100 + n;
      const targets = opts.targets ?? [
        {
          targetRef: `tgt_${n}`,
          kind: 'telegram_chat',
          chatId: CHAT_ID,
          threadId: THREAD_ID,
          replyToMessageId: String(messageId),
          label: 'Orion team / handoff',
        },
      ];
      return workItems.createFromSource({
        ownerId: owner.principalId,
        event: {
          source: 'telegram',
          externalId: `${CHAT_ID}:${messageId}`,
          revision: opts.revision ?? 1,
          authorId: '3001',
          authorLabel: 'Alex',
          sourceLabel: 'Orion team',
          sourceUrl: opts.sourceUrl === undefined ? `https://t.me/c/1234567890/${messageId}` : opts.sourceUrl,
          allowedScope: { chatId: CHAT_ID, threadId: THREAD_ID },
          occurredAt: clock.now().toISOString(),
          text: opts.text ?? 'Please send the Orion demo by 16:00 today.',
        },
        targets,
        inboxUpdateId: null,
        dueAt: opts.dueAt ?? null,
      });
    },

    count(table, where = '1 = 1', ...params) {
      return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params) as { n: number }).n);
    },

    close: () => db.close(),
  };
}

export interface FlowServer {
  baseUrl: string;
  close(): Promise<void>;
}

/** A real HTTP listener with the inbox, proposal and receipt routes on top of the flow's services. */
export async function startFlowServer(flow: Flow): Promise<FlowServer> {
  const services = {
    consent: flow.consent,
    directory: flow.directory,
    sessions: flow.sessions,
    workItems: flow.workItems,
    proposals: flow.proposals,
    receipts: flow.receipts,
  } as unknown as Services;
  const deps: AppDeps = {
    config: flow.config,
    clock: flow.clock,
    logger: flow.logger,
    db: flow.db,
    adapters: flow.adapters,
    services,
    status: { telegramPolling: () => 'off' },
  };
  const handler = createRequestHandler({
    routes: [...inboxRoutes(deps), ...proposalRoutes(deps), ...receiptRoutes(deps)],
    allowedOrigins: [],
    authenticate: (token) => flow.sessions.authenticate(token),
    defaultBodyLimit: flow.config.http.bodyLimitBytes,
    clock: flow.clock,
    logger: flow.logger,
  });
  const server: Server = createServer(handler);
  applyServerTimeouts(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export interface Reply {
  status: number;
  headers: Headers;
  body: any;
}

export async function call(
  server: FlowServer,
  method: string,
  path: string,
  options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${server.baseUrl}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text === '' ? undefined : JSON.parse(text) };
}

/** A 16 kHz mono 16-bit PCM WAV of the given PCM length, base64 encoded. */
export function wavBase64(pcmBytes: number): string {
  const out = new Uint8Array(44 + pcmBytes);
  const view = new DataView(out.buffer);
  out.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + pcmBytes, true);
  out.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  out.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, pcmBytes, true);
  for (let i = 44; i < out.length; i += 1) out[i] = 1 + (i % 5);
  return Buffer.from(out).toString('base64');
}
