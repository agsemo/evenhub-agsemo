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
        const body: HealthResponse = { status: 'ok', time: deps.clock.now().toISOString() };
        return { body };
      },
    },
  ];
}
