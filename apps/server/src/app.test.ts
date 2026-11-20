import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestClock } from '../../../src/agsemo/core/clock.ts';
import type { Logger } from '../../../src/agsemo/core/ports.ts';
import { createApp } from './app.ts';
import { testConfig } from './testing.ts';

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
