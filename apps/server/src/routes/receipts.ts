import type { AppDeps } from '../app.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import type { Route } from '../http/router.ts';

function matchesEtag(header: string | string[] | undefined, etag: string): boolean {
  if (typeof header !== 'string') return false;
  return header.split(',').some((candidate) => {
    const value = candidate.trim().replace(/^W\//, '');
    return value === '*' || value === etag;
  });
}

/** GET /v1/receipts/:id -> ReceiptDto, scoped to the owner of the proposal. */
export function receiptRoutes(deps: AppDeps): Route[] {
  return [
    {
      method: 'GET',
      path: '/v1/receipts/:id',
      auth: 'session',
      handler: (ctx) => {
        if (ctx.auth === null) throw new ApiError('UNAUTHORIZED', 'Authentication required');
        const receipt = deps.services.receipts.get(ctx.auth, ctx.params.id!);
        const etag = `"${receipt.version}"`;
        if (matchesEtag(ctx.headers['if-none-match'], etag)) return { status: 304, headers: { ETag: etag } };
        return { body: receipt, headers: { ETag: etag } };
      },
    },
  ];
}
