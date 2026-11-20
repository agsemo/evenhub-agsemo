import { randomInt } from 'node:crypto';
import type { PairingStatusResponse } from '../../../../contracts/api.types.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { hashSecret, newId, randomToken, safeEqual } from '../../../../src/agsemo/core/ids.ts';
import { transaction } from '../db.ts';
import { isTelegramUserId } from './consent.ts';
import type { PairConfirmResult, PairingDeps, PairingService, PairingSessionCreated } from './index.ts';

/** 31 symbols: no I, L, O, 0 or 1. Eight of them are about 39.6 bits. */
export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_LENGTH = 8;

/** A user who failed this many times inside the window is locked out for the rest of it. */
const USER_LOCK_WINDOW_MS = 15 * 60_000;
/**
 * All users together may fail this many times (ten times the per-user limit) inside the window. With about
 * 40 bits of code and at most MAX_LIVE_SESSIONS live codes, this stops distributed guessing. The price is
 * that a crowd of throwaway accounts can hold pairing shut for a while, which is accepted for a demo-sized
 * deployment: nothing is leaked and a legitimate user can pair again when the window passes.
 */
const GLOBAL_WINDOW_MS = 10 * 60_000;
const GLOBAL_LIMIT_FACTOR = 10;
/** Bound on live unclaimed sessions, so the unauthenticated create route cannot fill the database. */
const MAX_LIVE_SESSIONS = 1000;
const CODE_ATTEMPTS = 8;
/** After the bot confirmed a code, the glasses have this long to collect the token, whatever the code TTL was. */
export const READY_CLAIM_MS = 5 * 60_000;

const CODE_SHAPE = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`);

function generateCode(): string {
  let code = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) code += PAIRING_CODE_ALPHABET[randomInt(PAIRING_CODE_ALPHABET.length)];
  return code;
}

/** Upper-cases and drops spaces and hyphens. Null when the result cannot be a code. */
export function normalizePairingCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 64) return null;
  const code = input.replace(/[\s-]/g, '').toUpperCase();
  return CODE_SHAPE.test(code) ? code : null;
}

interface SessionRow {
  id: string;
  poll_secret_hash: string;
  status: 'PENDING' | 'READY' | 'CLAIMED' | 'EXPIRED';
  principal_id: string | null;
  attempts: number;
  expires_at: string;
  bound_at: string | null;
}

type PollOutcome = { kind: 'unauthorized' } | { kind: 'ok'; response: PairingStatusResponse };

export function createPairingService(deps: PairingDeps): PairingService {
  const { db, clock, logger, config, consent, sessions, directory } = deps;
  const maxAttempts = config.pairingMaxAttempts;
  const globalLimit = maxAttempts * GLOBAL_LIMIT_FACTOR;

  const insertSession = db.prepare(
    `INSERT INTO pairing_sessions (id, code_hash, poll_secret_hash, status, created_at, expires_at)
     VALUES (?, ?, ?, 'PENDING', ?, ?)`,
  );
  const codeTaken = db.prepare('SELECT 1 AS ok FROM pairing_sessions WHERE code_hash = ?');
  const liveCount = db.prepare("SELECT COUNT(*) AS n FROM pairing_sessions WHERE status = 'PENDING' AND expires_at > ?");
  const sessionById = db.prepare(
    'SELECT id, poll_secret_hash, status, principal_id, attempts, expires_at, bound_at FROM pairing_sessions WHERE id = ?',
  );
  const sessionByCode = db.prepare(
    'SELECT id, poll_secret_hash, status, principal_id, attempts, expires_at, bound_at FROM pairing_sessions WHERE code_hash = ?',
  );
  const bumpAttempts = db.prepare('UPDATE pairing_sessions SET attempts = attempts + 1 WHERE id = ?');
  const markExpired = db.prepare("UPDATE pairing_sessions SET status = 'EXPIRED' WHERE id = ?");
  const markReady = db.prepare(
    "UPDATE pairing_sessions SET status = 'READY', telegram_user_id = ?, principal_id = ?, bound_at = ? WHERE id = ?",
  );
  const markClaimed = db.prepare("UPDATE pairing_sessions SET status = 'CLAIMED', claimed_at = ? WHERE id = ?");

  const recordFailure = db.prepare('INSERT INTO pairing_failures (telegram_user_id, attempted_at) VALUES (?, ?)');
  const userFailures = db.prepare(
    'SELECT COUNT(*) AS n FROM pairing_failures WHERE telegram_user_id = ? AND attempted_at > ?',
  );
  const globalFailures = db.prepare('SELECT COUNT(*) AS n FROM pairing_failures WHERE attempted_at > ?');

  const principalByTelegram = db.prepare('SELECT id, display_name FROM principals WHERE telegram_user_id = ? AND deleted_at IS NULL');
  const insertPrincipal = db.prepare(
    `INSERT INTO principals (id, workspace_id, telegram_user_id, display_name, timezone, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateName = db.prepare('UPDATE principals SET display_name = ?, updated_at = ? WHERE id = ?');

  const count = (statement: { get(...params: never[]): unknown }, ...params: (string | number)[]): number =>
    Number((statement.get(...(params as never[])) as { n: number }).n);

  function cleanName(name: string | null): string | null {
    if (name === null) return null;
    const trimmed = name.trim().slice(0, 100);
    return trimmed.length > 0 ? trimmed : null;
  }

  return {
    createSession(): PairingSessionCreated {
      return transaction(db, () => {
        const now = clock.now();
        const nowIso = now.toISOString();
        if (count(liveCount, nowIso) >= MAX_LIVE_SESSIONS) {
          throw new ApiError('RATE_LIMITED', 'too many pairing sessions are open, try again shortly', { 'Retry-After': '60' });
        }
        const expiresAt = new Date(now.getTime() + config.pairingCodeTtlSeconds * 1000).toISOString();
        for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
          const code = generateCode();
          const codeHash = hashSecret(code);
          if (codeTaken.get(codeHash) !== undefined) continue;
          const sessionId = newId('pair');
          const pollSecret = randomToken(32);
          insertSession.run(sessionId, codeHash, hashSecret(pollSecret), nowIso, expiresAt);
          logger.info('pairing.session_created', { sessionId });
          return { sessionId, code, pollSecret, expiresAt };
        }
        throw new ApiError('SERVICE_UNAVAILABLE', 'could not allocate a pairing code');
      });
    },

    poll(sessionId, pollSecret): PairingStatusResponse {
      const outcome = transaction(db, (): PollOutcome => {
        const row =
          typeof sessionId === 'string' && sessionId.length <= 128
            ? (sessionById.get(sessionId) as unknown as SessionRow | undefined)
            : undefined;
        if (row === undefined) return { kind: 'unauthorized' };
        const secretOk = typeof pollSecret === 'string' && pollSecret.length > 0 && pollSecret.length <= 512 &&
          safeEqual(hashSecret(pollSecret), row.poll_secret_hash);
        if (!secretOk) {
          bumpAttempts.run(row.id);
          if (row.attempts + 1 >= maxAttempts && row.status !== 'CLAIMED') markExpired.run(row.id);
          return { kind: 'unauthorized' };
        }

        const now = clock.now();
        const nowIso = now.toISOString();
        if (row.status === 'EXPIRED') return { kind: 'ok', response: { status: 'EXPIRED', token: null, tokenExpiresAt: null } };
        // The code TTL ends a PENDING session. A confirmed one gets its own window to collect the token.
        const readyLapsed =
          row.status === 'READY' &&
          new Date(row.bound_at ?? row.expires_at).getTime() + READY_CLAIM_MS <= now.getTime();
        if ((row.status === 'PENDING' && row.expires_at <= nowIso) || readyLapsed) {
          markExpired.run(row.id);
          return { kind: 'ok', response: { status: 'EXPIRED', token: null, tokenExpiresAt: null } };
        }
        if (row.status === 'READY' && row.principal_id !== null) {
          const issued = sessions.issue(row.principal_id);
          markClaimed.run(nowIso, row.id);
          logger.info('pairing.token_issued', { sessionId: row.id, principalId: row.principal_id });
          return { kind: 'ok', response: { status: 'READY', token: issued.token, tokenExpiresAt: issued.expiresAt } };
        }
        return { kind: 'ok', response: { status: row.status === 'READY' ? 'PENDING' : row.status, token: null, tokenExpiresAt: null } };
      });
      if (outcome.kind === 'unauthorized') throw new ApiError('UNAUTHORIZED', 'invalid pairing session or secret');
      return outcome.response;
    },

    confirmFromBot(input): PairConfirmResult {
      const { telegramUserId } = input;
      if (!isTelegramUserId(telegramUserId)) return { ok: false, reason: 'CODE_INVALID' };

      return transaction(db, (): PairConfirmResult => {
        const now = clock.now();
        const nowIso = now.toISOString();
        const fail = (reason: 'CODE_INVALID' | 'CODE_EXPIRED'): PairConfirmResult => {
          recordFailure.run(telegramUserId, nowIso);
          return { ok: false, reason };
        };

        // Locked users and a tripped global guard get the same answer whatever they typed, and the
        // code is not even looked up, so a lock reveals nothing about live codes.
        const userSince = new Date(now.getTime() - USER_LOCK_WINDOW_MS).toISOString();
        const globalSince = new Date(now.getTime() - GLOBAL_WINDOW_MS).toISOString();
        if (count(userFailures, telegramUserId, userSince) >= maxAttempts || count(globalFailures, globalSince) >= globalLimit) {
          logger.warn('pairing.rate_limited', {});
          return { ok: false, reason: 'RATE_LIMITED' };
        }

        // Consent is checked before the code, so without it every code looks the same.
        if (!consent.hasConsent(telegramUserId)) return { ok: false, reason: 'NO_CONSENT' };

        const code = normalizePairingCode(input.code);
        if (code === null) return fail('CODE_INVALID');
        const row = sessionByCode.get(hashSecret(code)) as unknown as SessionRow | undefined;
        if (row === undefined) return fail('CODE_INVALID');

        // Every look at a live code counts against it. A code is used once, so a second look is already abuse.
        bumpAttempts.run(row.id);
        if (row.status !== 'PENDING') return fail('CODE_INVALID');
        if (row.expires_at <= nowIso) {
          markExpired.run(row.id);
          return fail('CODE_EXPIRED');
        }

        const existing = principalByTelegram.get(telegramUserId) as unknown as { id: string; display_name: string | null } | undefined;
        const displayName = cleanName(input.displayName);
        let principalId: string;
        if (existing === undefined) {
          principalId = newId('prn');
          insertPrincipal.run(principalId, newId('ws'), telegramUserId, displayName, config.defaultTimezone, nowIso, nowIso);
        } else {
          principalId = existing.id;
          if (displayName !== null && displayName !== existing.display_name) updateName.run(displayName, nowIso, principalId);
        }

        // Pairing never takes over a chat that already belongs to someone else, and with an owner list
        // configured only a listed user can become the owner of the allowed chat.
        const { allowedChatId, allowedThreadId, ownerUserIds } = config.telegram;
        let chatBound: boolean | undefined;
        if (allowedChatId !== null) {
          const listed = ownerUserIds.length === 0 || ownerUserIds.includes(telegramUserId);
          const owner = directory.resolveOwner({ chatId: allowedChatId, threadId: allowedThreadId });
          if (!listed) {
            chatBound = false;
            logger.warn('pairing.not_an_owner', { principalId });
          } else if (owner === null || owner === principalId) {
            directory.bindSource({ principalId, chatId: allowedChatId, threadId: allowedThreadId });
            chatBound = true;
            if (ownerUserIds.length === 0) logger.warn('pairing.owner_list_empty', { principalId });
          } else {
            chatBound = false;
            logger.warn('pairing.binding_kept', { principalId });
          }
        }

        markReady.run(telegramUserId, principalId, nowIso, row.id);
        logger.info('pairing.confirmed', { sessionId: row.id, principalId });
        return chatBound === undefined ? { ok: true, principalId } : { ok: true, principalId, chatBound };
      });
    },
  };
}
