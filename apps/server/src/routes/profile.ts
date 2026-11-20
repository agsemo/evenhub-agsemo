import type { AppDeps } from '../app.ts';
import { unimplemented } from '../http/router.ts';
import type { Route } from '../http/router.ts';

// DELETE /v1/profile -> DeleteProfileResponse
export function profileRoutes(_deps: AppDeps): Route[] {
  return [{ method: 'DELETE', path: '/v1/profile', auth: 'session', handler: unimplemented('DELETE /v1/profile') }];
}
