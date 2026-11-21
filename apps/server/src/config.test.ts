import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, loadConfig } from './config.ts';

test('defaults are valid and nothing is allowed by CORS', () => {
  const config = loadConfig({});
  assert.deepEqual(config.http.allowedOrigins, []);
  assert.equal(config.http.port, 8787);
  assert.equal(config.proposalTtlSeconds, 120);
  assert.equal(config.pairingCodeTtlSeconds, 300);
  assert.equal(config.sessionTtlSeconds, 86_400);
  assert.equal(config.telegram.mode, 'off');
  assert.deepEqual(config.demoWrites, { dailyLimit: 0, principalDailyLimit: 0 });
  assert.equal(config.notion.apiVersion, '2025-09-03');
});

test('demo write budgets are strict bounded integers', () => {
  assert.deepEqual(loadConfig({ DEMO_DAILY_WRITE_LIMIT: '12', DEMO_PRINCIPAL_DAILY_WRITE_LIMIT: '4' }).demoWrites,
    { dailyLimit: 12, principalDailyLimit: 4 });
  for (const value of ['-1', '100001', '1.5', 'abc']) {
    assert.throws(() => loadConfig({ DEMO_DAILY_WRITE_LIMIT: value }), /DEMO_DAILY_WRITE_LIMIT/);
    assert.throws(() => loadConfig({ DEMO_PRINCIPAL_DAILY_WRITE_LIMIT: value }), /DEMO_PRINCIPAL_DAILY_WRITE_LIMIT/);
  }
});

test('empty values from an env file count as unset', () => {
  const config = loadConfig({ PORT: '', ALLOWLISTED_ORIGINS: '', TELEGRAM_MODE: '', TELEGRAM_BOT_TOKEN: '' });
  assert.equal(config.http.port, 8787);
  assert.equal(config.telegram.botToken, null);
});

test('parses origins, bot id and ids as strings', () => {
  const config = loadConfig({
    ALLOWLISTED_ORIGINS: 'https://a.example.test, http://localhost:5173',
    TELEGRAM_MODE: 'polling',
    TELEGRAM_BOT_TOKEN: '7000000001:abcdefghijklmnopqrstuvwxyz012345',
    TELEGRAM_ALLOWED_CHAT_ID: '-1001234567890',
    TELEGRAM_OWNER_USER_IDS: '5000000001',
  });
  assert.deepEqual(config.http.allowedOrigins, ['https://a.example.test', 'http://localhost:5173']);
  assert.equal(config.telegram.botId, '7000000001');
  assert.equal(config.telegram.allowedChatId, '-1001234567890');
});

test('reports every problem at once with the variable name', () => {
  assert.throws(
    () =>
      loadConfig({
        PORT: 'abc',
        ALLOWLISTED_ORIGINS: '*, https://a.example.test/path',
        TELEGRAM_MODE: 'webhook',
        NOTION_TOKEN: 'x',
        DEFAULT_TIMEZONE: 'Mars/Base',
      }),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      const text = error.message;
      for (const name of ['PORT', 'ALLOWLISTED_ORIGINS', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'NOTION_DATA_SOURCE_ID', 'DEFAULT_TIMEZONE']) {
        assert.ok(text.includes(name), `${name} missing from: ${text}`);
      }
      return true;
    },
  );
});

test('errors never echo secret values', () => {
  const secret = 'super-secret-value-123';
  try {
    loadConfig({ TELEGRAM_BOT_TOKEN: secret, TELEGRAM_MODE: 'polling' });
    assert.fail('expected ConfigError');
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.ok(!error.message.includes(secret));
  }
});

test('the proposal lifetime can be shortened but never exceeds 120 seconds', () => {
  assert.equal(loadConfig({ PROPOSAL_TTL_SECONDS: '30' }).proposalTtlSeconds, 30);
  assert.equal(loadConfig({ PROPOSAL_TTL_SECONDS: '120' }).proposalTtlSeconds, 120);
  assert.throws(() => loadConfig({ PROPOSAL_TTL_SECONDS: '121' }), /PROPOSAL_TTL_SECONDS/);
});

test('Telegram chat and topic ids are strict decimals', () => {
  assert.equal(loadConfig({ TELEGRAM_ALLOWED_CHAT_ID: '-1001234567890', TELEGRAM_ALLOWED_THREAD_ID: '77' }).telegram.allowedThreadId, '77');
  for (const bad of ['007', '-0', '0', '1-2', 'abc']) {
    assert.throws(() => loadConfig({ TELEGRAM_ALLOWED_CHAT_ID: bad }), /TELEGRAM_ALLOWED_CHAT_ID/, bad);
  }
  assert.throws(() => loadConfig({ TELEGRAM_ALLOWED_THREAD_ID: '-5' }), /TELEGRAM_ALLOWED_THREAD_ID/);
});

test('TRUST_PROXY is off by default and must be a boolean', () => {
  assert.equal(loadConfig({}).http.trustProxy, false);
  assert.equal(loadConfig({ TRUST_PROXY: 'true' }).http.trustProxy, true);
  assert.throws(() => loadConfig({ TRUST_PROXY: 'maybe' }), /TRUST_PROXY/);
});

test('a running Telegram integration with an allowed chat needs an explicit owner list', () => {
  const base = { TELEGRAM_BOT_TOKEN: '7000000001:abcdefghijklmnopqrstuvwxyz012345', TELEGRAM_ALLOWED_CHAT_ID: '-1001234567890' };
  for (const mode of ['polling', 'webhook']) {
    const env = { ...base, TELEGRAM_MODE: mode, TELEGRAM_WEBHOOK_SECRET: 'hook-secret' };
    assert.throws(() => loadConfig(env), /TELEGRAM_OWNER_USER_IDS is required/, mode);
    assert.deepEqual(loadConfig({ ...env, TELEGRAM_OWNER_USER_IDS: '5000000001' }).telegram.ownerUserIds, ['5000000001']);
  }
  // With Telegram off nothing can reach the binding, and without an allowed chat there is nothing to own.
  assert.doesNotThrow(() => loadConfig({ TELEGRAM_ALLOWED_CHAT_ID: '-1001234567890' }));
  assert.doesNotThrow(() => loadConfig({ TELEGRAM_MODE: 'polling', TELEGRAM_BOT_TOKEN: base.TELEGRAM_BOT_TOKEN }));
});

test('endpoints that receive secrets must use https, or http only on a loopback host', () => {
  for (const name of ['TELEGRAM_API_BASE_URL', 'NOTION_API_BASE_URL', 'PLANNER_API_BASE_URL', 'STT_API_BASE_URL']) {
    for (const ok of ['https://api.example.test', 'http://127.0.0.1:9000', 'http://localhost:9000/', 'http://[::1]:9000']) {
      assert.doesNotThrow(() => loadConfig({ [name]: ok }), `${name} ${ok}`);
    }
    for (const bad of ['http://api.example.test', 'http://10.0.0.5:9000', 'http://localhost.example.test']) {
      assert.throws(() => loadConfig({ [name]: bad }), new RegExp(`${name} must use https`), `${name} ${bad}`);
    }
  }
  // A rejected value is reported with the other problems, not thrown later by an adapter.
  assert.throws(
    () => loadConfig({ NOTION_API_BASE_URL: 'http://notion.example.test', PORT: 'abc' }),
    (error: unknown) => error instanceof ConfigError && error.problems.length === 2,
  );
});

test('#25 planner defaults: no provider, the demo quota of 30 turns a day, a 25 second budget', () => {
  const config = loadConfig({});
  assert.equal(config.planner.provider, 'none');
  assert.equal(config.planner.model, null);
  assert.equal(config.planner.dailyTurns, 30);
  assert.equal(config.planner.timeoutMs, 25_000);
  assert.equal(config.planner.backup.provider, 'none');
  assert.equal(config.stt.model, null);
  assert.equal(config.stt.timeoutMs, 12_000);
});

test('#25 the planner, its backup and the quota are read from the environment', () => {
  const config = loadConfig({
    PLANNER_PROVIDER: 'anthropic',
    PLANNER_API_KEY: 'planner_fake_key_1',
    PLANNER_API_BASE_URL: 'http://127.0.0.1:9100',
    PLANNER_MODEL: 'claude-test-model',
    PLANNER_TIMEOUT_MS: '9000',
    PLANNER_DAILY_TURNS: '12',
    PLANNER_BACKUP_PROVIDER: 'openrouter',
    PLANNER_BACKUP_API_KEY: 'backup_fake_key_1',
    PLANNER_BACKUP_API_BASE_URL: 'http://127.0.0.1:9101',
    PLANNER_BACKUP_MODEL: 'vendor/backup-model',
  });
  assert.equal(config.planner.provider, 'anthropic');
  assert.equal(config.planner.model, 'claude-test-model');
  assert.equal(config.planner.timeoutMs, 9000);
  assert.equal(config.planner.dailyTurns, 12);
  assert.deepEqual(config.planner.backup, {
    provider: 'openrouter',
    apiKey: 'backup_fake_key_1',
    apiBaseUrl: 'http://127.0.0.1:9101',
    model: 'vendor/backup-model',
  });
});

test('#25 planner configuration problems are all reported and never echo a key', () => {
  const cases: [Record<string, string>, string][] = [
    [{ PLANNER_PROVIDER: 'openrouter', PLANNER_API_KEY: 'planner_fake_key_1' }, 'PLANNER_MODEL'],
    [{ PLANNER_PROVIDER: 'anthropic' }, 'PLANNER_API_KEY'],
    [{ PLANNER_BACKUP_PROVIDER: 'anthropic', PLANNER_BACKUP_API_KEY: 'backup_fake_key_1' }, 'PLANNER_BACKUP_PROVIDER needs PLANNER_PROVIDER'],
    [{ PLANNER_PROVIDER: 'anthropic', PLANNER_API_KEY: 'planner_fake_key_1', PLANNER_BACKUP_PROVIDER: 'anthropic' }, 'PLANNER_BACKUP_API_KEY'],
    [{ PLANNER_PROVIDER: 'anthropic', PLANNER_API_KEY: 'planner_fake_key_1', PLANNER_BACKUP_PROVIDER: 'openrouter', PLANNER_BACKUP_API_KEY: 'backup_fake_key_1' }, 'PLANNER_BACKUP_MODEL'],
    [{ PLANNER_DAILY_TURNS: '0' }, 'PLANNER_DAILY_TURNS'],
    [{ PLANNER_TIMEOUT_MS: '10' }, 'PLANNER_TIMEOUT_MS'],
    [{ PLANNER_PROVIDER: 'gpt' }, 'PLANNER_PROVIDER'],
    [{ PLANNER_PROVIDER: 'anthropic', PLANNER_API_KEY: 'planner_fake_key_1', PLANNER_API_BASE_URL: 'http://api.example.test' }, 'PLANNER_API_BASE_URL'],
    [{ PLANNER_BACKUP_API_BASE_URL: 'http://backup.example.test' }, 'PLANNER_BACKUP_API_BASE_URL'],
    [{ STT_MODEL: 'fake-transcribe' }, 'STT_API_KEY'],
  ];
  for (const [env, expected] of cases) {
    assert.throws(
      () => loadConfig(env),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.ok(error.message.includes(expected), `${expected} missing from: ${error.message}`);
        assert.ok(!/fake_key/.test(error.message));
        return true;
      },
    );
  }
  // A self-hosted speech server needs no key, and the hosted one needs one.
  assert.equal(loadConfig({ STT_MODEL: 'fake-transcribe', STT_API_BASE_URL: 'http://127.0.0.1:9200' }).stt.apiKey, null);
  assert.equal(loadConfig({ STT_MODEL: 'fake-transcribe', STT_API_KEY: 'stt_fake_key_1' }).stt.model, 'fake-transcribe');
});
