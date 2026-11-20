import type { AppDeps } from '../app.ts';
import { unimplemented } from '../http/router.ts';
import type { Route } from '../http/router.ts';

// GET /v1/inbox -> InboxResponse
// GET /v1/items/:id -> ItemDetailResponse
export function inboxRoutes(_deps: AppDeps): Route[] {
  return [
    { method: 'GET', path: '/v1/inbox', auth: 'session', handler: unimplemented('GET /v1/inbox') },
    { method: 'GET', path: '/v1/items/:id', auth: 'session', handler: unimplemented('GET /v1/items/:id') },
  ];
}
