// A local stand-in for POST /v1/audio/transcriptions, for tests. It parses the multipart body well enough to
// check the fields the adapter sends, records every call without keeping the audio unless asked to, and can be
// scripted to answer, fail with a status, hang until the client times out, drop the connection or send garbage.

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

export const FAKE_STT_KEY = 'stt_fake_test_key_0000';

export interface FakeWavInfo {
  riff: boolean;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  pcmBytes: number;
}

export interface FakeSttCall {
  method: string;
  path: string;
  authorization: string | undefined;
  contentType: string | undefined;
  /** Text fields of the form: model, response_format, language, prompt. */
  fields: Record<string, string>;
  file: {
    fieldName: string;
    filename: string | null;
    contentType: string | null;
    bytes: number;
    wav: FakeWavInfo;
    /** Present only when the fake was started with keepAudio. */
    data: Uint8Array | null;
  } | null;
}

/** What the next request does instead of the default answer. Consumed in order. */
export type SttBehavior =
  | { kind: 'ok'; text?: string }
  | { kind: 'status'; status: number; body?: unknown; headers?: Record<string, string> }
  | { kind: 'hang' }
  | { kind: 'drop' }
  /** 200 with a body that is not JSON. */
  | { kind: 'garbage' }
  /** 200 JSON without a string text. */
  | { kind: 'no-text' }
  /** 200 with a JSON body larger than the adapter accepts. */
  | { kind: 'huge' };

export interface FakeSttOptions {
  /** When set, requests without this bearer key get a 401. */
  apiKey?: string;
  /** Keep the uploaded bytes on each recorded call. Default false: only sizes and the WAV header are kept. */
  keepAudio?: boolean;
  /** Default answer text. */
  text?: string;
  /** Computes the answer text from the recorded call. Used when a behavior is `ok` without its own text. */
  respond?: (call: FakeSttCall) => string;
}

export interface FakeStt {
  baseUrl: string;
  calls: FakeSttCall[];
  behaviors: SttBehavior[];
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 2_000_000;

function wavInfo(bytes: Uint8Array): FakeWavInfo {
  const info: FakeWavInfo = { riff: false, sampleRate: 0, channels: 0, bitsPerSample: 0, pcmBytes: 0 };
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.byteLength < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return info;
  info.riff = true;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= bytes.byteLength) {
      info.channels = view.getUint16(body + 2, true);
      info.sampleRate = view.getUint32(body + 4, true);
      info.bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === 'data') {
      info.pcmBytes = Math.min(size, bytes.byteLength - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  return info;
}

interface Part {
  headers: Record<string, string>;
  data: Buffer;
}

function parseMultipart(body: Buffer, boundary: string): Part[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Part[] = [];
  let at = body.indexOf(delimiter);
  while (at !== -1) {
    const start = at + delimiter.length;
    if (body.subarray(start, start + 2).toString('latin1') === '--') break;
    const next = body.indexOf(delimiter, start);
    if (next === -1) break;
    // Each part is CRLF, headers, blank line, data, CRLF before the next delimiter.
    const chunk = body.subarray(start + 2, next - 2);
    const split = chunk.indexOf('\r\n\r\n');
    if (split !== -1) {
      const headers: Record<string, string> = {};
      for (const line of chunk.subarray(0, split).toString('utf8').split('\r\n')) {
        const colon = line.indexOf(':');
        if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      parts.push({ headers, data: chunk.subarray(split + 4) });
    }
    at = next;
  }
  return parts;
}

function dispositionValue(header: string | undefined, key: string): string | null {
  const match = header === undefined ? null : new RegExp(`${key}="([^"]*)"`).exec(header);
  return match === null ? null : (match[1] ?? null);
}

function errorBody(status: number): unknown {
  return { error: { message: `fake provider error ${status}`, type: 'fake_error' } };
}

export async function startFakeStt(options: FakeSttOptions = {}): Promise<FakeStt> {
  const calls: FakeSttCall[] = [];
  const behaviors: SttBehavior[] = [];
  const sockets = new Set<Socket>();
  const defaultText = options.text ?? 'Please send the vendor checklist to Bob by Friday';

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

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

  const server: Server = createServer(async (req, res) => {
    const body = await readBody(req).catch(() => null);
    if (body === null) {
      sendJson(res, 413, errorBody(413));
      return;
    }
    const contentType = req.headers['content-type'];
    const call: FakeSttCall = {
      method: req.method ?? '',
      path: (req.url ?? '').split('?')[0] ?? '',
      authorization: req.headers.authorization,
      contentType,
      fields: {},
      file: null,
    };
    const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(contentType ?? '');
    const boundaryText = boundary === null ? null : (boundary[1] ?? boundary[2] ?? null);
    if (boundaryText !== null && /^multipart\/form-data/.test(contentType ?? '')) {
      for (const part of parseMultipart(body, boundaryText)) {
        const disposition = part.headers['content-disposition'];
        const name = dispositionValue(disposition, 'name');
        if (name === null) continue;
        const filename = dispositionValue(disposition, 'filename');
        if (filename !== null) {
          call.file = {
            fieldName: name,
            filename,
            contentType: part.headers['content-type'] ?? null,
            bytes: part.data.byteLength,
            wav: wavInfo(part.data),
            data: options.keepAudio === true ? Uint8Array.from(part.data) : null,
          };
        } else {
          call.fields[name] = part.data.toString('utf8');
        }
      }
    }
    calls.push(call);

    if (call.method !== 'POST' || call.path !== '/v1/audio/transcriptions') {
      sendJson(res, 404, errorBody(404));
      return;
    }
    const behavior = behaviors.shift() ?? { kind: 'ok' as const };
    if (behavior.kind === 'hang') return;
    if (behavior.kind === 'drop') {
      req.socket.destroy();
      return;
    }
    if (options.apiKey !== undefined && req.headers.authorization !== `Bearer ${options.apiKey}`) {
      sendJson(res, 401, errorBody(401));
      return;
    }
    if (call.file === null || call.fields.model === undefined || call.fields.model === '') {
      sendJson(res, 400, errorBody(400));
      return;
    }
    switch (behavior.kind) {
      case 'status':
        res.writeHead(behavior.status, { 'content-type': 'application/json', ...(behavior.headers ?? {}) });
        res.end(JSON.stringify(behavior.body ?? errorBody(behavior.status)));
        return;
      case 'garbage':
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>not json</html>');
        return;
      case 'no-text':
        sendJson(res, 200, { transcript: 'wrong key' });
        return;
      case 'huge':
        sendJson(res, 200, { text: 'x', padding: 'y'.repeat(1_200_000) });
        return;
      case 'ok':
        sendJson(res, 200, { text: behavior.text ?? options.respond?.(call) ?? defaultText });
        return;
    }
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
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}
