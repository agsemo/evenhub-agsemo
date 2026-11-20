import type { SourceScope } from '../../../../contracts/agsemo.types.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { newId } from '../../../../src/agsemo/core/ids.ts';
import { transaction } from '../db.ts';
import type { DirectoryDeps, PrincipalDirectory, PrincipalRecord } from './index.ts';

const CHAT_ID = /^-?[1-9][0-9]{0,19}$/;
const THREAD_ID = /^[1-9][0-9]{0,19}$/;

interface PrincipalRow {
  id: string;
  workspace_id: string;
  telegram_user_id: string;
  display_name: string | null;
  timezone: string;
}

function toRecord(row: PrincipalRow): PrincipalRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    telegramUserId: row.telegram_user_id,
    displayName: row.display_name,
    timezone: row.timezone,
  };
}

export function createPrincipalDirectory(deps: DirectoryDeps): PrincipalDirectory {
  const { db, clock, logger } = deps;

  const COLUMNS = 'id, workspace_id, telegram_user_id, display_name, timezone';
  const byTelegram = db.prepare(`SELECT ${COLUMNS} FROM principals WHERE telegram_user_id = ? AND deleted_at IS NULL`);
  const byId = db.prepare(`SELECT ${COLUMNS} FROM principals WHERE id = ? AND deleted_at IS NULL`);
  // A binding without a topic covers every topic of its chat. An exact topic match wins over it.
  // An owner whose consent was explicitly revoked no longer receives anything.
  const resolve = db.prepare(`
    SELECT b.principal_id
    FROM source_bindings b
    JOIN principals p ON p.id = b.principal_id
    WHERE b.source = 'telegram'
      AND b.chat_id = ?
      AND b.revoked_at IS NULL
      AND (b.thread_id IS NULL OR b.thread_id = ?)
      AND p.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM consents c WHERE c.telegram_user_id = p.telegram_user_id AND c.revoked_at IS NOT NULL
      )
    ORDER BY b.thread_id IS NULL ASC
    LIMIT 1
  `);
  const liveBinding = db.prepare(
    "SELECT id, principal_id FROM source_bindings WHERE source = 'telegram' AND chat_id = ? AND thread_id IS ? AND revoked_at IS NULL",
  );
  const revokeBinding = db.prepare('UPDATE source_bindings SET revoked_at = ? WHERE id = ?');
  const insertBinding = db.prepare(
    "INSERT INTO source_bindings (id, principal_id, source, chat_id, thread_id, created_at) VALUES (?, ?, 'telegram', ?, ?, ?)",
  );

  return {
    findByTelegramUserId(telegramUserId) {
      const row = byTelegram.get(telegramUserId) as unknown as PrincipalRow | undefined;
      return row === undefined ? null : toRecord(row);
    },

    get(principalId) {
      const row = byId.get(principalId) as unknown as PrincipalRow | undefined;
      return row === undefined ? null : toRecord(row);
    },

    resolveOwner(scope: SourceScope) {
      if (!CHAT_ID.test(scope.chatId)) return null;
      if (scope.threadId !== null && !THREAD_ID.test(scope.threadId)) return null;
      // With no topic the second parameter is NULL and only a chat-wide binding can match.
      const row = resolve.get(scope.chatId, scope.threadId) as unknown as { principal_id: string } | undefined;
      return row === undefined ? null : row.principal_id;
    },

    bindSource({ principalId, chatId, threadId }) {
      if (!CHAT_ID.test(chatId)) throw new ApiError('BAD_REQUEST', 'invalid chat id');
      if (threadId !== null && !THREAD_ID.test(threadId)) throw new ApiError('BAD_REQUEST', 'invalid topic id');
      transaction(db, () => {
        if (byId.get(principalId) === undefined) throw new ApiError('NOT_FOUND', 'principal not found');
        const now = clock.now().toISOString();
        const current = liveBinding.get(chatId, threadId) as unknown as { id: string; principal_id: string } | undefined;
        if (current !== undefined) {
          if (current.principal_id === principalId) return;
          revokeBinding.run(now, current.id);
          logger.info('directory.binding_replaced', { previousPrincipalId: current.principal_id, principalId });
        }
        insertBinding.run(newId('bnd'), principalId, chatId, threadId, now);
      });
    },
  };
}
