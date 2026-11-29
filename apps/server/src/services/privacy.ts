import { randomInt } from 'node:crypto';
import { transaction } from '../db.ts';
import { createConsentService, isTelegramUserId } from './consent.ts';
import { READY_CLAIM_MS } from './pairing.ts';
import { pruneDemoWrites } from './write-quota.ts';
import type { ForgetResult, PrivacyDeps, PrivacyService, RetentionResult } from './index.ts';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const AI_USAGE_RETENTION_DAYS = 7;

/** How long failed pairing attempts stay. Longer than every lock window. */
const FAILURE_KEEP_MS = DAY_MS;

/** Raw audio never outlives this, whatever the configuration says. */
const AUDIO_MAX_MINUTES = 60;
/** Pairing rows stay this long past their own end so a late poll still answers EXPIRED instead of a bare 401. */
const PAIRING_GRACE_MS = 10 * MINUTE_MS;
const CONTENT_STEP_STATES = `'SENDING', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'SKIPPED'`;

/** A decimal id that no real Telegram user can have: 20 digits starting with 9. */
function unlinkableTelegramId(): string {
  let id = '9';
  for (let i = 0; i < 19; i += 1) id += String(randomInt(10));
  return id;
}

export function createPrivacyService(deps: PrivacyDeps): PrivacyService {
  const { db, clock, logger, config, sessions } = deps;
  const consent = createConsentService(deps);

  const principalByTelegram = db.prepare('SELECT id FROM principals WHERE telegram_user_id = ? AND deleted_at IS NULL');
  const principalById = db.prepare('SELECT telegram_user_id FROM principals WHERE id = ? AND deleted_at IS NULL');

  // Steps that have not started are the only ones that are stopped. SENDING and finished steps keep their status.
  const stopSteps = db.prepare(`
    UPDATE outbox_steps SET status = 'SKIPPED', error_code = 'FORGOTTEN', payload_json = NULL, finished_at = ?, updated_at = ?
    WHERE status = 'PENDING' AND proposal_id IN (SELECT id FROM proposals WHERE owner_id = ?)
  `);
  const stopStepsOfAuthor = db.prepare(`
    UPDATE outbox_steps SET status = 'SKIPPED', error_code = 'FORGOTTEN', payload_json = NULL, finished_at = ?, updated_at = ?
    WHERE status = 'PENDING' AND proposal_id IN (
      SELECT p.id FROM proposals p JOIN work_items w ON w.id = p.work_item_id WHERE w.author_id = ?)
  `);
  const cancelProposals = db.prepare(`
    UPDATE proposals SET state = 'CANCELLED', updated_at = ?
    WHERE owner_id = ? AND (
      state IN ('DRAFT', 'AWAITING_CONFIRMATION')
      OR (state = 'CONFIRMED' AND NOT EXISTS (
        SELECT 1 FROM outbox_steps s WHERE s.proposal_id = proposals.id AND s.status <> 'SKIPPED'))
    )
  `);
  // The worker reads a payload once, when it claims the step, so a SENDING step no longer needs it.
  const scrubSteps = db.prepare(`
    UPDATE outbox_steps SET payload_json = NULL, updated_at = ?
    WHERE payload_json IS NOT NULL AND status IN (${CONTENT_STEP_STATES})
      AND proposal_id IN (SELECT id FROM proposals WHERE owner_id = ?)
  `);
  const scrubProposals = db.prepare(
    'UPDATE proposals SET snapshot_json = NULL, purged_at = COALESCE(purged_at, ?), updated_at = ? WHERE owner_id = ? AND snapshot_json IS NOT NULL',
  );
  // Items another owner holds of a message this user wrote: the text goes with the author's consent.
  const cancelProposalsOfAuthor = db.prepare(`
    UPDATE proposals SET state = 'CANCELLED', updated_at = ?
    WHERE work_item_id IN (SELECT id FROM work_items WHERE author_id = ?) AND (
      state IN ('DRAFT', 'AWAITING_CONFIRMATION')
      OR (state = 'CONFIRMED' AND NOT EXISTS (
        SELECT 1 FROM outbox_steps s WHERE s.proposal_id = proposals.id AND s.status <> 'SKIPPED'))
    )
  `);
  // The author id of a shell that has to stay is replaced by an id no user can have.
  const scrubItemsOfAuthor = db.prepare(`
    UPDATE work_items SET summary = NULL, evidence_json = NULL, targets_json = NULL, notion_context_json = NULL,
      due_at = NULL, status = 'REVOKED', version = version + 1, purged_at = COALESCE(purged_at, ?), updated_at = ?,
      author_id = ?
    WHERE author_id = ?
  `);
  const scrubProposalsOfAuthor = db.prepare(`
    UPDATE proposals SET snapshot_json = NULL, purged_at = COALESCE(purged_at, ?), updated_at = ?
    WHERE snapshot_json IS NOT NULL AND work_item_id IN (SELECT id FROM work_items WHERE author_id = ?)
  `);
  const scrubStepsOfAuthor = db.prepare(`
    UPDATE outbox_steps SET payload_json = NULL, updated_at = ?
    WHERE payload_json IS NOT NULL AND status IN (${CONTENT_STEP_STATES}) AND proposal_id IN (
      SELECT p.id FROM proposals p JOIN work_items w ON w.id = p.work_item_id WHERE w.author_id = ?)
  `);
  const scrubInboxByOwner = db.prepare(`
    UPDATE inbox_updates SET text = NULL, purged_at = COALESCE(purged_at, ?)
    WHERE text IS NOT NULL AND id IN (SELECT inbox_update_id FROM work_items WHERE owner_id = ? AND inbox_update_id IS NOT NULL)
  `);
  // Rows stay for de-duplication of redelivered updates, without the text or any id of the user.
  const scrubInboxByAuthor = db.prepare(`
    UPDATE inbox_updates SET text = NULL, author_id = NULL, chat_id = NULL, thread_id = NULL, message_id = NULL,
      purged_at = COALESCE(purged_at, ?)
    WHERE author_id = ? OR chat_id = ?
  `);
  const scrubItems = db.prepare(`
    UPDATE work_items SET summary = NULL, evidence_json = NULL, targets_json = NULL, notion_context_json = NULL,
      due_at = NULL, status = 'REVOKED', version = version + 1, purged_at = COALESCE(purged_at, ?), updated_at = ?
    WHERE owner_id = ?
  `);
  const deleteBareProposals = db.prepare(
    'DELETE FROM proposals WHERE owner_id = ? AND NOT EXISTS (SELECT 1 FROM outbox_steps s WHERE s.proposal_id = proposals.id)',
  );
  const deleteBareItems = db.prepare(
    'DELETE FROM work_items WHERE owner_id = ? AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.work_item_id = work_items.id)',
  );
  const deleteBindings = db.prepare('DELETE FROM source_bindings WHERE principal_id = ?');
  const deleteAudioOf = db.prepare('DELETE FROM audio_buffers WHERE owner_id = ?');
  const deleteDemoUsage = db.prepare('DELETE FROM demo_write_usage WHERE owner_id = ?');
  const deletePairingOf = db.prepare('DELETE FROM pairing_sessions WHERE principal_id = ? OR telegram_user_id = ?');
  const remainingProposals = db.prepare('SELECT COUNT(*) AS n FROM proposals WHERE owner_id = ?');
  const deletePrincipal = db.prepare('DELETE FROM principals WHERE id = ?');
  const tombstone = db.prepare(
    "UPDATE principals SET deleted_at = ?, telegram_user_id = ?, display_name = NULL, scopes = '[]', updated_at = ? WHERE id = ?",
  );

  /** Removes everything of one principal that may go now. Rows of steps already sending or finished stay. */
  function erase(principalId: string, telegramUserId: string): ForgetResult {
    const nowIso = clock.now().toISOString();
    const stepsStopped = Number(stopSteps.run(nowIso, nowIso, principalId).changes);
    cancelProposals.run(nowIso, principalId);
    const sessionsRevoked = sessions.revokeAll(principalId);

    scrubInboxByOwner.run(nowIso, principalId);
    scrubItems.run(nowIso, nowIso, principalId);
    scrubProposals.run(nowIso, nowIso, principalId);
    scrubSteps.run(nowIso, principalId);
    deleteBareProposals.run(principalId);
    deleteBareItems.run(principalId);
    deleteBindings.run(principalId);
    deleteAudioOf.run(principalId);
    deleteDemoUsage.run(principalId);
    deletePairingOf.run(principalId, telegramUserId);

    const kept = Number((remainingProposals.get(principalId) as { n: number }).n);
    if (kept === 0) {
      deletePrincipal.run(principalId);
    } else {
      tombstone.run(nowIso, unlinkableTelegramId(), nowIso, principalId);
    }
    return { principalDeleted: true, sessionsRevoked, stepsStopped };
  }

  /** What this user wrote, wherever it went: inbox text, items of other owners, their drafts and unstarted steps. */
  function eraseAuthored(telegramUserId: string, nowIso: string): number {
    const stopped = Number(stopStepsOfAuthor.run(nowIso, nowIso, telegramUserId).changes);
    cancelProposalsOfAuthor.run(nowIso, telegramUserId);
    // Private chats use the user id as chat id, so rows of the user's own chat go too.
    scrubInboxByAuthor.run(nowIso, telegramUserId, telegramUserId);
    scrubProposalsOfAuthor.run(nowIso, nowIso, telegramUserId);
    scrubStepsOfAuthor.run(nowIso, telegramUserId);
    // Last, because the statements above find the author's items through the id this one replaces.
    scrubItemsOfAuthor.run(nowIso, nowIso, unlinkableTelegramId(), telegramUserId);
    return stopped;
  }

  function forgetUser(telegramUserId: string, principalId: string | null): ForgetResult {
    const result = transaction(db, (): ForgetResult => {
      consent.revoke(telegramUserId);
      const nowIso = clock.now().toISOString();
      const stoppedAsAuthor = eraseAuthored(telegramUserId, nowIso);
      if (principalId === null) return { principalDeleted: false, sessionsRevoked: 0, stepsStopped: stoppedAsAuthor };
      const erased = erase(principalId, telegramUserId);
      return { ...erased, stepsStopped: erased.stepsStopped + stoppedAsAuthor };
    });
    logger.info('privacy.forgotten', { ...result });
    return result;
  }

  return {
    forget(telegramUserId) {
      if (!isTelegramUserId(telegramUserId)) return { principalDeleted: false, sessionsRevoked: 0, stepsStopped: 0 };
      const row = principalByTelegram.get(telegramUserId) as unknown as { id: string } | undefined;
      return forgetUser(telegramUserId, row?.id ?? null);
    },

    deleteProfile(principalId) {
      const row = principalById.get(principalId) as unknown as { telegram_user_id: string } | undefined;
      if (row === undefined) return { principalDeleted: false, sessionsRevoked: 0, stepsStopped: 0 };
      return forgetUser(row.telegram_user_id, principalId);
    },

    runRetention(): RetentionResult {
      const now = clock.now();
      const nowMs = now.getTime();
      const nowIso = now.toISOString();
      const iso = (ms: number) => new Date(ms).toISOString();
      const textCutoff = iso(nowMs - config.retention.textHours * HOUR_MS);
      // Sweeps run every intervalMs, so cut earlier by one interval to keep the age at deletion under the cap.
      const audioMinutes = Math.min(config.retention.audioMinutes, AUDIO_MAX_MINUTES);
      const audioAgeMs = Math.max(0, Math.min(audioMinutes * MINUTE_MS, AUDIO_MAX_MINUTES * MINUTE_MS - config.retention.intervalMs));
      const audioCutoff = iso(nowMs - audioAgeMs);
      const receiptCutoff = iso(nowMs - config.retention.receiptDays * DAY_MS);

      const result = transaction(db, (): RetentionResult => {
        const changes = (sql: string, ...params: (string | number)[]): number =>
          Number(db.prepare(sql).run(...params).changes);

        // Daily aggregates need only the current UTC day and the preceding six days.
        const quotaCutoff = new Date(nowMs - 6 * DAY_MS).toISOString().slice(0, 10);
        pruneDemoWrites(db, quotaCutoff);

        // AI quota rows follow reserveAiTurn's seven-day UTC date policy: retain the cutoff date
        // and anything newer, deleting only rows whose day is strictly before it.
        const aiUsageCutoff = new Date(nowMs - AI_USAGE_RETENTION_DAYS * DAY_MS).toISOString().slice(0, 10);
        changes('DELETE FROM ai_turn_usage WHERE day < ?', aiUsageCutoff);

        // Raw audio.
        const audioPurged = changes('DELETE FROM audio_buffers WHERE created_at <= ?', audioCutoff);

        // Texts: dedupe rows, work items, proposal snapshots and payloads of steps that have started or are over.
        // Steps that are still waiting keep their payload because they still have to run.
        const textPurged =
          changes('UPDATE inbox_updates SET text = NULL, purged_at = ? WHERE text IS NOT NULL AND received_at <= ?', nowIso, textCutoff) +
          changes(
            `UPDATE work_items SET summary = NULL, evidence_json = NULL, targets_json = NULL, notion_context_json = NULL,
               due_at = NULL, status = CASE WHEN status = 'OPEN' THEN 'EXPIRED' ELSE status END,
               version = version + 1, purged_at = ?, updated_at = ?
             WHERE purged_at IS NULL AND (created_at <= ? OR expires_at <= ?)`,
            nowIso,
            nowIso,
            textCutoff,
            nowIso,
          ) +
          changes(
            'UPDATE proposals SET snapshot_json = NULL, purged_at = ?, updated_at = ? WHERE snapshot_json IS NOT NULL AND created_at <= ?',
            nowIso,
            nowIso,
            textCutoff,
          ) +
          changes(
            `UPDATE outbox_steps SET payload_json = NULL, updated_at = ?
             WHERE payload_json IS NOT NULL AND status IN (${CONTENT_STEP_STATES}) AND created_at <= ?`,
            nowIso,
            textCutoff,
          );

        // Content-free receipts, then the empty shells that nothing refers to any more.
        const receiptsDeleted = changes('DELETE FROM receipts WHERE expires_at <= ? OR created_at <= ?', nowIso, receiptCutoff);
        changes(
          `DELETE FROM proposals WHERE created_at <= ?
             AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.proposal_id = proposals.id)
             AND NOT EXISTS (SELECT 1 FROM outbox_steps s WHERE s.proposal_id = proposals.id AND s.status IN ('PENDING', 'SENDING'))`,
          receiptCutoff,
        );
        changes(
          `DELETE FROM work_items WHERE purged_at IS NOT NULL AND status <> 'OPEN' AND created_at <= ?
             AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.work_item_id = work_items.id)`,
          receiptCutoff,
        );
        changes('DELETE FROM inbox_updates WHERE received_at <= ?', receiptCutoff);
        changes(
          `DELETE FROM principals WHERE deleted_at IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.owner_id = principals.id)
             AND NOT EXISTS (SELECT 1 FROM work_items w WHERE w.owner_id = principals.id)`,
        );

        // Pairing sessions a while past their end (code expiry, or the claim window of a confirmed code),
        // old device sessions and old failed attempts.
        const pairingExpired = changes(
          'DELETE FROM pairing_sessions WHERE expires_at <= ? AND (bound_at IS NULL OR bound_at <= ?)',
          iso(nowMs - PAIRING_GRACE_MS),
          iso(nowMs - PAIRING_GRACE_MS - READY_CLAIM_MS),
        );
        changes('DELETE FROM sessions WHERE expires_at <= ?', receiptCutoff);
        changes('DELETE FROM pairing_failures WHERE attempted_at <= ?', iso(nowMs - FAILURE_KEEP_MS));
        // A revoked consent row only records the revocation. Without a row there is no consent either,
        // so it goes once the content-free records of that period are gone too.
        changes('DELETE FROM consents WHERE revoked_at IS NOT NULL AND revoked_at <= ?', receiptCutoff);

        return { audioPurged, textPurged, receiptsDeleted, pairingExpired };
      });

      if (result.audioPurged + result.textPurged + result.receiptsDeleted + result.pairingExpired > 0) {
        logger.info('retention.run', { ...result });
      }
      return result;
    },
  };
}
