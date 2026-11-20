import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { POLICY_VERSION } from './consent.ts';
import { createKit, countRows } from './identity-test-support.ts';

const USER = '2001';

test('#9 the consent notice states sources, provider processing, retention and /forget', () => {
  const kit = createKit();
  try {
    const notice = kit.consent.notice();
    assert.equal(notice.policyVersion, POLICY_VERSION);
    assert.match(notice.text, /\/handoff/);
    assert.match(notice.text, /Telegram group/);
    assert.match(notice.text, /third-party/i);
    assert.match(notice.text, /speech-to-text/);
    assert.match(notice.text, /1 hour/);
    assert.match(notice.text, /24 hours/);
    assert.match(notice.text, /7 days/);
    assert.match(notice.text, /\/forget/);
    assert.match(notice.text, /I agree/);
  } finally {
    kit.close();
  }
});

test('#12 the notice reflects the configured retention windows', () => {
  const kit = createKit({ env: { RETENTION_AUDIO_MINUTES: '30', RETENTION_TEXT_HOURS: '1', RETENTION_RECEIPT_DAYS: '1' } });
  try {
    const { text } = kit.consent.notice();
    assert.match(text, /30 minutes/);
    assert.match(text, /after 1 hour/);
    assert.match(text, /after 1 day/);
  } finally {
    kit.close();
  }
});

test('P0-02 no consent until it is granted, and nothing is stored for other users', () => {
  const kit = createKit();
  try {
    assert.equal(kit.consent.hasConsent(USER), false);
    kit.consent.grant(USER);
    assert.equal(kit.consent.hasConsent(USER), true);
    assert.equal(kit.consent.hasConsent('2002'), false);
    assert.equal(countRows(kit, 'principals'), 0);
  } finally {
    kit.close();
  }
});

test('#9 grant is idempotent and keeps the first grant time while consent stays active', () => {
  const kit = createKit();
  try {
    kit.consent.grant(USER);
    const first = kit.db.prepare('SELECT granted_at FROM consents WHERE telegram_user_id = ?').get(USER) as { granted_at: string };
    kit.clock.advance(60_000);
    kit.consent.grant(USER);
    const second = kit.db.prepare('SELECT granted_at FROM consents WHERE telegram_user_id = ?').get(USER) as { granted_at: string };
    assert.equal(second.granted_at, first.granted_at);
    assert.equal(countRows(kit, 'consents'), 1);
  } finally {
    kit.close();
  }
});

test('#9 revoke removes consent, and a later grant clears the revocation', () => {
  const kit = createKit();
  try {
    kit.consent.grant(USER);
    kit.consent.revoke(USER);
    assert.equal(kit.consent.hasConsent(USER), false);
    kit.consent.revoke(USER);
    kit.consent.grant(USER);
    assert.equal(kit.consent.hasConsent(USER), true);
    assert.equal(
      (kit.db.prepare('SELECT revoked_at FROM consents WHERE telegram_user_id = ?').get(USER) as { revoked_at: string | null }).revoked_at,
      null,
    );
  } finally {
    kit.close();
  }
});

test('#9 consent given for an older policy version does not count', () => {
  const kit = createKit();
  try {
    kit.consent.grant(USER);
    kit.db.prepare("UPDATE consents SET policy_version = 'old' WHERE telegram_user_id = ?").run(USER);
    assert.equal(kit.consent.hasConsent(USER), false);
    kit.consent.grant(USER);
    assert.equal(kit.consent.hasConsent(USER), true);
  } finally {
    kit.close();
  }
});

test('Telegram ids stay decimal strings: large ids work, malformed ids are refused', () => {
  const kit = createKit();
  try {
    const big = '9007199254740993';
    kit.consent.grant(big);
    assert.equal(kit.consent.hasConsent(big), true);
    assert.equal(kit.consent.hasConsent('9007199254740992'), false);
    assert.throws(() => kit.consent.grant('12abc'), (error) => error instanceof ApiError && error.code === 'BAD_REQUEST');
    assert.throws(() => kit.consent.grant(''), ApiError);
    assert.equal(kit.consent.hasConsent("1' OR '1'='1"), false);
  } finally {
    kit.close();
  }
});
