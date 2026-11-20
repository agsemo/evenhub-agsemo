import type { AppDeps } from '../app.ts';
import { unimplemented } from '../http/router.ts';
import type { Route } from '../http/router.ts';

// GET /v1/receipts/:id -> ReceiptDto
export function receiptRoutes(_deps: AppDeps): Route[] {
  return [{ method: 'GET', path: '/v1/receipts/:id', auth: 'session', handler: unimplemented('GET /v1/receipts/:id') }];
}
