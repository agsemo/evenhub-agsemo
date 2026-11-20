import { createServer } from 'node:http';
import { ConfigError, loadConfig } from './config.ts';
import { createApp } from './app.ts';
import { applyServerTimeouts } from './http/server.ts';
import { InstanceLockError, acquireInstanceLock } from './instance-lock.ts';
import type { InstanceLock } from './instance-lock.ts';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  let lock: InstanceLock | null = null;
  try {
    lock = await acquireInstanceLock(config.databasePath);
  } catch (error) {
    if (error instanceof InstanceLockError) {
      console.error(error.message);
      process.exit(1);
    }
    // A path the platform cannot use for a lock socket (for example one that is too long) only disables the guard.
    console.error(`instance lock unavailable, continuing without it: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
  }

  const app = createApp({ config });
  const { logger } = app.deps;

  try {
    await app.preflight();
  } catch (error) {
    logger.error('startup.failed', { error });
    await app.close();
    process.exit(1);
  }

  const server = createServer(app.handler);
  applyServerTimeouts(server);
  server.listen(config.http.port, config.http.host, () => {
    logger.info('server.listening', { host: config.http.host, port: config.http.port, telegramMode: config.telegram.mode });
  });
  app.startBackground();

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info('server.stopping', { signal });
    server.close();
    server.closeIdleConnections();
    app.close().then(
      () => lock?.release(),
    ).then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error('server.stop_failed', { error });
        process.exit(1);
      },
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
