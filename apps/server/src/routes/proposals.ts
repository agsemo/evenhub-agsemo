import type { AppDeps } from '../app.ts';
import { unimplemented } from '../http/router.ts';
import type { Route } from '../http/router.ts';

// POST /v1/turns: TurnRequest -> TurnResponse
// POST /v1/audio-turns: AudioTurnRequest -> AudioTurnResponse (larger body limit)
// GET /v1/proposals/:id -> ProposalDto
// POST /v1/proposals/:id/confirm: ConfirmRequest -> ConfirmResponse
// POST /v1/proposals/:id/cancel -> ProposalDto
export function proposalRoutes(deps: AppDeps): Route[] {
  return [
    { method: 'POST', path: '/v1/turns', auth: 'session', handler: unimplemented('POST /v1/turns') },
    {
      method: 'POST',
      path: '/v1/audio-turns',
      auth: 'session',
      maxBodyBytes: deps.config.http.audioBodyLimitBytes,
      handler: unimplemented('POST /v1/audio-turns'),
    },
    { method: 'GET', path: '/v1/proposals/:id', auth: 'session', handler: unimplemented('GET /v1/proposals/:id') },
    { method: 'POST', path: '/v1/proposals/:id/confirm', auth: 'session', handler: unimplemented('POST /v1/proposals/:id/confirm') },
    { method: 'POST', path: '/v1/proposals/:id/cancel', auth: 'session', handler: unimplemented('POST /v1/proposals/:id/cancel') },
  ];
}
