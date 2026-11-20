import type { HealthResponse } from '../../../../contracts/api.types.ts';
import type { AppDeps } from '../app.ts';
import type { Route } from '../http/router.ts';

/** GET /healthz. Reveals nothing about configuration or data. */
export function healthRoutes(deps: AppDeps): Route[] {
  return [
    {
      method: 'GET',
      path: '/healthz',
      auth: 'none',
      handler: () => {
        // Polling that cannot start because a webhook is registered ingests nothing, so it is not healthy.
        const degraded = deps.status.telegramPolling() === 'blocked';
        const body: HealthResponse = { status: degraded ? 'degraded' : 'ok', time: deps.clock.now().toISOString() };
        return { status: degraded ? 503 : 200, body };
      },
    },
  ];
}
