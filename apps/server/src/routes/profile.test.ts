import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestClock } from '../../../../src/agsemo/core/clock.ts';
import { createLogger } from '../log.ts';
import { createKit, pairUser, seedItem, SEED_TEXT, startRouteServer } from '../services/identity-test-support.ts';

const BOT_SECRET = '7000000001:abcdefghijklmnopqrstuvwxyz012345';
const DISPLAY_NAME = 'Marlene Quuxsmith';

test('#12 AC4 the logs of a pair and forget flow contain no codes, secrets, tokens, names or message text', async () => {
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', clock: createTestClock(), write: (line) => lines.push(line) });
  const kit = createKit({ logger, env: { TELEGRAM_ALLOWED_CHAT_ID: '-1001234567890', TELEGRAM_BOT_TOKEN: BOT_SECRET } });
  const server = await startRouteServer(kit);
  try {
    const created = (await (await fetch(`${server.baseUrl}/v1/pairing/sessions`, { method: 'POST' })).json()) as {
      sessionId: string;
      code: string;
      pollSecret: string;
    };
    kit.consent.grant('2001');
    kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: DISPLAY_NAME, code: 'WRONGCDE' });
    assert.ok(kit.pairing.confirmFromBot({ telegramUserId: '2001', displayName: DISPLAY_NAME, code: created.code }).ok);
    const poll = (await (
      await fetch(`${server.baseUrl}/v1/pairing/sessions/${created.sessionId}`, { headers: { Authorization: `Bearer ${created.pollSecret}` } })
    ).json()) as { token: string };
    const principalId = kit.sessions.authenticate(poll.token)!.principal.id;
    seedItem(kit, principalId, [{ steps: [{ type: 'notion.create_task', status: 'PENDING' }, { type: 'telegram.reply', status: 'PENDING' }], state: 'CONFIRMED' }]);
    await fetch(`${server.baseUrl}/v1/profile`, { method: 'DELETE', headers: { Authorization: `Bearer ${poll.token}` } });
    pairUser(kit, '2002', DISPLAY_NAME);
    kit.privacy.forget('2002');
    kit.privacy.runRetention();

    const log = lines.join('\n');
    assert.ok(lines.length > 0);
    for (const secret of [created.code, created.pollSecret, poll.token, SEED_TEXT, 'zq-private-text', DISPLAY_NAME, BOT_SECRET]) {
      assert.ok(!log.includes(secret), `log must not contain ${secret.slice(0, 6)}...`);
    }
    assert.ok(!/Bearer\s+[A-Za-z0-9_-]{20,}/.test(log));
  } finally {
    await server.close();
    kit.close();
  }
});
