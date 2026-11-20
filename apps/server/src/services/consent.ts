import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { newId } from '../../../../src/agsemo/core/ids.ts';
import type { Config } from '../config.ts';
import type { ConsentDeps, ConsentNotice, ConsentService } from './index.ts';

/** Bump when the notice changes in substance: everyone has to agree again. */
export const POLICY_VERSION = '2026-11-v1';

const TELEGRAM_USER_ID = /^[1-9][0-9]{0,19}$/;

export function isTelegramUserId(value: unknown): value is string {
  return typeof value === 'string' && TELEGRAM_USER_ID.test(value);
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

function minutesText(minutes: number): string {
  return minutes % 60 === 0 ? plural(minutes / 60, 'hour') : plural(minutes, 'minute');
}

function buildNotice(config: Config): ConsentNotice {
  const { audioMinutes, textHours, receiptDays } = config.retention;
  const text = [
    'Before you start: what agsemo does with your data.',
    '',
    'Sources. agsemo reads only messages that are sent with /handoff in the one Telegram group (or topic) this bot is set up for, plus what you choose or dictate on your Even Realities G2 glasses. Other messages in the group are not stored.',
    '',
    'Processing by providers. To prepare a task or a reply and to turn speech into text, short fragments (the handoff text, titles of related tasks, your dictation) can be sent to third-party AI and speech-to-text providers. Nothing is written to Notion or posted to Telegram until you confirm the exact preview on the glasses.',
    '',
    `Retention. Raw audio is dropped after processing and kept at most ${minutesText(audioMinutes)}. Message texts are removed after ${plural(textHours, 'hour')}. Receipts without content are removed after ${plural(receiptDays, 'day')}.`,
    '',
    'Your control. Send /forget to this bot at any time. It revokes your consent and device tokens, deletes your working data and stops steps that have not started yet. Replies already posted to Telegram and tasks already created in Notion are not taken back.',
    '',
    'Tap "I agree" to continue. Without agreement no profile is created and nothing is processed.',
  ].join('\n');
  return { policyVersion: POLICY_VERSION, text };
}

export function createConsentService(deps: ConsentDeps): ConsentService {
  const { db, clock } = deps;
  const notice = buildNotice(deps.config);

  const upsert = db.prepare(`
    INSERT INTO consents (id, telegram_user_id, policy_version, granted_at, revoked_at)
    VALUES (?, ?, ?, ?, NULL)
    ON CONFLICT (telegram_user_id) DO UPDATE SET
      granted_at = CASE WHEN consents.revoked_at IS NULL AND consents.policy_version = excluded.policy_version
                        THEN consents.granted_at ELSE excluded.granted_at END,
      policy_version = excluded.policy_version,
      revoked_at = NULL
  `);
  const revokeStatement = db.prepare('UPDATE consents SET revoked_at = ? WHERE telegram_user_id = ? AND revoked_at IS NULL');
  const active = db.prepare(
    'SELECT 1 AS ok FROM consents WHERE telegram_user_id = ? AND revoked_at IS NULL AND policy_version = ?',
  );

  return {
    notice: () => notice,
    grant(telegramUserId) {
      if (!isTelegramUserId(telegramUserId)) throw new ApiError('BAD_REQUEST', 'invalid Telegram user id');
      upsert.run(newId('con'), telegramUserId, POLICY_VERSION, clock.now().toISOString());
    },
    revoke(telegramUserId) {
      if (!isTelegramUserId(telegramUserId)) return;
      revokeStatement.run(clock.now().toISOString(), telegramUserId);
    },
    hasConsent(telegramUserId) {
      if (!isTelegramUserId(telegramUserId)) return false;
      return active.get(telegramUserId, POLICY_VERSION) !== undefined;
    },
  };
}
