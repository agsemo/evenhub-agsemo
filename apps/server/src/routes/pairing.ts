import type { AppDeps } from '../app.ts';
import { unimplemented } from '../http/router.ts';
import type { Route } from '../http/router.ts';

// POST /v1/pairing/sessions: CreatePairingSessionRequest -> CreatePairingSessionResponse
// GET /v1/pairing/sessions/:id: Authorization: Bearer <pollSecret> -> PairingStatusResponse
export function pairingRoutes(_deps: AppDeps): Route[] {
  return [
    {
      method: 'POST',
      path: '/v1/pairing/sessions',
      auth: 'none',
      rateLimit: { max: 10, windowMs: 60_000 },
      handler: unimplemented('POST /v1/pairing/sessions'),
    },
    {
      method: 'GET',
      path: '/v1/pairing/sessions/:id',
      auth: 'none',
      rateLimit: { max: 120, windowMs: 60_000 },
      handler: unimplemented('GET /v1/pairing/sessions/:id'),
    },
  ];
}
