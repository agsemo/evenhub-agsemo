// A fake Telegram Bot API over local HTTP, for tests. It records every call and can be scripted to
// reject (4xx), rate limit (429), fail (5xx), hang until the client times out, or drop the connection.
// It also serves a small update queue for getUpdates and a configurable webhook URL for getWebhookInfo.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedCall {
  method: string;
  /** The bot token taken from the URL path. */
  token: string;
  /** The body exactly as received. */
  rawBody: string;
  /** The parsed JSON body, or null when it was not JSON. */
  body: Record<string, unknown> | null;
}

export type Behavior =
  | { kind: 'ok' }
  | { kind: 'status'; status: number; description?: string; retryAfter?: number; parameters?: Record<string, unknown> }
  /** Accept the request and never answer. */
  | { kind: 'hang' }
  /** Close the socket without a response. */
  | { kind: 'drop' }
  /** Answer 200 with a body that is not a valid Bot API response. */
  | { kind: 'garbage' };

export interface FakeBotApiOptions {
  /** Requests whose path carries another token get 401. Default: any token is accepted. */
  token?: string;
  /** First message_id handed out by sendMessage. Default 1001. */
  firstMessageId?: number;
  /** Upper bound for a getUpdates long poll in milliseconds, whatever `timeout` says. Default 200. */
  maxLongPollMs?: number;
  /** Identity answered by getMe. Defaults: id 7000000001, username agsemo_test_bot. */
  bot?: { id?: number; username?: string; canReadAllGroupMessages?: boolean };
}

/** What a setWebhook call registered. */
export interface FakeWebhook {
  url: string;
  secretToken: string | null;
  allowedUpdates: string[] | null;
  dropPendingUpdates: boolean;
}

export interface FakeBotApi {
  readonly baseUrl: string;
  /** Every call in arrival order, including ones that were scripted to fail. */
  readonly calls: readonly RecordedCall[];
  callsTo(method: string): RecordedCall[];
  /** sendMessage bodies that were accepted. */
  sentMessages(): Record<string, unknown>[];
  /** Behaviors for the next calls of a method, consumed in order. Use '*' for any method. */
  script(method: string, ...behaviors: Behavior[]): void;
  rejectNext(status?: number, description?: string, method?: string): void;
  rateLimitNext(retryAfter?: number, method?: string): void;
  serverErrorNext(status?: number, method?: string): void;
  hangNext(method?: string): void;
  dropNext(method?: string): void;
  /** Queues an update for getUpdates and returns it. An update_id is assigned unless the update has one. */
  enqueueUpdate(update: Record<string, unknown>): Record<string, unknown>;
  /** Makes getUpdates answer 409 and getWebhookInfo report this URL. Empty string clears it. */
  setWebhookUrl(url: string): void;
  /** Update ids confirmed so far through the getUpdates offset. */
  confirmedThrough(): number;
  /** The registration made through setWebhook, or null when none is active. */
  webhook(): FakeWebhook | null;
  /** The command list stored by setMyCommands, or null when none was set. */
  commands(): { command: string; description: string }[] | null;
  reset(): void;
  close(): Promise<void>;
}

const PATH = /^\/bot([^/]+)\/([A-Za-z]+)$/;

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function startFakeBotApi(options: FakeBotApiOptions = {}): Promise<FakeBotApi> {
  const calls: RecordedCall[] = [];
  const scripts = new Map<string, Behavior[]>();
  const firstMessageId = options.firstMessageId ?? 1001;
  let nextMessageId = firstMessageId;
  let nextUpdateId = 100_000;
  let queue: Record<string, unknown>[] = [];
  let confirmed = 0;
  let webhookUrl = '';
  let webhook: FakeWebhook | null = null;
  let commands: { command: string; description: string }[] | null = null;
  const bot = { id: 7_000_000_001, username: 'agsemo_test_bot', canReadAllGroupMessages: false, ...options.bot };
  const maxLongPollMs = options.maxLongPollMs ?? 200;
  const waiters = new Set<() => void>();

  const nextBehavior = (method: string): Behavior => {
    for (const key of [method, '*']) {
      const list = scripts.get(key);
      const behavior = list?.shift();
      if (behavior !== undefined) return behavior;
    }
    return { kind: 'ok' };
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const rawBody = await readBody(req);
      const match = PATH.exec((req.url ?? '').split('?')[0]!);
      if (req.method !== 'POST' || match === null) return json(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
      const [, token, method] = match as unknown as [string, string, string];
      let body: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
      } catch {
        body = null;
      }
      calls.push({ method, token, rawBody, body });

      if (options.token !== undefined && token !== options.token) {
        return json(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
      }
      const behavior = nextBehavior(method);
      switch (behavior.kind) {
        case 'hang':
          return;
        case 'drop':
          return void req.socket.destroy();
        case 'garbage':
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          return void res.end('<html>not the bot api</html>');
        case 'status': {
          const parameters = { ...behavior.parameters, ...(behavior.retryAfter === undefined ? {} : { retry_after: behavior.retryAfter }) };
          return json(res, behavior.status, {
            ok: false,
            error_code: behavior.status,
            description: behavior.description ?? `error ${behavior.status}`,
            ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
          });
        }
        case 'ok':
          break;
      }

      switch (method) {
        case 'sendMessage': {
          const chatId = body?.chat_id;
          const text = body?.text;
          if (typeof chatId !== 'number' && typeof chatId !== 'string') {
            return json(res, 400, { ok: false, error_code: 400, description: 'Bad Request: chat_id is empty' });
          }
          if (typeof text !== 'string' || text.length === 0) {
            return json(res, 400, { ok: false, error_code: 400, description: 'Bad Request: message text is empty' });
          }
          const messageId = nextMessageId++;
          return json(res, 200, {
            ok: true,
            result: { message_id: messageId, date: 1_700_000_000, chat: { id: chatId }, text },
          });
        }
        case 'answerCallbackQuery':
          return json(res, 200, typeof body?.callback_query_id === 'string' ? { ok: true, result: true } : { ok: false, error_code: 400, description: 'Bad Request: query ID is empty' });
        case 'getMe':
          return json(res, 200, {
            ok: true,
            result: {
              id: bot.id,
              is_bot: true,
              first_name: 'agsemo test bot',
              username: bot.username,
              can_join_groups: true,
              can_read_all_group_messages: bot.canReadAllGroupMessages,
              supports_inline_queries: false,
            },
          });
        case 'setMyCommands': {
          const list = body?.commands;
          const valid =
            Array.isArray(list) &&
            list.length > 0 &&
            list.every((item) => {
              const entry = item as { command?: unknown; description?: unknown } | null;
              return (
                typeof entry?.command === 'string' &&
                /^[a-z0-9_]{1,32}$/.test(entry.command) &&
                typeof entry.description === 'string' &&
                entry.description.length >= 3 &&
                entry.description.length <= 256
              );
            });
          if (!valid) return json(res, 400, { ok: false, error_code: 400, description: 'Bad Request: invalid commands' });
          commands = (list as { command: string; description: string }[]).map(({ command, description }) => ({ command, description }));
          return json(res, 200, { ok: true, result: true });
        }
        case 'setWebhook': {
          const url = body?.url;
          const secret = body?.secret_token;
          if (typeof url !== 'string' || url === '') return json(res, 400, { ok: false, error_code: 400, description: 'Bad Request: bad webhook: URL is empty' });
          if (secret !== undefined && (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(secret))) {
            return json(res, 400, { ok: false, error_code: 400, description: 'Bad Request: secret token contains unallowed characters' });
          }
          const dropPendingUpdates = body?.drop_pending_updates === true;
          if (dropPendingUpdates) queue = [];
          webhookUrl = url;
          webhook = {
            url,
            secretToken: typeof secret === 'string' ? secret : null,
            allowedUpdates: Array.isArray(body?.allowed_updates) ? (body.allowed_updates as string[]) : null,
            dropPendingUpdates,
          };
          return json(res, 200, { ok: true, result: true });
        }
        case 'deleteWebhook':
          if (body?.drop_pending_updates === true) queue = [];
          webhookUrl = '';
          webhook = null;
          return json(res, 200, { ok: true, result: true });
        case 'getWebhookInfo':
          return json(res, 200, {
            ok: true,
            result: {
              url: webhookUrl,
              has_custom_certificate: false,
              pending_update_count: webhook === null ? 0 : queue.length,
              ...(webhook?.allowedUpdates ? { allowed_updates: webhook.allowedUpdates } : {}),
            },
          });
        case 'getUpdates': {
          if (webhookUrl !== '') {
            return json(res, 409, { ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active" });
          }
          const offset = typeof body?.offset === 'number' ? body.offset : undefined;
          if (offset !== undefined) {
            queue = queue.filter((update) => (update.update_id as number) >= offset);
            confirmed = Math.max(confirmed, offset - 1);
          }
          const timeoutSeconds = typeof body?.timeout === 'number' ? body.timeout : 0;
          const limit = typeof body?.limit === 'number' ? body.limit : 100;
          if (queue.length === 0 && timeoutSeconds > 0) {
            await new Promise<void>((resolve) => {
              const done = () => {
                clearTimeout(timer);
                waiters.delete(done);
                resolve();
              };
              const timer = setTimeout(done, Math.min(timeoutSeconds * 1000, maxLongPollMs));
              waiters.add(done);
              res.once('close', done);
            });
          }
          if (res.destroyed) return;
          return json(res, 200, { ok: true, result: queue.slice(0, limit) });
        }
        default:
          return json(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
      }
    })().catch(() => {
      if (!res.headersSent) json(res, 500, { ok: false, error_code: 500, description: 'fake server failure' });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const queueBehavior = (method: string, behavior: Behavior) => {
    const list = scripts.get(method) ?? [];
    list.push(behavior);
    scripts.set(method, list);
  };

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    callsTo: (method) => calls.filter((call) => call.method === method),
    sentMessages: () => calls.filter((call) => call.method === 'sendMessage' && call.body !== null).map((call) => call.body!),
    script(method, ...behaviors) {
      for (const behavior of behaviors) queueBehavior(method, behavior);
    },
    rejectNext: (status = 400, description = 'Bad Request: chat not found', method = '*') =>
      queueBehavior(method, { kind: 'status', status, description }),
    rateLimitNext: (retryAfter = 3, method = '*') =>
      queueBehavior(method, { kind: 'status', status: 429, description: 'Too Many Requests: retry later', retryAfter }),
    serverErrorNext: (status = 500, method = '*') => queueBehavior(method, { kind: 'status', status, description: 'Internal Server Error' }),
    hangNext: (method = '*') => queueBehavior(method, { kind: 'hang' }),
    dropNext: (method = '*') => queueBehavior(method, { kind: 'drop' }),
    enqueueUpdate(update) {
      const full = { update_id: nextUpdateId++, ...update };
      queue.push(full);
      for (const wake of [...waiters]) wake();
      return full;
    },
    setWebhookUrl(url) {
      webhookUrl = url;
      if (url === '') webhook = null;
    },
    confirmedThrough: () => confirmed,
    webhook: () => webhook,
    commands: () => commands,
    reset() {
      calls.length = 0;
      scripts.clear();
      queue = [];
      webhookUrl = '';
      webhook = null;
      commands = null;
      nextMessageId = firstMessageId;
      confirmed = 0;
    },
    async close() {
      for (const wake of [...waiters]) wake();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
