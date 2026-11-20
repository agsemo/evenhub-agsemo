// Helpers for tests: an app on an in-memory database, a controllable clock and a real HTTP listener.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createTestClock } from '../../../src/agsemo/core/clock.ts';
import type { TestClock } from '../../../src/agsemo/core/clock.ts';
import { createApp } from './app.ts';
import { applyServerTimeouts } from './http/server.ts';
import type { App, CreateAppOptions } from './app.ts';
import { loadConfig } from './config.ts';
import type { Config } from './config.ts';
import { silentLogger } from './log.ts';

export const TEST_ORIGIN = 'https://app.example.test';

/** A valid configuration on an in-memory database with one allowed browser origin. */
export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ DATABASE_PATH: ':memory:', ALLOWLISTED_ORIGINS: TEST_ORIGIN, ...env });
}

export interface TestServer {
  app: App;
  clock: TestClock;
  baseUrl: string;
  close(): Promise<void>;
}

export interface TestServerOptions extends Partial<Omit<CreateAppOptions, 'config' | 'clock'>> {
  env?: Record<string, string>;
}

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const { env, ...rest } = options;
  const clock = createTestClock();
  const app = createApp({ config: testConfig(env), clock, logger: silentLogger, ...rest });
  const server = createServer(app.handler);
  applyServerTimeouts(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    app,
    clock,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await app.close();
    },
  };
}
