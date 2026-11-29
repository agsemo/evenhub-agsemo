// Test helpers for the identity services: a database with only the migrations they depend on,
// the five services wired like app.ts wires them, and seed functions for rows owned by other modules.

import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestClock } from '../../../../src/agsemo/core/clock.ts';
import type { TestClock } from '../../../../src/agsemo/core/clock.ts';
import type { Logger } from '../../../../src/agsemo/core/ports.ts';
import type { AppDeps } from '../app.ts';
import { loadConfig } from '../config.ts';
import type { Config } from '../config.ts';
import { MIGRATIONS_DIR, openDatabase, runMigrations } from '../db.ts';
import type { Db } from '../db.ts';
import { applyServerTimeouts, createRequestHandler } from '../http/server.ts';
import { silentLogger } from '../log.ts';
import { pairingRoutes } from '../routes/pairing.ts';
import { profileRoutes } from '../routes/profile.ts';
import { createConsentService } from './consent.ts';
import { createPrincipalDirectory } from './directory.ts';
import type { ConsentService, PairingService, PrincipalDirectory, PrivacyService, SessionService, Services } from './index.ts';
import { createPairingService } from './pairing.ts';
import { createPrivacyService } from './privacy.ts';
import { createSessionService } from './sessions.ts';

export interface Kit {
  db: Db;
  clock: TestClock;
  config: Config;
  logger: Logger;
  consent: ConsentService;
  directory: PrincipalDirectory;
  sessions: SessionService;
  pairing: PairingService;
  privacy: PrivacyService;
  close(): void;
}

export interface KitOptions {
  env?: Record<string, string>;
  logger?: Logger;
}

// Privacy tests need demo usage and AI-turn usage migrations, including AI quota cleanup across sweeps.
const OWN_MIGRATIONS = /^(001|1\d\d|202|203)_.*\.sql$/;

export function createKit(options: KitOptions = {}): Kit {
  const clock = createTestClock();
  const logger = options.logger ?? silentLogger;
  const config = loadConfig({ DATABASE_PATH: ':memory:', ...options.env });
  const dir = mkdtempSync(join(tmpdir(), 'agsemo-identity-'));
  for (const name of readdirSync(MIGRATIONS_DIR)) {
    if (OWN_MIGRATIONS.test(name)) copyFileSync(join(MIGRATIONS_DIR, name), join(dir, name));
  }
  const db = openDatabase(':memory:');
  runMigrations(db, clock, dir);
  rmSync(dir, { recursive: true, force: true });

  const base = { db, clock, logger, config };
  const consent = createConsentService(base);
  const directory = createPrincipalDirectory(base);
  const sessions = createSessionService(base);
  const pairing = createPairingService({ ...base, consent, sessions, directory });
  const privacy = createPrivacyService({ ...base, sessions });
  return { ...base, consent, directory, sessions, pairing, privacy, close: () => db.close() };
}

export interface Paired {
  principalId: string;
  token: string;
}

/** Consent, a pairing session, /pair and the first poll, the way the glasses and the bot do it. */
export function pairUser(kit: Kit, telegramUserId: string, displayName: string | null = null): Paired {
  kit.consent.grant(telegramUserId);
  const created = kit.pairing.createSession();
  const confirmed = kit.pairing.confirmFromBot({ telegramUserId, displayName, code: created.code });
  if (!confirmed.ok) throw new Error(`pairing failed: ${confirmed.reason}`);
  const polled = kit.pairing.poll(created.sessionId, created.pollSecret);
  if (polled.token === null) throw new Error('no token on the first poll');
  return { principalId: confirmed.principalId, token: polled.token };
}

export interface SeedStep {
  type: 'notion.create_task' | 'telegram.reply';
  status: 'PENDING' | 'SENDING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | 'SKIPPED';
}

export interface SeedProposalOptions {
  state?: string;
  steps: SeedStep[];
  withReceipts?: boolean;
  receiptsExpireAt?: string;
}

export interface SeededItem {
  itemId: string;
  inboxUpdateId: string;
  proposalIds: string[];
  stepIds: string[];
}

let counter = 0;
const next = (): number => {
  counter += 1;
  return counter;
};

export const SEED_TEXT = 'quarterly numbers are wrong, please check zq-private-text';

/** One inbox update, one work item with content, and proposals with steps and optional receipts. */
export function seedItem(kit: Kit, ownerId: string, proposals: SeedProposalOptions[] = [], authorId = '2001'): SeededItem {
  const n = next();
  const nowIso = kit.clock.now().toISOString();
  const expires = new Date(kit.clock.nowMs() + 24 * 3_600_000).toISOString();
  const inboxUpdateId = `inb_${n}`;
  const itemId = `itm_${n}`;
  kit.db
    .prepare(
      `INSERT INTO inbox_updates (id, bot_id, update_id, update_type, status, chat_id, message_id, author_id, text, received_at)
       VALUES (?, '7000000001', ?, 'message', 'PROCESSED', '-1001234567890', ?, ?, ?, ?)`,
    )
    .run(inboxUpdateId, String(1000 + n), String(500 + n), authorId, SEED_TEXT, nowIso);
  kit.db
    .prepare(
      `INSERT INTO work_items (id, owner_id, workspace_id, inbox_update_id, source, source_external_id, author_id, chat_id,
         summary, evidence_json, targets_json, notion_context_json, due_at, created_at, updated_at, expires_at)
       VALUES (?, ?, 'ws_seed', ?, 'telegram', ?, ?, '-1001234567890', ?, ?, '[{"targetRef":"t1"}]', '{"tasks":[]}',
         '2026-12-01T09:00:00.000Z', ?, ?, ?)`,
    )
    .run(itemId, ownerId, inboxUpdateId, `-1001234567890:${500 + n}`, authorId, SEED_TEXT, `[{"text":"${SEED_TEXT}"}]`, nowIso, nowIso, expires);

  const proposalIds: string[] = [];
  const stepIds: string[] = [];
  for (const proposal of proposals) {
    const pid = `prop_${n}_${proposalIds.length}`;
    proposalIds.push(pid);
    kit.db
      .prepare(
        `INSERT INTO proposals (id, owner_id, workspace_id, work_item_id, revision, state, policy_version, canonical_hash, nonce,
           snapshot_json, created_at, expires_at, updated_at)
         VALUES (?, ?, 'ws_seed', ?, 1, ?, 'p1', ?, 'nonce', ?, ?, ?, ?)`,
      )
      .run(pid, ownerId, itemId, proposal.state ?? 'EXECUTING', 'a'.repeat(64), `{"text":"${SEED_TEXT}"}`, nowIso, expires, nowIso);
    for (const step of proposal.steps) {
      const sid = `step_${n}_${stepIds.length}`;
      stepIds.push(sid);
      kit.db
        .prepare(
          `INSERT INTO outbox_steps (id, proposal_id, step_id, step_type, ordinal, payload_json, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          sid,
          pid,
          sid,
          step.type,
          step.type === 'notion.create_task' ? 0 : 1,
          `{"text":"${SEED_TEXT}"}`,
          step.status,
          nowIso,
          nowIso,
        );
      if (proposal.withReceipts === true && step.status !== 'PENDING' && step.status !== 'SENDING' && step.status !== 'SKIPPED') {
        kit.db
          .prepare(
            `INSERT INTO receipts (id, proposal_id, step_id, step_type, status, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(`rcp_${sid}`, pid, sid, step.type, step.status, nowIso, proposal.receiptsExpireAt ?? new Date(kit.clock.nowMs() + 7 * 86_400_000).toISOString());
      }
    }
  }
  return { itemId, inboxUpdateId, proposalIds, stepIds };
}

export function stepStatus(kit: Kit, stepId: string): string | undefined {
  return (kit.db.prepare('SELECT status FROM outbox_steps WHERE id = ?').get(stepId) as { status: string } | undefined)?.status;
}

export function countRows(kit: Kit, table: string, where = '1 = 1', ...params: (string | number)[]): number {
  return Number((kit.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...params) as { n: number }).n);
}

/** A real HTTP listener with only the pairing and profile routes. */
export interface RouteServer {
  baseUrl: string;
  close(): Promise<void>;
}

export async function startRouteServer(kit: Kit): Promise<RouteServer> {
  const services = {
    consent: kit.consent,
    directory: kit.directory,
    sessions: kit.sessions,
    pairing: kit.pairing,
    privacy: kit.privacy,
  } as unknown as Services;
  const deps = { config: kit.config, clock: kit.clock, logger: kit.logger, db: kit.db, adapters: {}, services } as unknown as AppDeps;
  const handler = createRequestHandler({
    routes: [...pairingRoutes(deps), ...profileRoutes(deps)],
    allowedOrigins: kit.config.http.allowedOrigins,
    authenticate: (token) => kit.sessions.authenticate(token),
    defaultBodyLimit: kit.config.http.bodyLimitBytes,
    clock: kit.clock,
    logger: kit.logger,
  });
  const server: Server = createServer(handler);
  applyServerTimeouts(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
