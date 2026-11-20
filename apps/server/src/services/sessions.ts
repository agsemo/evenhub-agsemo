import type { PrincipalScope } from '../../../../contracts/agsemo.types.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { hashSecret, newId, randomToken } from '../../../../src/agsemo/core/ids.ts';
import type { AuthContext, IssuedSession, SessionDeps, SessionService } from './index.ts';

const KNOWN_SCOPES: ReadonlySet<string> = new Set<PrincipalScope>([
  'inbox:read',
  'proposal:write',
  'proposal:confirm',
  'receipt:read',
  'profile:delete',
]);

const MAX_TOKEN_LENGTH = 512;

function parseScopes(raw: string): PrincipalScope[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((scope): scope is PrincipalScope => typeof scope === 'string' && KNOWN_SCOPES.has(scope));
  } catch {
    return [];
  }
}

interface SessionRow {
  id: string;
  expires_at: string;
  principal_id: string;
  workspace_id: string;
  scopes: string;
}

export function createSessionService(deps: SessionDeps): SessionService {
  const { db, clock, config } = deps;

  const principalExists = db.prepare('SELECT 1 AS ok FROM principals WHERE id = ? AND deleted_at IS NULL');
  const insert = db.prepare(
    'INSERT INTO sessions (id, principal_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  );
  // A principal whose consent was explicitly revoked is not served, even with a live token.
  const lookup = db.prepare(`
    SELECT s.id, s.expires_at, p.id AS principal_id, p.workspace_id, p.scopes
    FROM sessions s
    JOIN principals p ON p.id = s.principal_id
    WHERE s.token_hash = ?
      AND s.revoked_at IS NULL
      AND s.expires_at > ?
      AND p.deleted_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM consents c WHERE c.telegram_user_id = p.telegram_user_id AND c.revoked_at IS NOT NULL
      )
  `);
  const touch = db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?');
  const revoke = db.prepare(
    'UPDATE sessions SET revoked_at = ? WHERE principal_id = ? AND revoked_at IS NULL AND expires_at > ?',
  );

  return {
    issue(principalId): IssuedSession {
      if (principalExists.get(principalId) === undefined) throw new ApiError('NOT_FOUND', 'principal not found');
      const now = clock.now();
      const sessionId = newId('ses');
      const token = randomToken(32);
      const expiresAt = new Date(now.getTime() + config.sessionTtlSeconds * 1000).toISOString();
      insert.run(sessionId, principalId, hashSecret(token), now.toISOString(), expiresAt);
      return { sessionId, token, expiresAt };
    },

    authenticate(token): AuthContext | null {
      if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
      const now = clock.now().toISOString();
      const row = lookup.get(hashSecret(token), now) as unknown as SessionRow | undefined;
      if (row === undefined) return null;
      touch.run(now, row.id);
      return {
        principal: { id: row.principal_id, workspaceId: row.workspace_id, scopes: parseScopes(row.scopes) },
        sessionId: row.id,
        expiresAt: row.expires_at,
      };
    },

    revokeAll(principalId) {
      const now = clock.now().toISOString();
      return Number(revoke.run(now, principalId, now).changes);
    },
  };
}
