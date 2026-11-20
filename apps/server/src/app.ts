import type { IncomingMessage, ServerResponse } from 'node:http';
import { createTelegramPoller } from '../../../src/adapters/telegram/index.ts';
import type { TelegramPoller, TelegramPollerStatus } from '../../../src/adapters/telegram/index.ts';
import { systemClock } from '../../../src/agsemo/core/clock.ts';
import type { Clock, Logger } from '../../../src/agsemo/core/ports.ts';
import { buildAdapters } from './adapters.ts';
import type { Adapters } from './adapters.ts';
import { startLoop } from './background.ts';
import type { Loop } from './background.ts';
import type { Config } from './config.ts';
import { openDatabase, runMigrations } from './db.ts';
import type { Db } from './db.ts';
import { createRequestHandler } from './http/server.ts';
import { createLogger } from './log.ts';
import { healthRoutes } from './routes/health.ts';
import { inboxRoutes } from './routes/inbox.ts';
import { pairingRoutes } from './routes/pairing.ts';
import { profileRoutes } from './routes/profile.ts';
import { proposalRoutes } from './routes/proposals.ts';
import { receiptRoutes } from './routes/receipts.ts';
import { webhookRoutes } from './routes/webhooks.ts';
import { createConsentService } from './services/consent.ts';
import { createPrincipalDirectory } from './services/directory.ts';
import type { Services } from './services/index.ts';
import { createPairingService } from './services/pairing.ts';
import { createPrivacyService } from './services/privacy.ts';
import { createProposalService } from './services/proposals.ts';
import { createReceiptService } from './services/receipts.ts';
import { createSessionService } from './services/sessions.ts';
import { createTelegramIngestService } from './services/telegram-ingest.ts';
import { createWorkItemService } from './services/work-items.ts';
import { createOutboxWorker } from './worker/outbox.ts';

export interface AppStatus {
  /** 'blocked' while polling is configured but a webhook is registered for the bot. 'off' when not polling. */
  telegramPolling(): TelegramPollerStatus | 'off';
}

export interface AppDeps {
  config: Config;
  clock: Clock;
  logger: Logger;
  db: Db;
  adapters: Adapters;
  services: Services;
  status: AppStatus;
}

export interface CreateAppOptions {
  config: Config;
  /** Defaults to a database opened at config.databasePath. Migrations always run on it. */
  db?: Db;
  clock?: Clock;
  logger?: Logger;
  /** Replace individual adapters, for example with fakes. */
  adapters?: Partial<Adapters>;
  /** Replace individual services, for example in tests of other modules. */
  services?: Partial<Services>;
}

export interface App {
  deps: AppDeps;
  handler: (req: IncomingMessage, res: ServerResponse) => void;
  /** Startup checks that must pass before listening, such as the Notion schema check. */
  preflight(): Promise<void>;
  /** Starts the outbox worker, the retention and expiry sweep, and Telegram polling if configured. */
  startBackground(): void;
  stopBackground(): Promise<void>;
  /** Stops background work and closes the database. */
  close(): Promise<void>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

/**
 * A public https address with the process bound to loopback means a reverse proxy sits in front. Without
 * TRUST_PROXY every client then shares the proxy's address, and one noisy client can use up the rate
 * limits of everyone, including the glasses and Telegram.
 */
function warnAboutProxy(config: Config, logger: Logger): void {
  const { host, publicApiBase, trustProxy } = config.http;
  if (!trustProxy && LOOPBACK_HOSTS.has(host) && publicApiBase?.startsWith('https://')) {
    logger.warn('config.trust_proxy_off_behind_proxy', {
      effect: 'all clients share one rate limit bucket',
      fix: 'set TRUST_PROXY=true when exactly one reverse proxy is in front',
    });
  }
}

/** Composition root: builds every dependency once and registers every route module. */
export function createApp(options: CreateAppOptions): App {
  const { config } = options;
  const clock = options.clock ?? systemClock;
  const logger = options.logger ?? createLogger({ level: config.logLevel, clock });
  warnAboutProxy(config, logger);
  const db = options.db ?? openDatabase(config.databasePath);
  const ownsDb = options.db === undefined;
  runMigrations(db, clock);

  const adapters = buildAdapters(config, options.adapters, logger);
  const base = { db, clock, logger, config };

  // Each service is the override when one is given, so dependents are built on the same instance.
  const given = options.services ?? {};
  const consent = given.consent ?? createConsentService(base);
  const directory = given.directory ?? createPrincipalDirectory(base);
  const sessions = given.sessions ?? createSessionService(base);
  const pairing = given.pairing ?? createPairingService({ ...base, consent, sessions, directory });
  const privacy = given.privacy ?? createPrivacyService({ ...base, sessions });
  // The "AI draft" entry is offered when a planner is configured or a test supplied one.
  const aiDraft = config.planner.provider !== 'none' || options.adapters?.planner !== undefined;
  const workItems = given.workItems ?? createWorkItemService({ ...base, notionContext: adapters.notionContext, directory, aiDraft });
  const proposals =
    given.proposals ??
    createProposalService({
      ...base,
      consent,
      directory,
      workItems,
      planner: adapters.planner,
      transcriber: adapters.transcriber,
    });
  const telegramIngest =
    given.telegramIngest ??
    createTelegramIngestService({
      ...base,
      consent,
      directory,
      pairing,
      privacy,
      workItems,
      telegram: adapters.telegram,
    });
  const outbox = given.outbox ?? createOutboxWorker({ ...base, telegram: adapters.telegram, notion: adapters.notion });
  const receipts = given.receipts ?? createReceiptService(base);
  const services: Services = {
    consent,
    directory,
    sessions,
    pairing,
    privacy,
    workItems,
    proposals,
    telegramIngest,
    outbox,
    receipts,
  };

  const loops: Loop[] = [];
  let poller: TelegramPoller | null = null;
  let stopSignal: AbortController | null = null;
  const status: AppStatus = { telegramPolling: () => poller?.status() ?? 'off' };

  const deps: AppDeps = { config, clock, logger, db, adapters, services, status };

  const routes = [
    ...healthRoutes(deps),
    ...pairingRoutes(deps),
    ...webhookRoutes(deps),
    ...inboxRoutes(deps),
    ...proposalRoutes(deps),
    ...receiptRoutes(deps),
    ...profileRoutes(deps),
  ];
  const handler = createRequestHandler({
    routes,
    allowedOrigins: config.http.allowedOrigins,
    authenticate: (token) => services.sessions.authenticate(token),
    defaultBodyLimit: config.http.bodyLimitBytes,
    clock,
    logger,
    trustProxy: config.http.trustProxy,
  });

  return {
    deps,
    handler,
    async preflight() {
      if (adapters.notionSchema === null) return;
      const check = await adapters.notionSchema.checkSchema();
      if (!check.ok) throw new Error(`Notion schema check failed: ${check.message}`);
    },
    startBackground() {
      const recovered = services.outbox.recoverAfterRestart();
      if (recovered > 0) logger.warn('outbox.recovered_sending_steps', { count: recovered });
      const stop = new AbortController();
      stopSignal = stop;
      loops.push(
        startLoop({ name: 'outbox', intervalMs: config.workerPollMs, run: () => services.outbox.runOnce(stop.signal), logger }),
        startLoop({
          name: 'proposal-expiry',
          intervalMs: Math.min(config.retention.intervalMs, 15_000),
          run: () => services.proposals.expireDue(),
          logger,
        }),
        startLoop({
          name: 'retention',
          intervalMs: config.retention.intervalMs,
          run: () => services.privacy.runRetention(),
          logger,
        }),
      );
      if (config.telegram.mode === 'polling' && config.telegram.botToken !== null) {
        poller = createTelegramPoller({
          botToken: config.telegram.botToken,
          apiBaseUrl: config.telegram.apiBaseUrl,
          logger,
          onUpdate: async (update) => {
            await services.telegramIngest.ingest(update);
          },
          onSkip: (update) => services.telegramIngest.recordSkipped?.(update),
        });
        poller.start();
      }
    },
    async stopBackground() {
      // The worker finishes the step it is on and claims nothing new, so a slow provider cannot keep
      // the process alive past the service's stop timeout with freshly started steps.
      stopSignal?.abort();
      stopSignal = null;
      await poller?.stop();
      poller = null;
      await Promise.all(loops.splice(0).map((loop) => loop.stop()));
    },
    async close() {
      await this.stopBackground();
      if (ownsDb) db.close();
    },
  };
}
