import type { AudioTurnRequest, ConfirmRequest, TurnRequest } from '../../../../contracts/api.types.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import type { AppDeps } from '../app.ts';
import type { RequestContext, Route } from '../http/router.ts';
import { versioned } from './inbox.ts';

function authOf(ctx: RequestContext) {
  if (ctx.auth === null) throw new ApiError('UNAUTHORIZED', 'a valid bearer token is required');
  return ctx.auth;
}

// POST /v1/turns: TurnRequest -> TurnResponse
// POST /v1/audio-turns: AudioTurnRequest -> AudioTurnResponse (larger body limit)
// GET /v1/proposals/:id -> ProposalDto
// POST /v1/proposals/:id/confirm: ConfirmRequest -> ConfirmResponse
// POST /v1/proposals/:id/cancel -> ProposalDto
export function proposalRoutes(deps: AppDeps): Route[] {
  const { proposals } = deps.services;
  return [
    {
      method: 'POST',
      path: '/v1/turns',
      auth: 'session',
      rateLimit: { max: 120, windowMs: 60_000 },
      handler: async (ctx) => ({ body: await proposals.createTurn(authOf(ctx), ctx.body as TurnRequest) }),
    },
    {
      method: 'POST',
      path: '/v1/audio-turns',
      auth: 'session',
      rateLimit: { max: 60, windowMs: 60_000 },
      maxBodyBytes: deps.config.http.audioBodyLimitBytes,
      handler: async (ctx) => ({ body: await proposals.createAudioTurn(authOf(ctx), ctx.body as AudioTurnRequest) }),
    },
    {
      method: 'GET',
      path: '/v1/proposals/:id',
      auth: 'session',
      handler: (ctx) => {
        const proposal = proposals.get(authOf(ctx), ctx.params.id!);
        return versioned(ctx, proposal.version, proposal);
      },
    },
    {
      method: 'POST',
      path: '/v1/proposals/:id/confirm',
      auth: 'session',
      handler: (ctx) => ({ body: proposals.confirm(authOf(ctx), ctx.params.id!, ctx.body as ConfirmRequest) }),
    },
    {
      method: 'POST',
      path: '/v1/proposals/:id/cancel',
      auth: 'session',
      handler: (ctx) => ({ body: proposals.cancel(authOf(ctx), ctx.params.id!) }),
    },
  ];
}
