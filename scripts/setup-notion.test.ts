import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { DATA_SOURCE_ID, FAKE_TOKEN, startFakeNotion } from '../src/adapters/notion/fake-server.ts';
import type { FakeNotion } from '../src/adapters/notion/fake-server.ts';
import { createNotionAdapter } from '../src/adapters/notion/index.ts';
import { SetupError, buildSetupPlan, setupNotion } from './setup-notion.ts';

const PARENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const open: FakeNotion[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

async function emptyFake(): Promise<FakeNotion> {
  const server = await startFakeNotion({ seed: false });
  open.push(server);
  return server;
}

function collect(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => void lines.push(line) };
}

test('#16 setup refuses to run without NOTION_TOKEN and NOTION_PARENT_PAGE_ID and sends nothing', async () => {
  const server = await emptyFake();
  const env = { NOTION_API_BASE_URL: server.baseUrl };
  await assert.rejects(setupNotion(env), (error: unknown) => {
    assert.ok(error instanceof SetupError);
    assert.match(error.message, /NOTION_TOKEN and NOTION_PARENT_PAGE_ID/);
    return true;
  });
  await assert.rejects(setupNotion({ ...env, NOTION_TOKEN: FAKE_TOKEN }), /NOTION_PARENT_PAGE_ID/);
  await assert.rejects(setupNotion({ ...env, NOTION_PARENT_PAGE_ID: PARENT }), /NOTION_TOKEN/);
  await assert.rejects(setupNotion({ ...env, NOTION_TOKEN: FAKE_TOKEN, NOTION_PARENT_PAGE_ID: 'not-a-page-id' }), /page id/);
  assert.equal(server.requests.length, 0);
});

test('#16 setup --dry-run prints the plan and makes no request, even without credentials', async () => {
  const server = await emptyFake();
  const out = collect();
  const result = await setupNotion({ NOTION_API_BASE_URL: server.baseUrl }, { argv: ['--dry-run'], write: out.write });
  assert.equal(result.dryRun, true);
  assert.equal(server.requests.length, 0);
  const text = out.lines.join('\n');
  for (const name of ['Name: title', 'Status: select', 'Due: date', 'Source: url', 'RequestId: rich_text', 'Project: select']) {
    assert.ok(text.includes(name), name);
  }
  assert.match(text, /Todo, Doing, Done/);
  assert.match(text, /A real run needs: NOTION_TOKEN, NOTION_PARENT_PAGE_ID/);
  assert.equal(text.includes(FAKE_TOKEN), false);
});

test('#16 setup rejects unknown arguments', async () => {
  await assert.rejects(setupNotion({}, { argv: ['--force'] }), /unknown argument/);
});

test('#16 setup creates the database, the synthetic tasks, and the result passes the schema check', async () => {
  const server = await emptyFake();
  const out = collect();
  const env = { NOTION_TOKEN: FAKE_TOKEN, NOTION_PARENT_PAGE_ID: PARENT, NOTION_API_BASE_URL: server.baseUrl };
  const result = await setupNotion(env, { write: out.write });

  assert.equal(result.dryRun, false);
  assert.equal(server.databases.length, 1);
  assert.equal(server.databases[0]!.parentPageId, PARENT);
  const dataSourceId = server.databases[0]!.dataSourceId;
  assert.equal(result.dataSourceId, dataSourceId);
  assert.equal(result.createdTaskIds.length, buildSetupPlan(PARENT).tasks.length);
  assert.equal(server.dataSources.get(dataSourceId)!.pages.length, result.createdTaskIds.length);

  const adapter = createNotionAdapter({ token: FAKE_TOKEN, apiBaseUrl: server.baseUrl, apiVersion: '2025-09-03', dataSourceId });
  assert.deepEqual(await adapter.checkSchema(), { ok: true });
  const open = await adapter.listOpenTasks({ project: 'Apollo', limit: 30 });
  assert.equal(open.ok && open.tasks.length, 3);

  const text = out.lines.join('\n');
  assert.ok(text.includes(`NOTION_DATA_SOURCE_ID=${dataSourceId}`));
  assert.equal(text.includes(FAKE_TOKEN), false, 'the token is never printed');
  assert.equal(server.requests.some((r) => r.path === `/v1/data_sources/${DATA_SOURCE_ID}`), false);
});

test('#16 setup stops at the first failure, reports it, and does not retry', async () => {
  const server = await emptyFake();
  server.createBehaviors.push({ kind: 'status', status: 400, body: { object: 'error', code: 'validation_error', message: 'synthetic' } });
  const env = { NOTION_TOKEN: FAKE_TOKEN, NOTION_PARENT_PAGE_ID: PARENT, NOTION_API_BASE_URL: server.baseUrl };
  await assert.rejects(setupNotion(env, { write: () => undefined }), /HTTP 400 \(validation_error\).*0 of \d+ tasks exist/);
  assert.equal(server.requests.filter((r) => r.path === '/v1/pages').length, 1);
});

test('#16 setup reports a rejected token without echoing it', async () => {
  const server = await emptyFake();
  const env = { NOTION_TOKEN: 'ntn_other_token', NOTION_PARENT_PAGE_ID: PARENT, NOTION_API_BASE_URL: server.baseUrl };
  await assert.rejects(setupNotion(env, { write: () => undefined }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /HTTP 401 \(unauthorized\)/);
    assert.equal(error.message.includes('ntn_other_token'), false);
    return true;
  });
});

test('#16 setup never follows a redirect: the Authorization header does not leave the host', async () => {
  const seen: (string | undefined)[] = [];
  const elsewhere = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolve) => elsewhere.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = elsewhere.address() as AddressInfo;
    const server = await startFakeNotion({ seed: false, redirectTo: `http://127.0.0.1:${port}` });
    open.push(server);
    const env = { NOTION_TOKEN: FAKE_TOKEN, NOTION_PARENT_PAGE_ID: PARENT, NOTION_API_BASE_URL: server.baseUrl };
    await assert.rejects(setupNotion(env, { write: () => {} }), /HTTP 302/);
    assert.deepEqual(seen, []);
    assert.equal(server.databases.length, 0);
  } finally {
    await new Promise<void>((resolve) => elsewhere.close(() => resolve()));
  }
});

const REAL_ENV = { NOTION_TOKEN: FAKE_TOKEN, NOTION_PARENT_PAGE_ID: PARENT };
const MAY_EXIST = /may already exist.*before running again/;

test('#16 setup warns that the database may exist after a timeout or network error on its creation', async () => {
  const failing = (async () => {
    throw new TypeError('socket hang up');
  }) as unknown as typeof fetch;
  await assert.rejects(setupNotion({ ...REAL_ENV, NOTION_API_BASE_URL: 'http://127.0.0.1:1' }, { fetch: failing, write: () => {} }), MAY_EXIST);
});

test('#16 setup warns that the database may exist when a 200 answer has an unreadable body', async () => {
  const cutOff = (async () => ({
    status: 200,
    text: async () => {
      throw new Error('aborted');
    },
  })) as unknown as typeof fetch;
  await assert.rejects(setupNotion({ ...REAL_ENV, NOTION_API_BASE_URL: 'http://127.0.0.1:1' }, { fetch: cutOff, write: () => {} }), (error: unknown) => {
    assert.ok(error instanceof SetupError);
    assert.match(error.message, /HTTP 200/);
    assert.match(error.message, MAY_EXIST);
    return true;
  });
});

test('#16 setup warns about a possible duplicate after a 5xx on a task page, and not after a clear 4xx', async () => {
  const server = await emptyFake();
  server.createBehaviors.push({ kind: 'status', status: 500, body: { object: 'error', code: 'internal_server_error', message: 'synthetic' } });
  await assert.rejects(setupNotion({ ...REAL_ENV, NOTION_API_BASE_URL: server.baseUrl }, { write: () => {} }), MAY_EXIST);

  const refused = await emptyFake();
  refused.createBehaviors.push({ kind: 'status', status: 400, body: { object: 'error', code: 'validation_error', message: 'synthetic' } });
  await assert.rejects(setupNotion({ ...REAL_ENV, NOTION_API_BASE_URL: refused.baseUrl }, { write: () => {} }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(MAY_EXIST.test(error.message), false);
    return true;
  });
});

test('#16 setup refuses a cleartext API base URL for a non-local host and sends nothing', async () => {
  let calls = 0;
  const counting = (async () => {
    calls += 1;
    throw new Error('must not be called');
  }) as unknown as typeof fetch;
  for (const url of ['http://notion.example.com', 'http://10.0.0.5:8080']) {
    await assert.rejects(setupNotion({ ...REAL_ENV, NOTION_API_BASE_URL: url }, { fetch: counting, write: () => {} }), (error: unknown) => {
      assert.ok(error instanceof SetupError);
      assert.match(error.message, /https/);
      return true;
    });
  }
  assert.equal(calls, 0);
});
