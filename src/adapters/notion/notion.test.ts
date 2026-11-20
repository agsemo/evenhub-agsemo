import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, test } from 'node:test';
import type { NotionCreateTaskRequest } from '../../agsemo/core/ports.ts';
import { MAX_OPEN_TASKS, createNotionAdapter } from './index.ts';
import { DATA_SOURCE_ID, FAKE_TOKEN, OTHER_DATA_SOURCE_ID, loadNotionFixture, startFakeNotion } from './fake-server.ts';
import type { CreateBehavior, FakeNotion, FakeNotionOptions } from './fake-server.ts';

const API_VERSION = '2025-09-03';
const open: FakeNotion[] = [];

async function fake(options?: FakeNotionOptions): Promise<FakeNotion> {
  const server = await startFakeNotion(options);
  open.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

function adapterFor(server: FakeNotion, extra: { timeoutMs?: number; token?: string; dataSourceId?: string } = {}) {
  return createNotionAdapter({
    token: extra.token ?? server.token,
    apiBaseUrl: server.baseUrl,
    apiVersion: API_VERSION,
    dataSourceId: extra.dataSourceId ?? DATA_SOURCE_ID,
    timeoutMs: extra.timeoutMs ?? 2000,
  });
}

function task(overrides: Partial<NotionCreateTaskRequest> = {}): NotionCreateTaskRequest {
  return {
    title: 'Send the revised timeline',
    due: null,
    project: null,
    sourceUrl: null,
    requestId: 'req_0123456789abcdef',
    ...overrides,
  };
}

const posts = (server: FakeNotion, path: string) => server.requests.filter((r) => r.method === 'POST' && r.path === path);

describe('#16 bounded query of open tasks', () => {
  test('#16 AC2 never returns more than 30 tasks and never paginates past the cap', async () => {
    const server = await fake();
    for (let index = 0; index < 45; index += 1) {
      server.addTask({ title: `Bulk task ${index}`, status: 'Todo', project: 'Apollo', due: null, source: null });
    }
    const result = await adapterFor(server).listOpenTasks({ project: null, limit: 100 });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.tasks.length, MAX_OPEN_TASKS);
    const queries = posts(server, `/v1/data_sources/${DATA_SOURCE_ID}/query`);
    assert.equal(queries.length, 1, 'exactly one query, no follow-up page');
    const body = queries[0]!.body as Record<string, unknown>;
    assert.equal(body.page_size, 30);
    assert.equal('start_cursor' in body, false);
  });

  test('#16 AC2 a smaller limit becomes the page size, zero asks nothing', async () => {
    const server = await fake();
    const adapter = adapterFor(server);
    const five = await adapter.listOpenTasks({ project: null, limit: 5 });
    assert.equal(five.ok && five.tasks.length, 5);
    assert.equal((posts(server, `/v1/data_sources/${DATA_SOURCE_ID}/query`)[0]!.body as { page_size: number }).page_size, 5);
    const before = server.requests.length;
    const none = await adapter.listOpenTasks({ project: null, limit: 0 });
    assert.deepEqual(none, { ok: true, tasks: [] });
    assert.equal(server.requests.length, before);
    const unbounded = await adapter.listOpenTasks({ project: null, limit: Number.POSITIVE_INFINITY });
    assert.equal(unbounded.ok, true);
    assert.equal((posts(server, `/v1/data_sources/${DATA_SOURCE_ID}/query`).at(-1)!.body as { page_size: number }).page_size, 30);
  });

  test('#16 AC2 a server that ignores page_size is still cut to the cap', async () => {
    const server = await fake({ ignorePageSize: true });
    for (let index = 0; index < 50; index += 1) {
      server.addTask({ title: `Bulk task ${index}`, status: 'Todo', project: null, due: null, source: null });
    }
    const result = await adapterFor(server).listOpenTasks({ project: null, limit: 30 });
    assert.equal(result.ok && result.tasks.length, 30);
  });

  test('#16 AC2 only the configured data source is queried and foreign pages are dropped', async () => {
    const server = await fake({ leakOtherSources: true });
    const result = await adapterFor(server).listOpenTasks({ project: null, limit: 30 });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.ok(result.tasks.length > 0);
    assert.equal(result.tasks.some((t) => t.title === 'Task of another data source'), false);
    assert.deepEqual(
      server.requests.filter((r) => r.path.startsWith('/v1/data_sources/')).map((r) => r.path),
      [`/v1/data_sources/${DATA_SOURCE_ID}/query`],
    );
    assert.equal(server.requests.some((r) => r.path.includes(OTHER_DATA_SOURCE_ID)), false);
  });

  test('#16 open tasks exclude Done and respect the project (select property)', async () => {
    const server = await fake();
    const result = await adapterFor(server).listOpenTasks({ project: 'Apollo', limit: 30 });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(
      result.tasks.map((t) => t.title).sort(),
      ['Confirm venue access list', 'Review the launch checklist', 'Send the revised timeline to the team'],
    );
    assert.ok(result.tasks.every((t) => t.status === 'Todo' || t.status === 'Doing'));
    const body = posts(server, `/v1/data_sources/${DATA_SOURCE_ID}/query`)[0]!.body as { filter: { and: unknown[] } };
    assert.deepEqual(body.filter.and, [
      { property: 'Status', select: { does_not_equal: 'Done' } },
      { property: 'Project', select: { equals: 'Apollo' } },
    ]);
  });

  test('#16 the project filter follows a rich_text Project property', async () => {
    const server = await fake({ schema: loadNotionFixture('data-source.project-rich-text.json') });
    const result = await adapterFor(server).listOpenTasks({ project: 'Borealis', limit: 30 });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.deepEqual(result.tasks.map((t) => t.title).sort(), ['Collect feedback from testers', 'Draft the demo script']);
    const body = posts(server, `/v1/data_sources/${DATA_SOURCE_ID}/query`)[0]!.body as { filter: { and: unknown[] } };
    assert.deepEqual(body.filter.and[1], { property: 'Project', rich_text: { equals: 'Borealis' } });
  });

  test('#16 task summaries read title, status, due and url', async () => {
    const server = await fake();
    const result = await adapterFor(server).listOpenTasks({ project: null, limit: 30 });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const byTitle = new Map(result.tasks.map((t) => [t.title, t]));
    // plain date, wall-clock time in a zone, instant with offset, no due
    assert.equal(byTitle.get('Review the launch checklist')!.dueAt, '2026-11-27T00:00:00.000Z');
    assert.equal(byTitle.get('Confirm venue access list')!.dueAt, '2026-11-26T14:00:00.000Z');
    assert.equal(byTitle.get('Draft the demo script')!.dueAt, '2026-12-01T09:30:00.000Z');
    assert.equal(byTitle.get('Send the revised timeline to the team')!.dueAt, null);
    for (const t of result.tasks) {
      assert.match(t.id, /^[0-9a-f-]{36}$/);
      assert.match(t.url ?? '', /^https:\/\/www\.notion\.so\//);
    }
  });

  test('#16 a plain date Due is read at the start of the day in the configured time zone', async () => {
    const server = await fake();
    const adapter = createNotionAdapter({
      token: server.token,
      apiBaseUrl: server.baseUrl,
      apiVersion: API_VERSION,
      dataSourceId: DATA_SOURCE_ID,
      timeoutMs: 2000,
      timeZone: 'America/New_York',
    });
    const result = await adapter.listOpenTasks({ project: null, limit: 30 });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const byTitle = new Map(result.tasks.map((t) => [t.title, t]));
    assert.equal(byTitle.get('Review the launch checklist')!.dueAt, '2026-11-27T05:00:00.000Z');
    // times with their own zone or offset are not affected
    assert.equal(byTitle.get('Confirm venue access list')!.dueAt, '2026-11-26T14:00:00.000Z');
  });

  test('#16 the API base URL must be https, or http on a loopback host only', () => {
    const build = (apiBaseUrl: string) =>
      createNotionAdapter({ token: FAKE_TOKEN, apiBaseUrl, apiVersion: API_VERSION, dataSourceId: DATA_SOURCE_ID });
    for (const bad of ['http://api.notion.com', 'http://notion.example.com:8080', 'ftp://localhost', 'localhost:3000', 'not a url', '']) {
      assert.throws(() => build(bad), RangeError, bad);
    }
    for (const good of ['https://api.notion.com', 'https://api.notion.com/', 'http://localhost:4010', 'http://127.0.0.1:4010', 'http://[::1]:4010']) {
      assert.doesNotThrow(() => build(good), good);
    }
  });

  test('#16 read errors become error codes, nothing throws', async () => {
    const server = await fake();
    const wrongToken = await adapterFor(server, { token: 'ntn_other_token' }).listOpenTasks({ project: null, limit: 5 });
    assert.deepEqual(wrongToken, { ok: false, errorCode: 'NOTION_UNAUTHORIZED' });
    const missing = await adapterFor(server, { dataSourceId: '99999999-9999-4999-8999-999999999999' }).listOpenTasks({ project: null, limit: 5 });
    assert.deepEqual(missing, { ok: false, errorCode: 'NOTION_OBJECT_NOT_FOUND' });

    const hanging = createNotionAdapter({
      token: 't',
      apiBaseUrl: server.baseUrl,
      apiVersion: API_VERSION,
      dataSourceId: DATA_SOURCE_ID,
      timeoutMs: 100,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    });
    assert.deepEqual(await hanging.listOpenTasks({ project: null, limit: 5 }), { ok: false, errorCode: 'NOTION_TIMEOUT' });

    const offline = createNotionAdapter({ token: 't', apiBaseUrl: 'http://127.0.0.1:9', apiVersion: API_VERSION, dataSourceId: DATA_SOURCE_ID, timeoutMs: 1000 });
    assert.deepEqual(await offline.listOpenTasks({ project: null, limit: 5 }), { ok: false, errorCode: 'NOTION_NETWORK' });
  });

  test('#16 the request carries the pinned version and the bearer token', async () => {
    const server = await fake();
    await adapterFor(server).listOpenTasks({ project: null, limit: 1 });
    const request = server.requests[0]!;
    assert.equal(request.version, API_VERSION);
    assert.equal(request.authorization, `Bearer ${FAKE_TOKEN}`);
  });
});

describe('#16 notion.create_task', () => {
  test('#16 AC4 a 200 with a page id is SUCCEEDED and maps every property', async () => {
    const server = await fake();
    const result = await adapterFor(server).createTask(
      task({
        due: { at: '2026-11-26T14:00:00.000Z', timezone: 'Europe/Berlin' },
        project: 'Apollo',
        sourceUrl: 'https://t.me/c/1234567890/42',
      }),
    );
    assert.equal(server.created.length, 1);
    assert.deepEqual(result, { status: 'SUCCEEDED', providerRef: server.created[0]!.id, errorCode: null });
    const sent = posts(server, '/v1/pages')[0]!.body;
    assert.deepEqual(sent, {
      parent: { type: 'data_source_id', data_source_id: DATA_SOURCE_ID },
      properties: {
        Name: { title: [{ type: 'text', text: { content: 'Send the revised timeline' } }] },
        Status: { select: { name: 'Todo' } },
        RequestId: { rich_text: [{ type: 'text', text: { content: 'req_0123456789abcdef' } }] },
        Due: { date: { start: '2026-11-26T15:00:00', end: null, time_zone: 'Europe/Berlin' } },
        Source: { url: 'https://t.me/c/1234567890/42' },
        Project: { select: { name: 'Apollo' } },
      },
    });
  });

  test('#16 a project is written as rich_text when the property is rich_text', async () => {
    const server = await fake({ schema: loadNotionFixture('data-source.project-rich-text.json') });
    const result = await adapterFor(server).createTask(task({ project: 'Apollo, phase 2' }));
    assert.equal(result.status, 'SUCCEEDED');
    const properties = (posts(server, '/v1/pages')[0]!.body as { properties: Record<string, unknown> }).properties;
    assert.deepEqual(properties.Project, { rich_text: [{ type: 'text', text: { content: 'Apollo, phase 2' } }] });
  });

  test('#16 optional properties are left out and no schema read is needed', async () => {
    const server = await fake();
    const result = await adapterFor(server).createTask(task());
    assert.equal(result.status, 'SUCCEEDED');
    assert.deepEqual(server.requests.map((r) => `${r.method} ${r.path}`), ['POST /v1/pages']);
    const properties = (posts(server, '/v1/pages')[0]!.body as { properties: Record<string, unknown> }).properties;
    assert.deepEqual(Object.keys(properties).sort(), ['Name', 'RequestId', 'Status']);
  });

  test('#16 due instants are written as wall-clock time of their zone, across DST and offsets', async () => {
    const server = await fake();
    const adapter = adapterFor(server);
    const cases: [string, string, string][] = [
      ['2026-07-01T16:00:00.000Z', 'America/New_York', '2026-07-01T12:00:00'],
      ['2026-12-01T16:00:00.000Z', 'America/New_York', '2026-12-01T11:00:00'],
      ['2026-11-26T20:30:00.000Z', 'Asia/Tokyo', '2026-11-27T05:30:00'],
      ['2026-11-26T23:00:00.000Z', 'UTC', '2026-11-26T23:00:00'],
    ];
    for (const [at, timezone, expected] of cases) {
      const before = server.created.length;
      const result = await adapter.createTask(task({ due: { at, timezone } }));
      assert.equal(result.status, 'SUCCEEDED');
      const page = server.created[before]!;
      const due = (page.properties as Record<string, { date: { start: string; time_zone: string } }>).Due.date;
      assert.deepEqual([due.start, due.time_zone], [expected, timezone]);
    }
  });

  test('#16 AC4 4xx answers are FAILED with the Notion error code', async () => {
    const validation = loadNotionFixture('error.validation.json');
    const cases: [CreateBehavior, string][] = [
      [{ kind: 'status', status: 400, body: validation }, 'NOTION_VALIDATION_ERROR'],
      [{ kind: 'status', status: 401, body: { object: 'error', code: 'unauthorized' } }, 'NOTION_UNAUTHORIZED'],
      [{ kind: 'status', status: 403, body: { object: 'error', code: 'restricted_resource' } }, 'NOTION_RESTRICTED_RESOURCE'],
      [{ kind: 'status', status: 404, body: { object: 'error', code: 'object_not_found' } }, 'NOTION_OBJECT_NOT_FOUND'],
      [{ kind: 'status', status: 429, body: { object: 'error', code: 'rate_limited' } }, 'NOTION_RATE_LIMITED'],
      [{ kind: 'status', status: 422 }, 'NOTION_INTERNAL_SERVER_ERROR'],
      [{ kind: 'status', status: 400, body: 'not an object' }, 'NOTION_HTTP_400'],
    ];
    for (const [behavior, errorCode] of cases) {
      const server = await fake();
      server.createBehaviors.push(behavior);
      const result = await adapterFor(server).createTask(task());
      assert.deepEqual(result, { status: 'FAILED', providerRef: null, errorCode }, errorCode);
      assert.equal(server.created.length, 0);
    }
  });

  test('#16 AC4 a real validation rejection from the fake schema is FAILED', async () => {
    const server = await fake({ schema: loadNotionFixture('data-source.invalid-missing-properties.json') });
    const result = await adapterFor(server).createTask(task({ due: { at: '2026-11-26T14:00:00.000Z', timezone: 'UTC' } }));
    assert.deepEqual(result, { status: 'FAILED', providerRef: null, errorCode: 'NOTION_VALIDATION_ERROR' });
    assert.equal(server.created.length, 0);
  });

  test('#16 AC4 5xx, 408, 409 and redirects after the request was sent are UNKNOWN', async () => {
    for (const status of [500, 502, 503, 504, 408, 409, 301]) {
      const server = await fake();
      server.createBehaviors.push({ kind: 'status', status });
      const result = await adapterFor(server).createTask(task());
      assert.equal(result.status, 'UNKNOWN', String(status));
      assert.equal(result.providerRef, null);
      assert.ok(result.errorCode);
    }
  });

  test('#16 AC4 a timeout is UNKNOWN even when the page was written', async () => {
    for (const kind of ['hang', 'write-then-hang'] as const) {
      const server = await fake();
      server.createBehaviors.push({ kind });
      const result = await adapterFor(server, { timeoutMs: 150 }).createTask(task());
      assert.deepEqual(result, { status: 'UNKNOWN', providerRef: null, errorCode: 'NOTION_TIMEOUT' });
      assert.equal(server.created.length, kind === 'write-then-hang' ? 1 : 0);
    }
  });

  test('#16 AC4 a cut connection is UNKNOWN, a lost response is not proof of no write, and nothing is retried', async () => {
    const server = await fake();
    server.createBehaviors.push({ kind: 'write-then-drop' });
    const adapter = adapterFor(server);
    const result = await adapter.createTask(task());
    assert.deepEqual(result, { status: 'UNKNOWN', providerRef: null, errorCode: 'NOTION_NETWORK' });
    // The page exists although the caller saw no answer.
    assert.equal(server.created.length, 1);
    assert.equal(posts(server, '/v1/pages').length, 1, 'the adapter never re-sends a create');
    // A later query that happens not to show the task proves nothing, and the adapter makes no claim about it.
    const later = await adapter.listOpenTasks({ project: null, limit: 30 });
    assert.equal(later.ok, true);
    assert.equal(posts(server, '/v1/pages').length, 1);
  });

  test('#16 AC4 an unreadable or id-less 2xx is UNKNOWN', async () => {
    for (const kind of ['write-then-garbage', 'write-then-no-id'] as const) {
      const server = await fake();
      server.createBehaviors.push({ kind });
      const result = await adapterFor(server).createTask(task());
      assert.deepEqual(result, { status: 'UNKNOWN', providerRef: null, errorCode: 'NOTION_BAD_RESPONSE' }, kind);
    }
    const server = await fake();
    server.createBehaviors.push({ kind: 'status', status: 202, body: { object: 'async_task', id: 'abc' } });
    const result = await adapterFor(server).createTask(task());
    assert.equal(result.status, 'UNKNOWN');
  });

  test('#16 AC4 a connection that never opens is UNKNOWN', async () => {
    const offline = createNotionAdapter({ token: 't', apiBaseUrl: 'http://127.0.0.1:9', apiVersion: API_VERSION, dataSourceId: DATA_SOURCE_ID, timeoutMs: 1000 });
    assert.deepEqual(await offline.createTask(task()), { status: 'UNKNOWN', providerRef: null, errorCode: 'NOTION_NETWORK' });
  });

  test('#16 a request that cannot be built is FAILED and sends nothing', async () => {
    const server = await fake();
    const adapter = adapterFor(server);
    const bad: [NotionCreateTaskRequest, string][] = [
      [task({ title: '   ' }), 'NOTION_INVALID_TITLE'],
      [task({ title: 'x'.repeat(2001) }), 'NOTION_INVALID_TITLE'],
      [task({ requestId: '' }), 'NOTION_INVALID_REQUEST_ID'],
      [task({ due: { at: '2026-11-26T14:00:00.000Z', timezone: 'Mars/Olympus' } }), 'NOTION_INVALID_DUE'],
      [task({ due: { at: 'tomorrow', timezone: 'UTC' } }), 'NOTION_INVALID_DUE'],
      [task({ project: 'Apollo, Borealis' }), 'NOTION_INVALID_PROJECT'],
    ];
    for (const [request, errorCode] of bad) {
      assert.deepEqual(await adapter.createTask(request), { status: 'FAILED', providerRef: null, errorCode }, errorCode);
    }
    assert.equal(posts(server, '/v1/pages').length, 0);
  });

  test('#16 a schema read that fails before a write with a project is FAILED, nothing was sent', async () => {
    const server = await fake();
    const adapter = adapterFor(server, { token: 'ntn_other_token' });
    const result = await adapter.createTask(task({ project: 'Apollo' }));
    assert.deepEqual(result, { status: 'FAILED', providerRef: null, errorCode: 'NOTION_SCHEMA_UNAVAILABLE' });
    assert.equal(posts(server, '/v1/pages').length, 0);
  });
});

describe('#16 startup schema check', () => {
  test('#16 AC1 the prepared schema passes, with either Project type', async () => {
    for (const fixture of ['data-source.valid.json', 'data-source.project-rich-text.json']) {
      const server = await fake({ schema: loadNotionFixture(fixture) });
      assert.deepEqual(await adapterFor(server).checkSchema(), { ok: true }, fixture);
    }
  });

  test('#16 AC1 every mismatch is named in a clear message and nothing is written', async () => {
    const cases: [string, string[]][] = [
      ['data-source.invalid-status-type.json', ['"Status" must be a select property', 'a status property']],
      ['data-source.invalid-status-options.json', ['missing the options: Doing']],
      ['data-source.invalid-missing-properties.json', ['"Due" must be a date property', '"RequestId" must be a rich_text property']],
      ['data-source.invalid-wrong-types.json', ['"Source" must be a url property', '"Project" must be a select or rich_text property']],
    ];
    for (const [fixture, fragments] of cases) {
      const server = await fake({ schema: loadNotionFixture(fixture) });
      const result = await adapterFor(server).checkSchema();
      assert.equal(result.ok, false, fixture);
      if (result.ok) continue;
      assert.match(result.message, /does not match the required schema/);
      for (const fragment of fragments) assert.ok(result.message.includes(fragment), `${fixture}: ${result.message}`);
      assert.ok(server.requests.every((r) => r.method === 'GET'), 'only reads');
      assert.equal(server.created.length, 0);
    }
  });

  test('#16 AC1 a missing data source, a bad token and an unreachable API each fail with a reason', async () => {
    const server = await fake();
    const missing = await adapterFor(server, { dataSourceId: '99999999-9999-4999-8999-999999999999' }).checkSchema();
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.match(missing.message, /HTTP 404.*not shared with the integration/);

    const denied = await adapterFor(server, { token: 'ntn_other_token' }).checkSchema();
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.match(denied.message, /HTTP 401.*token was rejected/);
      assert.equal(denied.message.includes('ntn_other_token'), false);
    }

    const offline = await createNotionAdapter({
      token: 't',
      apiBaseUrl: 'http://127.0.0.1:9',
      apiVersion: API_VERSION,
      dataSourceId: DATA_SOURCE_ID,
      timeoutMs: 1000,
    }).checkSchema();
    assert.equal(offline.ok, false);
    if (!offline.ok) assert.match(offline.message, /NOTION_NETWORK/);
    assert.ok(server.requests.every((r) => r.method === 'GET'));
  });

  test('#16 AC1 a response for another data source is a mismatch', async () => {
    const server = await fake();
    const adapter = createNotionAdapter({
      token: server.token,
      apiBaseUrl: server.baseUrl,
      apiVersion: API_VERSION,
      dataSourceId: DATA_SOURCE_ID,
      fetch: async () => Response.json({ ...loadNotionFixture<Record<string, unknown>>('data-source.valid.json'), id: OTHER_DATA_SOURCE_ID }),
    });
    const result = await adapter.checkSchema();
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.message, /different data source/);
  });

  test('#16 the token never appears in a check message even if the API echoes it', async () => {
    const adapter = createNotionAdapter({
      token: 'ntn_secret_value',
      apiBaseUrl: 'http://127.0.0.1:9',
      apiVersion: API_VERSION,
      dataSourceId: DATA_SOURCE_ID,
      fetch: async () => Response.json({ object: 'error', code: 'unauthorized', message: 'bad token ntn_secret_value' }, { status: 401 }),
    });
    const result = await adapter.checkSchema();
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.message.includes('ntn_secret_value'), false);
  });

  test('#16 a data source id with other casing or dashes still matches', async () => {
    const server = await fake();
    const adapter = adapterFor(server);
    assert.deepEqual(await adapter.checkSchema(), { ok: true });
    const compact = createNotionAdapter({
      token: server.token,
      apiBaseUrl: server.baseUrl,
      apiVersion: API_VERSION,
      dataSourceId: DATA_SOURCE_ID.replace(/-/g, '').toUpperCase(),
      fetch: async () => Response.json({ ...loadNotionFixture<Record<string, unknown>>('data-source.valid.json') }),
    });
    assert.deepEqual(await compact.checkSchema(), { ok: true });
  });
});

describe('#16 redirects, API version and Project options', () => {
  async function listener(): Promise<{ baseUrl: string; seen: { path: string; authorization: string | undefined }[]; close: () => Promise<void> }> {
    const seen: { path: string; authorization: string | undefined }[] = [];
    const server = createServer((req, res) => {
      seen.push({ path: req.url ?? '', authorization: req.headers.authorization });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { baseUrl: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }

  test('#16 AC4 a redirect is never followed: the second host sees no request and no Authorization header', async () => {
    const elsewhere = await listener();
    try {
      const server = await fake({ redirectTo: elsewhere.baseUrl });
      const adapter = adapterFor(server);
      const schema = await adapter.checkSchema();
      assert.equal(schema.ok, false);
      if (!schema.ok) assert.match(schema.message, /HTTP 302/);
      assert.deepEqual(await adapter.listOpenTasks({ project: null, limit: 5 }), { ok: false, errorCode: 'NOTION_HTTP_302' });
      const created = await adapter.createTask(task());
      assert.deepEqual(created, { status: 'UNKNOWN', providerRef: null, errorCode: 'NOTION_HTTP_302' });
      assert.equal(server.requests.length > 0, true);
      assert.deepEqual(elsewhere.seen, []);
    } finally {
      await elsewhere.close();
    }
  });

  test('#16 an API version older than 2025-09-03 fails the startup check with a readable reason and writes nothing', async () => {
    const server = await fake();
    for (const apiVersion of ['2022-06-28', '2025-09-02', 'latest', '']) {
      const adapter = createNotionAdapter({ token: server.token, apiBaseUrl: server.baseUrl, apiVersion, dataSourceId: DATA_SOURCE_ID, timeoutMs: 2000 });
      const check = await adapter.checkSchema();
      assert.equal(check.ok, false, apiVersion);
      if (!check.ok) assert.match(check.message, /NOTION_API_VERSION must be 2025-09-03 or newer/);
      assert.deepEqual(await adapter.listOpenTasks({ project: null, limit: 5 }), { ok: false, errorCode: 'NOTION_UNSUPPORTED_API_VERSION' });
      assert.deepEqual(await adapter.createTask(task()), { status: 'FAILED', providerRef: null, errorCode: 'NOTION_UNSUPPORTED_API_VERSION' });
    }
    assert.equal(server.requests.length, 0);
    assert.equal(server.created.length, 0);
    const newer = createNotionAdapter({ token: server.token, apiBaseUrl: server.baseUrl, apiVersion: '2026-03-01', dataSourceId: DATA_SOURCE_ID, timeoutMs: 2000 });
    assert.deepEqual(await newer.checkSchema(), { ok: true });
  });

  test('#16 a select Project that is not an existing option is FAILED and does not extend the schema', async () => {
    const server = await fake();
    const result = await adapterFor(server).createTask(task({ project: 'Zephyr' }));
    assert.deepEqual(result, { status: 'FAILED', providerRef: null, errorCode: 'NOTION_INVALID_PROJECT' });
    assert.equal(posts(server, '/v1/pages').length, 0);
    assert.equal(server.created.length, 0);
  });

  test('#16 a Project option added after the first read is found by one re-read', async () => {
    const server = await fake();
    const adapter = adapterFor(server);
    assert.equal((await adapter.createTask(task({ project: 'Apollo' }))).status, 'SUCCEEDED');
    const schema = loadNotionFixture<{ properties: { Project: { select: { options: unknown[] } } } }>('data-source.valid.json');
    schema.properties.Project.select.options.push({ id: 'p3', name: 'Zephyr', color: 'blue', description: null });
    server.setSchema(schema as unknown as Record<string, unknown>);
    const result = await adapter.createTask(task({ project: 'Zephyr', requestId: 'req_second_000001' }));
    assert.equal(result.status, 'SUCCEEDED');
    assert.equal(server.created.length, 2);
  });

  test('#16 a rich_text Project accepts any text', async () => {
    const server = await fake({ schema: loadNotionFixture('data-source.project-rich-text.json') });
    const result = await adapterFor(server).createTask(task({ project: 'Zephyr' }));
    assert.equal(result.status, 'SUCCEEDED');
  });
});
