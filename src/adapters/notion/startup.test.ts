import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createApp } from '../../../apps/server/src/app.ts';
import { buildAdapters } from '../../../apps/server/src/adapters.ts';
import { silentLogger } from '../../../apps/server/src/log.ts';
import { testConfig } from '../../../apps/server/src/testing.ts';
import { createTestClock } from '../../agsemo/core/clock.ts';
import { DATA_SOURCE_ID, FAKE_TOKEN, loadNotionFixture, startFakeNotion } from './fake-server.ts';
import type { FakeNotion } from './fake-server.ts';

const open: FakeNotion[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

async function configFor(schemaFixture: string) {
  const server = await startFakeNotion({ schema: loadNotionFixture(schemaFixture) });
  open.push(server);
  const config = testConfig({
    NOTION_TOKEN: FAKE_TOKEN,
    NOTION_DATA_SOURCE_ID: DATA_SOURCE_ID,
    NOTION_API_BASE_URL: server.baseUrl,
    NOTION_PROJECT: 'Apollo',
  });
  return { server, config };
}

test('#16 buildAdapters wires the Notion adapter as tasks, context and schema checker', async () => {
  const { config, server } = await configFor('data-source.valid.json');
  const adapters = buildAdapters(config);
  assert.ok(adapters.notionSchema);
  assert.equal(adapters.notion, adapters.notionContext);
  const listed = await adapters.notionContext.listOpenTasks({ project: config.notion.project, limit: 30 });
  assert.equal(listed.ok && listed.tasks.length, 3);
  const created = await adapters.notion.createTask({
    title: 'Wired task',
    due: null,
    project: null,
    sourceUrl: null,
    requestId: 'req_wired_00001',
  });
  assert.equal(created.status, 'SUCCEEDED');
  assert.equal(server.created.length, 1);
});

test('#16 AC1 startup passes on the prepared schema', async () => {
  const { config, server } = await configFor('data-source.valid.json');
  const app = createApp({ config, clock: createTestClock(), logger: silentLogger });
  try {
    await app.preflight();
    assert.deepEqual(server.requests.map((r) => `${r.method} ${r.path}`), [`GET /v1/data_sources/${DATA_SOURCE_ID}`]);
  } finally {
    await app.close();
  }
});

test('#16 AC1 startup fails with a configuration error on a schema mismatch and writes nothing', async () => {
  const { config, server } = await configFor('data-source.invalid-missing-properties.json');
  const app = createApp({ config, clock: createTestClock(), logger: silentLogger });
  try {
    await assert.rejects(app.preflight(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /^Notion schema check failed: the Notion data source does not match the required schema/);
      assert.match(error.message, /"Due" must be a date property/);
      return true;
    });
    assert.ok(server.requests.every((r) => r.method === 'GET'));
    assert.equal(server.created.length, 0);
  } finally {
    await app.close();
  }
});
