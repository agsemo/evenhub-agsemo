// A local stand-in for the parts of the Notion API the adapter uses: retrieve a data source, query a
// data source and create a page under a data source. It validates what it receives the way the real
// service does closely enough to catch shape mistakes, and it can be told to misbehave.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const FIXTURES = new URL('../../../fixtures/notion/', import.meta.url);

export function loadNotionFixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(fileURLToPath(new URL(name, FIXTURES)), 'utf8')) as T;
}

export const FAKE_TOKEN = 'ntn_fake_test_token_0000';
export const DATA_SOURCE_ID = '11111111-1111-4111-8111-111111111111';
export const OTHER_DATA_SOURCE_ID = '22222222-2222-4222-8222-222222222222';

type Json = Record<string, unknown>;

export interface SyntheticTask {
  title: string;
  status: 'Todo' | 'Doing' | 'Done';
  project: string | null;
  due: { start: string; time_zone: string | null } | null;
  source: string | null;
}

export interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  version: string | undefined;
  body: unknown;
}

/** What the next page-create call does instead of answering normally. Consumed in order. */
export type CreateBehavior =
  | { kind: 'status'; status: number; body?: unknown }
  /** The page is stored, then the connection is cut before any response. */
  | { kind: 'write-then-drop' }
  /** The page is stored, then the response never comes. */
  | { kind: 'write-then-hang' }
  /** Nothing is stored, the connection is cut. */
  | { kind: 'drop' }
  /** Nothing is stored, no response. */
  | { kind: 'hang' }
  /** The page is stored, the answer is 200 with a body that is not JSON. */
  | { kind: 'write-then-garbage' }
  /** The page is stored, the answer is 200 JSON without an id. */
  | { kind: 'write-then-no-id' };

export interface FakeDataSource {
  id: string;
  schema: Json;
  pages: Json[];
}

export interface FakeNotionOptions {
  token?: string;
  /** Replaces the default valid data source schema (fixtures/notion/data-source.valid.json). */
  schema?: Json;
  /** Seed the configured data source with the synthetic tasks. Default true. */
  seed?: boolean;
  /** Query results ignore page_size and return everything the filter matches. */
  ignorePageSize?: boolean;
  /** Query results also contain pages of other data sources. */
  leakOtherSources?: boolean;
  /** Every request is answered with a 302 whose Location is this base URL plus the same path. */
  redirectTo?: string;
}

export interface FakeNotion {
  baseUrl: string;
  token: string;
  requests: RecordedRequest[];
  dataSources: Map<string, FakeDataSource>;
  /** Every page created through POST /v1/pages, in order. */
  created: Json[];
  createBehaviors: CreateBehavior[];
  /** Databases created through POST /v1/databases. */
  databases: { id: string; parentPageId: string; dataSourceId: string }[];
  addTask(task: SyntheticTask, dataSourceId?: string): Json;
  setSchema(schema: Json, dataSourceId?: string): void;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textParts(content: string): Json[] {
  return [{ type: 'text', text: { content, link: null }, plain_text: content, href: null }];
}

let clockTick = Date.parse('2026-11-20T08:00:00.000Z');
function nextTime(): string {
  clockTick += 1000;
  return new Date(clockTick).toISOString();
}

function projectType(schema: Json): string {
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const project = properties.Project;
  return isRecord(project) && typeof project.type === 'string' ? project.type : 'select';
}

function buildTaskPage(task: SyntheticTask, dataSourceId: string, schema: Json): Json {
  const id = randomUUID();
  const time = nextTime();
  const properties: Json = {
    Name: { id: 'title', type: 'title', title: textParts(task.title) },
    Status: { id: 'sTs1', type: 'select', select: { id: randomUUID(), name: task.status, color: 'default' } },
    Due: {
      id: 'dUe2',
      type: 'date',
      date: task.due === null ? null : { start: task.due.start, end: null, time_zone: task.due.time_zone },
    },
    Source: { id: 'sRc3', type: 'url', url: task.source },
    RequestId: { id: 'rQi4', type: 'rich_text', rich_text: [] },
    Project:
      projectType(schema) === 'select'
        ? { id: 'pRj5', type: 'select', select: task.project === null ? null : { id: randomUUID(), name: task.project, color: 'default' } }
        : { id: 'pRj5', type: 'rich_text', rich_text: task.project === null ? [] : textParts(task.project) },
  };
  return {
    object: 'page',
    id,
    created_time: time,
    last_edited_time: time,
    in_trash: false,
    is_archived: false,
    parent: { type: 'data_source_id', data_source_id: dataSourceId, database_id: '33333333-3333-4333-8333-333333333333' },
    properties,
    url: `https://www.notion.so/${id.replace(/-/g, '')}`,
  };
}

function readProperty(page: Json, name: string): Json {
  const properties = isRecord(page.properties) ? page.properties : {};
  const value = properties[name];
  return isRecord(value) ? value : {};
}

function propertyText(prop: Json): string | null {
  if (prop.type === 'select') return isRecord(prop.select) && typeof prop.select.name === 'string' ? prop.select.name : null;
  if (prop.type === 'rich_text' && Array.isArray(prop.rich_text)) {
    return prop.rich_text.map((part) => (isRecord(part) && typeof part.plain_text === 'string' ? part.plain_text : '')).join('');
  }
  return null;
}

function matches(filter: unknown, page: Json): boolean {
  if (!isRecord(filter)) return true;
  if (Array.isArray(filter.and)) return filter.and.every((part) => matches(part, page));
  if (Array.isArray(filter.or)) return filter.or.some((part) => matches(part, page));
  if (typeof filter.property !== 'string') return true;
  const value = propertyText(readProperty(page, filter.property));
  const select = filter.select;
  if (isRecord(select)) {
    if (typeof select.equals === 'string') return value === select.equals;
    if (typeof select.does_not_equal === 'string') return value !== select.does_not_equal;
  }
  const richText = filter.rich_text;
  if (isRecord(richText)) {
    if (typeof richText.equals === 'string') return value === richText.equals;
    if (typeof richText.contains === 'string') return value !== null && value.includes(richText.contains);
  }
  return true;
}

class Rejection extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function validateValue(name: string, config: Json, value: unknown): Json {
  const type = config.type;
  const bad = (what: string) => new Rejection(400, 'validation_error', `body.properties.${name} ${what}`);
  if (!isRecord(value)) throw bad('should be an object');
  if (type === 'title' || type === 'rich_text') {
    const parts = value[type as string];
    if (!Array.isArray(parts)) throw bad(`.${String(type)} should be an array`);
    const out = parts.map((part) => {
      const content = isRecord(part) && isRecord(part.text) ? part.text.content : undefined;
      if (typeof content !== 'string' || content.length > 2000) throw bad('has a text part with invalid content');
      return { type: 'text', text: { content, link: null }, plain_text: content, href: null };
    });
    return { id: config.id, type, [type as string]: out };
  }
  if (type === 'select') {
    const select = value.select;
    if (select === null) return { id: config.id, type, select: null };
    const optionName = isRecord(select) ? select.name : undefined;
    if (typeof optionName !== 'string' || optionName.length === 0 || optionName.includes(',')) throw bad('.select.name is invalid');
    return { id: config.id, type, select: { id: randomUUID(), name: optionName, color: 'default' } };
  }
  if (type === 'date') {
    const date = value.date;
    if (!isRecord(date) || typeof date.start !== 'string') throw bad('.date.start should be a string');
    const hasOffset = /(?:Z|[+-]\d{2}:?\d{2})$/.test(date.start);
    if (typeof date.time_zone === 'string') {
      if (hasOffset) throw bad('.date.start must not include a UTC offset when time_zone is set');
      if (!/T/.test(date.start)) throw bad('.date.start must include a time when time_zone is set');
      try {
        new Intl.DateTimeFormat('en', { timeZone: date.time_zone });
      } catch {
        throw bad('.date.time_zone is not an IANA time zone');
      }
    }
    return { id: config.id, type, date: { start: date.start, end: date.end ?? null, time_zone: date.time_zone ?? null } };
  }
  if (type === 'url') {
    if (typeof value.url !== 'string') throw bad('.url should be a string');
    return { id: config.id, type, url: value.url };
  }
  throw bad('has a type that cannot be set');
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new Rejection(400, 'invalid_json', 'Error parsing JSON body.');
  }
}

export async function startFakeNotion(options: FakeNotionOptions = {}): Promise<FakeNotion> {
  const token = options.token ?? FAKE_TOKEN;
  const schema = options.schema ?? loadNotionFixture<Json>('data-source.valid.json');
  const requests: RecordedRequest[] = [];
  const created: Json[] = [];
  const createBehaviors: CreateBehavior[] = [];
  const databases: FakeNotion['databases'] = [];
  const dataSources = new Map<string, FakeDataSource>();
  dataSources.set(DATA_SOURCE_ID, { id: DATA_SOURCE_ID, schema: { ...schema, id: DATA_SOURCE_ID }, pages: [] });
  dataSources.set(OTHER_DATA_SOURCE_ID, {
    id: OTHER_DATA_SOURCE_ID,
    schema: { ...schema, id: OTHER_DATA_SOURCE_ID },
    pages: [],
  });

  const addTask = (task: SyntheticTask, dataSourceId = DATA_SOURCE_ID): Json => {
    const source = dataSources.get(dataSourceId);
    if (source === undefined) throw new Error('unknown data source');
    const page = buildTaskPage(task, dataSourceId, source.schema);
    source.pages.push(page);
    return page;
  };

  if (options.seed !== false) {
    for (const task of loadNotionFixture<SyntheticTask[]>('tasks.synthetic.json')) addTask(task);
    addTask({ title: 'Task of another data source', status: 'Todo', project: 'Apollo', due: null, source: null }, OTHER_DATA_SOURCE_ID);
  }

  const sockets = new Set<Socket>();
  const hanging = new Set<ServerResponse>();

  const send = (res: ServerResponse, status: number, body: unknown, raw = false): void => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(raw ? String(body) : JSON.stringify(body));
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://fake.local');
    let body: unknown;
    try {
      body = await readBody(req);
    } catch (error) {
      if (error instanceof Rejection) {
        send(res, error.status, { object: 'error', status: error.status, code: error.code, message: error.message });
        return;
      }
      throw error;
    }
    const version = req.headers['notion-version'];
    requests.push({
      method: req.method ?? 'GET',
      path: url.pathname,
      authorization: req.headers.authorization,
      version: typeof version === 'string' ? version : undefined,
      body,
    });

    try {
      if (options.redirectTo !== undefined) {
        res.writeHead(302, { Location: `${options.redirectTo}${url.pathname}`, 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      if (req.headers.authorization !== `Bearer ${token}`) {
        throw new Rejection(401, 'unauthorized', 'API token is invalid.');
      }
      if (typeof version !== 'string') throw new Rejection(400, 'missing_version', 'Notion-Version header failed validation.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(version) || version < '2025-09-03') {
        throw new Rejection(400, 'invalid_request', 'Data source endpoints require Notion-Version 2025-09-03 or newer.');
      }

      const retrieve = /^\/v1\/data_sources\/([^/]+)$/.exec(url.pathname);
      const query = /^\/v1\/data_sources\/([^/]+)\/query$/.exec(url.pathname);

      if (retrieve !== null && req.method === 'GET') {
        const source = dataSources.get(decodeURIComponent(retrieve[1]!));
        if (source === undefined) throw new Rejection(404, 'object_not_found', 'Could not find data source.');
        send(res, 200, source.schema);
        return;
      }

      if (query !== null && req.method === 'POST') {
        const source = dataSources.get(decodeURIComponent(query[1]!));
        if (source === undefined) throw new Rejection(404, 'object_not_found', 'Could not find data source.');
        const input = isRecord(body) ? body : {};
        let pageSize = 100;
        if (input.page_size !== undefined) {
          if (typeof input.page_size !== 'number' || !Number.isInteger(input.page_size) || input.page_size < 1 || input.page_size > 100) {
            throw new Rejection(400, 'validation_error', 'body.page_size should be between 1 and 100.');
          }
          pageSize = input.page_size;
        }
        const offset = typeof input.start_cursor === 'string' ? Number(input.start_cursor) : 0;
        let rows = source.pages.filter((page) => page.in_trash !== true && matches(input.filter, page));
        rows = [...rows].sort((a, b) => String(b.last_edited_time).localeCompare(String(a.last_edited_time)));
        if (options.leakOtherSources === true) {
          const foreign = [...dataSources.values()].filter((other) => other.id !== source.id).flatMap((other) => other.pages);
          rows = rows.concat(foreign);
        }
        const slice = options.ignorePageSize === true ? rows : rows.slice(offset, offset + pageSize);
        const hasMore = options.ignorePageSize !== true && offset + pageSize < rows.length;
        send(res, 200, {
          object: 'list',
          type: 'page_or_data_source',
          results: slice,
          has_more: hasMore,
          next_cursor: hasMore ? String(offset + pageSize) : null,
          request_status: { type: 'complete' },
        });
        return;
      }

      if (url.pathname === '/v1/databases' && req.method === 'POST') {
        const input = isRecord(body) ? body : {};
        const parent = isRecord(input.parent) ? input.parent : {};
        if (parent.type !== 'page_id' || typeof parent.page_id !== 'string') {
          throw new Rejection(400, 'validation_error', 'body.parent.page_id should be defined.');
        }
        const initial = isRecord(input.initial_data_source) ? input.initial_data_source : {};
        const given = isRecord(initial.properties) ? initial.properties : {};
        const properties: Json = {};
        let titles = 0;
        for (const [name, value] of Object.entries(given)) {
          const type = isRecord(value) ? value.type : undefined;
          if (typeof type !== 'string' || !isRecord(value) || !(type in value)) {
            throw new Rejection(400, 'validation_error', `body.initial_data_source.properties.${name} is malformed.`);
          }
          if (type === 'title') titles += 1;
          const config = isRecord(value[type]) ? value[type] : {};
          if (type === 'select') {
            const rawOptions = Array.isArray(config.options) ? config.options : [];
            config.options = rawOptions.map((option) => ({ id: randomUUID(), color: 'default', description: null, ...(isRecord(option) ? option : {}) }));
          }
          properties[name] = { id: type === 'title' ? 'title' : randomUUID().slice(0, 4), name, description: null, type, [type]: config };
        }
        if (titles !== 1) throw new Rejection(400, 'validation_error', 'A database needs exactly one title property.');
        const dataSourceId = randomUUID();
        dataSources.set(dataSourceId, { id: dataSourceId, schema: { object: 'data_source', id: dataSourceId, properties }, pages: [] });
        const databaseId = randomUUID();
        databases.push({ id: databaseId, parentPageId: parent.page_id, dataSourceId });
        send(res, 200, { object: 'database', id: databaseId, data_sources: [{ id: dataSourceId, name: 'Data source' }] });
        return;
      }

      if (url.pathname === '/v1/pages' && req.method === 'POST') {
        const behavior = createBehaviors.shift();
        if (behavior?.kind === 'status') {
          send(res, behavior.status, behavior.body ?? { object: 'error', status: behavior.status, code: 'internal_server_error', message: 'synthetic' });
          return;
        }
        if (behavior?.kind === 'drop') {
          res.destroy();
          return;
        }
        if (behavior?.kind === 'hang') {
          hanging.add(res);
          return;
        }
        const input = isRecord(body) ? body : {};
        const parent = isRecord(input.parent) ? input.parent : {};
        if (parent.type !== 'data_source_id' || typeof parent.data_source_id !== 'string') {
          throw new Rejection(400, 'validation_error', 'body.parent.data_source_id should be defined.');
        }
        const source = dataSources.get(parent.data_source_id);
        if (source === undefined) throw new Rejection(404, 'object_not_found', 'Could not find data source.');
        const schemaProps = isRecord(source.schema.properties) ? source.schema.properties : {};
        const given = isRecord(input.properties) ? input.properties : {};
        const stored: Json = {};
        for (const [name, value] of Object.entries(given)) {
          const config = schemaProps[name];
          if (!isRecord(config)) throw new Rejection(400, 'validation_error', `${name} is not a property that exists.`);
          stored[name] = validateValue(name, config, value);
        }
        const id = randomUUID();
        const time = nextTime();
        const page: Json = {
          object: 'page',
          id,
          created_time: time,
          last_edited_time: time,
          in_trash: false,
          is_archived: false,
          parent: { type: 'data_source_id', data_source_id: source.id, database_id: '33333333-3333-4333-8333-333333333333' },
          properties: stored,
          url: `https://www.notion.so/${id.replace(/-/g, '')}`,
        };
        source.pages.push(page);
        created.push(page);
        if (behavior?.kind === 'write-then-drop') {
          res.destroy();
          return;
        }
        if (behavior?.kind === 'write-then-hang') {
          hanging.add(res);
          return;
        }
        if (behavior?.kind === 'write-then-garbage') {
          send(res, 200, '<html>not json', true);
          return;
        }
        if (behavior?.kind === 'write-then-no-id') {
          send(res, 200, { object: 'page' });
          return;
        }
        send(res, 200, page);
        return;
      }

      throw new Rejection(404, 'invalid_request_url', 'Invalid request URL.');
    } catch (error) {
      if (error instanceof Rejection) {
        send(res, error.status, { object: 'error', status: error.status, code: error.code, message: error.message });
        return;
      }
      send(res, 500, { object: 'error', status: 500, code: 'internal_server_error', message: 'fake server failure' });
    }
  };

  const server: Server = createServer((req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, { object: 'error', code: 'internal_server_error' });
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    requests,
    dataSources,
    created,
    databases,
    createBehaviors,
    addTask,
    setSchema(next, dataSourceId = DATA_SOURCE_ID) {
      const source = dataSources.get(dataSourceId);
      if (source === undefined) throw new Error('unknown data source');
      source.schema = { ...next, id: dataSourceId };
    },
    async close() {
      for (const res of hanging) res.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
