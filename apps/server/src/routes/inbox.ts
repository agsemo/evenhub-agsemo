import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import type { AppDeps } from '../app.ts';
import type { RequestContext, Route, RouteResult } from '../http/router.ts';
import { requireScope } from '../services/work-items.ts';

/** JSON body with an ETag. A matching If-None-Match answers 304 without a body. */
export function versioned(ctx: RequestContext, version: string, body: unknown): RouteResult {
  const etag = `"${version}"`;
  const headers = { ETag: etag };
  const sent = ctx.headers['if-none-match'];
  if (typeof sent === 'string' && sent.split(',').some((candidate) => candidate.trim() === etag)) {
    return { status: 304, headers };
  }
  return { body, headers };
}

function authOf(ctx: RequestContext) {
  if (ctx.auth === null) throw new ApiError('UNAUTHORIZED', 'a valid bearer token is required');
  return ctx.auth;
}

// GET /v1/inbox -> InboxResponse
// GET /v1/items/:id -> ItemDetailResponse
export function inboxRoutes(deps: AppDeps): Route[] {
  const { workItems } = deps.services;
  return [
    {
      method: 'GET',
      path: '/v1/inbox',
      auth: 'session',
      handler: (ctx) => {
        const auth = authOf(ctx);
        requireScope(auth, 'inbox:read');
        const inbox = workItems.listInbox(auth.principal.id);
        return versioned(ctx, inbox.version, inbox);
      },
    },
    {
      method: 'GET',
      path: '/v1/items/:id',
      auth: 'session',
      handler: async (ctx) => {
        const auth = authOf(ctx);
        requireScope(auth, 'inbox:read');
        const detail = await workItems.getItem(auth.principal.id, ctx.params.id!);
        return versioned(ctx, detail.version, detail);
      },
    },
  ];
}
