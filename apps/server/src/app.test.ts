import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createTestClock } from '../../../src/agsemo/core/clock.ts';
import type { Logger } from '../../../src/agsemo/core/ports.ts';
import { createApp } from './app.ts';
import { testConfig } from './testing.ts';
import { createFakeAdapters, proposalState, seedConfirmedProposal, seedPrincipal, stepStatus } from './worker/test-support.ts';

const BOT_TOKEN = '7000000001:abcdefghijklmnopqrstuvwxyz012345';
// A closed local port: if a real adapter ever polls during this test it fails fast and offline.
const OFFLINE = 'http://127.0.0.1:9';

function spyLogger(): { logger: Logger; events: string[] } {
  const events: string[] = [];
  const record = (event: string) => {
    events.push(event);
  };
  return { events, logger: { debug: record, info: record, warn: record, error: record } };
}

test('the app boots with Telegram and Notion tokens configured', async () => {
  const { logger } = spyLogger();
  const config = testConfig({
    TELEGRAM_MODE: 'polling',
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_API_BASE_URL: OFFLINE,
    NOTION_TOKEN: 'ntn_test_value',
    NOTION_DATA_SOURCE_ID: 'ds_test',
    NOTION_API_BASE_URL: OFFLINE,
  });
  const app = createApp({ config, clock: createTestClock(), logger });
  try {
    await app.preflight().catch(() => undefined);
    app.startBackground();
  } finally {
    await app.close();
  }
});

test('a webhook-mode app with a bot token boots', async () => {
  const { logger } = spyLogger();
  const config = testConfig({
    TELEGRAM_MODE: 'webhook',
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: 'whsecret',
    TELEGRAM_API_BASE_URL: OFFLINE,
  });
  const app = createApp({ config, clock: createTestClock(), logger });
  await app.close();
});

test('service overrides are the instances exposed to routes', async () => {
  const consent = {
    notice: () => ({ policyVersion: 'p-test', text: 'notice' }),
    grant() {},
    revoke() {},
    hasConsent: () => true,
  };
  const directory = {
    findByTelegramUserId: () => null,
    get: () => null,
    resolveOwner: () => 'prn_1',
    bindSource() {},
  };
  const app = createApp({ config: testConfig(), clock: createTestClock(), logger: spyLogger().logger, services: { consent, directory } });
  try {
    assert.equal(app.deps.services.consent, consent);
    assert.equal(app.deps.services.directory, directory);
  } finally {
    await app.close();
  }
});

test('P0-10 starting the background work turns a step left in SENDING into UNKNOWN, skips Telegram and sends nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-restart-'));
  const path = join(dir, 'agsemo.db');
  const clock = createTestClock();
  try {
    // The first process claimed the Notion step (SENDING) and was killed before it recorded a result.
    const before = createApp({ config: testConfig({ DATABASE_PATH: path }), clock, logger: spyLogger().logger });
    const owner = seedPrincipal(before.deps.db, clock);
    const seeded = seedConfirmedProposal(before.deps.db, clock, { ownerId: owner });
    before.deps.db
      .prepare("UPDATE outbox_steps SET status = 'SENDING', attempt_count = 1, started_at = ? WHERE id = ?")
      .run(clock.now().toISOString(), seeded.notionRowId);
    before.deps.db.prepare("UPDATE proposals SET state = 'EXECUTING' WHERE id = ?").run(seeded.proposalId);
    await before.close();

    const fakes = createFakeAdapters();
    const { logger, events } = spyLogger();
    const after = createApp({
      config: testConfig({ DATABASE_PATH: path, WORKER_POLL_MS: '10' }),
      clock,
      logger,
      adapters: { notion: fakes.notion, telegram: fakes.telegram },
    });
    try {
      after.startBackground();
      // Recovery runs before the loops start, so the answer is there at once.
      assert.equal(stepStatus(after.deps.db, seeded.notionRowId), 'UNKNOWN');
      assert.equal(stepStatus(after.deps.db, seeded.telegramRowId), 'SKIPPED');
      assert.equal(proposalState(after.deps.db, seeded.proposalId), 'UNKNOWN');
      assert.ok(events.includes('outbox.recovered_sending_steps'));
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.deepEqual(fakes.order, [], 'the worker did not send the step again');
      const row = after.deps.db.prepare("SELECT error_code FROM outbox_steps WHERE id = ?").get(seeded.notionRowId) as { error_code: string };
      assert.equal(row.error_code, 'INTERRUPTED_DURING_SEND');
    } finally {
      await after.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a public https address on a loopback bind without TRUST_PROXY warns that clients share one rate limit', async () => {
  const warned = spyLogger();
  const behind = createApp({
    config: testConfig({ PUBLIC_API_BASE: 'https://api.example.test' }),
    clock: createTestClock(),
    logger: warned.logger,
  });
  await behind.close();
  assert.ok(warned.events.includes('config.trust_proxy_off_behind_proxy'));

  for (const env of [{ PUBLIC_API_BASE: 'https://api.example.test', TRUST_PROXY: 'true' }, {}] as Record<string, string>[]) {
    const quiet = spyLogger();
    const app = createApp({ config: testConfig(env), clock: createTestClock(), logger: quiet.logger });
    await app.close();
    assert.ok(!quiet.events.includes('config.trust_proxy_off_behind_proxy'), JSON.stringify(env));
  }
});
