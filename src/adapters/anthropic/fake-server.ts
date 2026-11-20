// A local stand-in for the Claude Messages API (POST /v1/messages), for tests. It records every request
// (headers that matter and the parsed body, never the key) and answers from a script: a message with given text,
// a refusal, a cut-off, an error status, a hang until the client times out, or a dropped connection.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

/** Not shaped like a real key on purpose. */
export const FAKE_ANTHROPIC_KEY = 'anthropic_fake_test_key_0000';

export interface FakeAnthropicCall {
  method: string;
  path: string;
  /** Query string without the leading `?`. */
  query: string;
  authorized: boolean;
  /** Value of the anthropic-beta header, or null. */
  beta: string | null;
  anthropicVersion: string | null;
  /** The parsed JSON body, or null when it was not JSON. */
  body: Record<string, unknown> | null;
}

export type AnthropicBehavior =
  /** A message whose first text block is `text`. */
  | { kind: 'text'; text: string; model?: string; requestId?: string }
  /** A message with the given stop reason and optional content, for refusals and cut-offs. */
  | { kind: 'message'; stopReason: string; content?: unknown[]; model?: string; requestId?: string; stopDetails?: unknown }
  | { kind: 'status'; status: number; body?: unknown; headers?: Record<string, string> }
  | { kind: 'hang' }
  | { kind: 'drop' };

export interface FakeAnthropicOptions {
  /** When set, requests without this key (as x-api-key or bearer) get a 401. */
  apiKey?: string;
  /** Model reported when a behavior names none. Default `claude-opus-5-5`. */
  model?: string;
}

export interface FakeAnthropic {
  baseUrl: string;
  calls: FakeAnthropicCall[];
  /** Consumed in order. When empty, the default answer is the last pushed `fallback`. */
  behaviors: AnthropicBehavior[];
  /** Answer used once `behaviors` is empty. Default: an empty JSON object as text. */
  fallback: AnthropicBehavior;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 2_000_000;

function errorBody(status: number): unknown {
  const type =
    status === 401
      ? 'authentication_error'
      : status === 429
        ? 'rate_limit_error'
        : status === 529
          ? 'overloaded_error'
          : status >= 500
            ? 'api_error'
            : 'invalid_request_error';
  return { type: 'error', error: { type, message: `synthetic ${status}` } };
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).byteLength;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

let counter = 0;

export async function startFakeAnthropic(options: FakeAnthropicOptions = {}): Promise<FakeAnthropic> {
  const calls: FakeAnthropicCall[] = [];
  const behaviors: AnthropicBehavior[] = [];
  const sockets = new Set<Socket>();
  const defaultModel = options.model ?? 'claude-opus-5-5';
  const state: { fallback: AnthropicBehavior } = { fallback: { kind: 'text', text: '{}' } };

  const server: Server = createServer(async (req, res) => {
    const raw = await readBody(req).catch(() => null);
    if (raw === null) {
      send(res, 413, errorBody(413));
      return;
    }
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(raw.toString('utf8'));
      body = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
    const [path = '', query = ''] = (req.url ?? '').split('?');
    const bearer = req.headers.authorization;
    const authorized =
      options.apiKey === undefined || req.headers['x-api-key'] === options.apiKey || bearer === `Bearer ${options.apiKey}`;
    const beta = req.headers['anthropic-beta'];
    const version = req.headers['anthropic-version'];
    calls.push({
      method: req.method ?? '',
      path,
      query,
      authorized,
      beta: typeof beta === 'string' ? beta : null,
      anthropicVersion: typeof version === 'string' ? version : null,
      body,
    });

    if (req.method !== 'POST' || path !== '/v1/messages') {
      send(res, 404, errorBody(404));
      return;
    }
    const behavior = behaviors.shift() ?? state.fallback;
    if (behavior.kind === 'hang') return;
    if (behavior.kind === 'drop') {
      req.socket.destroy();
      return;
    }
    if (!authorized) {
      send(res, 401, errorBody(401));
      return;
    }
    if (body === null) {
      send(res, 400, errorBody(400));
      return;
    }
    if (behavior.kind === 'status') {
      send(res, behavior.status, behavior.body ?? errorBody(behavior.status), behavior.headers);
      return;
    }
    counter += 1;
    const requestId = behavior.requestId ?? `req_fake_${counter}`;
    const requested = typeof body.model === 'string' ? body.model : defaultModel;
    const message = {
      id: `msg_fake_${counter}`,
      type: 'message',
      role: 'assistant',
      model: behavior.model ?? requested,
      content: behavior.kind === 'text' ? [{ type: 'text', text: behavior.text }] : (behavior.content ?? []),
      stop_reason: behavior.kind === 'text' ? 'end_turn' : behavior.stopReason,
      stop_sequence: null,
      ...(behavior.kind === 'message' && behavior.stopDetails !== undefined ? { stop_details: behavior.stopDetails } : {}),
      usage: { input_tokens: 10, output_tokens: 10 },
    };
    send(res, 200, message, { 'request-id': requestId });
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
    set fallback(value: AnthropicBehavior) {
      state.fallback = value;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
