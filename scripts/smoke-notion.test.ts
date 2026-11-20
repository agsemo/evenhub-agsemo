import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { DATA_SOURCE_ID, FAKE_TOKEN, loadNotionFixture, startFakeNotion } from '../src/adapters/notion/fake-server.ts';
import type { FakeNotion, FakeNotionOptions } from '../src/adapters/notion/fake-server.ts';
import { SmokeError, smokeNotion } from './smoke-notion.ts';

const open: FakeNotion[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

async function fake(options?: FakeNotionOptions): Promise<FakeNotion> {
  const server = await startFakeNotion(options);
  open.push(server);
  return server;
}

function envFor(server: FakeNotion, extra: Record<string, string> = {}): Record<string, string> {
  return { NOTION_TOKEN: FAKE_TOKEN, NOTION_DATA_SOURCE_ID: DATA_SOURCE_ID, NOTION_API_BASE_URL: server.baseUrl, ...extra };
}

function collect(): { lines: string[]; write: (line: string) => void } {
  const lines: string[] = [];
  return { lines, write: (line) => void lines.push(line) };
}

test('#16 S7 smoke without --write checks the schema, queries, and writes nothing', async () => {
  const server = await fake();
  const out = collect();
  const result = await smokeNotion(envFor(server, { NOTION_PROJECT: 'Apollo' }), { write: out.write });
  assert.equal(result.schemaOk, true);
  assert.ok(result.tasks.length > 0);
  assert.equal(result.wrote, false);
  assert.equal(result.pageId, null);
  assert.equal(server.created.length, 0);
  assert.ok(server.requests.every((r) => r.path !== '/v1/pages'));
  const text = out.lines.join('\n');
  assert.match(text, /Notion API version: 2025-09-03/);
  assert.match(text, /pass --write/);
});

test('#16 S7 smoke with --write creates one page, prints its id and the version, and is not a live record on a fake', async () => {
  const server = await fake();
  const out = collect();
  const result = await smokeNotion(envFor(server), { argv: ['--write', '--run-id', 'run_s7_test'], write: out.write });
  assert.equal(server.created.length, 1);
  assert.equal(result.createStatus, 'SUCCEEDED');
  assert.equal(result.pageId, server.created[0]!.id);
  assert.equal(result.requestId, 'req_run_s7_test');
  assert.equal(result.live, false);
  const text = out.lines.join('\n');
  assert.ok(text.includes(`Created page: ${String(server.created[0]!.id)}`));
  assert.ok(text.includes('Run id: run_s7_test'));
  assert.match(text, /Notion API version: 2025-09-03/);
  assert.match(text, /S7 stays NOT_RUN/);
  assert.equal(text.includes(FAKE_TOKEN), false);
  const sent = server.requests.find((r) => r.path === '/v1/pages')!.body as { properties: { RequestId: { rich_text: { text: { content: string } }[] } } };
  assert.equal(sent.properties.RequestId.rich_text[0]!.text.content, 'req_run_s7_test');
});

test('#16 S7 smoke generates a distinct run id per run', async () => {
  const server = await fake();
  const first = await smokeNotion(envFor(server), { argv: ['--write'], write: () => {} });
  const second = await smokeNotion(envFor(server), { argv: ['--write'], write: () => {} });
  assert.notEqual(first.runId, second.runId);
  assert.notEqual(first.pageId, second.pageId);
  assert.equal(server.created.length, 2);
});

test('#16 S7 smoke refuses without credentials or with bad arguments, and sends nothing', async () => {
  const server = await fake();
  await assert.rejects(smokeNotion({ NOTION_API_BASE_URL: server.baseUrl }), /NOTION_TOKEN and NOTION_DATA_SOURCE_ID/);
  await assert.rejects(smokeNotion(envFor(server), { argv: ['--create'] }), SmokeError);
  await assert.rejects(smokeNotion(envFor(server), { argv: ['--write', '--run-id', 'a b'] }), /--run-id/);
  assert.equal(server.requests.length, 0);
});

test('#16 S7 smoke stops before any write when the schema does not match', async () => {
  const server = await fake({ schema: loadNotionFixture('data-source.invalid-missing-properties.json') });
  await assert.rejects(smokeNotion(envFor(server), { argv: ['--write'], write: () => {} }), /schema check failed/);
  assert.equal(server.created.length, 0);
  assert.ok(server.requests.every((r) => r.method === 'GET'));
});

test('#16 S7 smoke stops before any write when the API version is too old', async () => {
  const server = await fake();
  await assert.rejects(
    smokeNotion(envFor(server, { NOTION_API_VERSION: '2022-06-28' }), { argv: ['--write'], write: () => {} }),
    /schema check failed.*2025-09-03 or newer/,
  );
  assert.equal(server.requests.length, 0);
});

test('#16 S7 smoke reports an UNKNOWN create without retrying', async () => {
  const server = await fake();
  server.createBehaviors.push({ kind: 'write-then-drop' });
  await assert.rejects(smokeNotion(envFor(server), { argv: ['--write', '--run-id', 'run_unknown'], write: () => {} }), /UNKNOWN.*not retried.*req_run_unknown/);
  assert.equal(server.requests.filter((r) => r.path === '/v1/pages').length, 1);
});

test('#16 S7 smoke refuses a cleartext API base URL for a non-local host and sends nothing', async () => {
  let calls = 0;
  const counting = (async () => {
    calls += 1;
    throw new Error('must not be called');
  }) as unknown as typeof fetch;
  const env = { NOTION_TOKEN: FAKE_TOKEN, NOTION_DATA_SOURCE_ID: DATA_SOURCE_ID, NOTION_API_BASE_URL: 'http://notion.example.com' };
  await assert.rejects(smokeNotion(env, { fetch: counting, write: () => {} }), (error: unknown) => {
    assert.ok(error instanceof SmokeError);
    assert.match(error.message, /https/);
    return true;
  });
  assert.equal(calls, 0);
});
