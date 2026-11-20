// A local stand-in for OpenRouter's POST /v1/chat/completions, for tests. It records every request (the parsed
// body, never the key) and answers from a script: a completion with given text, a refusal, a cut-off, an error
// status, a hang until the client times out, or a dropped connection.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/** Not shaped like a real key on purpose. */
export const FAKE_OPENROUTER_KEY = 'openrouter_fake_test_key_0000';

export interface FakeOpenRouterCall {
  method: string;
  path: string;
  authorized: boolean;
  body: Record<string, unknown> | null;
}

export type OpenRouterBehavior =
  | { kind: 'text'; text: string; model?: string }
  | { kind: 'finish'; finishReason: string; content?: string | null; refusal?: string; model?: string }
  /** 200 with an error object, as OpenRouter does when an upstream provider failed. */
  | { kind: 'error-body'; code: number }
  | { kind: 'status'; status: number; body?: unknown; headers?: Record<string, string> }
  /** 302 to another host, to prove redirects are not followed. */
  | { kind: 'redirect'; location: string }
  | { kind: 'hang' }
  | { kind: 'drop' };

export interface FakeOpenRouterOptions {
  apiKey?: string;
  model?: string;
}

export interface FakeOpenRouter {
  baseUrl: string;
  calls: FakeOpenRouterCall[];
  behaviors: OpenRouterBehavior[];
  fallback: OpenRouterBehavior;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).byteLength;
    if (total > 2_000_000) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

let counter = 0;

export async function startFakeOpenRouter(options: FakeOpenRouterOptions = {}): Promise<FakeOpenRouter> {
  const calls: FakeOpenRouterCall[] = [];
  const behaviors: OpenRouterBehavior[] = [];
  const sockets = new Set<Socket>();
  const defaultModel = options.model ?? 'fake/planner-model';
  const state: { fallback: OpenRouterBehavior } = { fallback: { kind: 'text', text: '{}' } };

  const server: Server = createServer(async (req, res) => {
    const raw = await readBody(req).catch(() => null);
    if (raw === null) {
      send(res, 413, { error: { code: 413, message: 'too large' } });
      return;
    }
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      body = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
    const path = (req.url ?? '').split('?')[0] ?? '';
    const authorized = options.apiKey === undefined || req.headers.authorization === `Bearer ${options.apiKey}`;
    calls.push({ method: req.method ?? '', path, authorized, body });

    if (req.method !== 'POST' || path !== '/v1/chat/completions') {
      send(res, 404, { error: { code: 404, message: 'not found' } });
      return;
    }
    const behavior = behaviors.shift() ?? state.fallback;
    if (behavior.kind === 'hang') return;
    if (behavior.kind === 'drop') {
      req.socket.destroy();
      return;
    }
    if (!authorized) {
      send(res, 401, { error: { code: 401, message: 'no auth' } });
      return;
    }
    if (body === null) {
      send(res, 400, { error: { code: 400, message: 'bad body' } });
      return;
    }
    if (behavior.kind === 'status') {
      send(res, behavior.status, behavior.body ?? { error: { code: behavior.status, message: `synthetic ${behavior.status}` } }, behavior.headers);
      return;
    }
    if (behavior.kind === 'redirect') {
      res.writeHead(302, { location: behavior.location });
      res.end();
      return;
    }
    if (behavior.kind === 'error-body') {
      send(res, 200, { error: { code: behavior.code, message: 'upstream failed' } });
      return;
    }
    counter += 1;
    const requested = typeof body.model === 'string' ? body.model : defaultModel;
    const choice =
      behavior.kind === 'text'
        ? { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: behavior.text } }
        : {
            index: 0,
            finish_reason: behavior.finishReason,
            message: {
              role: 'assistant',
              content: behavior.content === undefined ? null : behavior.content,
              ...(behavior.refusal === undefined ? {} : { refusal: behavior.refusal }),
            },
          };
    send(res, 200, { id: `gen-fake-${counter}`, object: 'chat.completion', model: behavior.model ?? requested, choices: [choice] }, { 'x-request-id': `or_req_fake_${counter}` });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    behaviors,
    get fallback() {
      return state.fallback;
    },
    set fallback(value: OpenRouterBehavior) {
      state.fallback = value;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
