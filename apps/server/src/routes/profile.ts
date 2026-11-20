import type { DeleteProfileResponse } from '../../../../contracts/api.types.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import type { AppDeps } from '../app.ts';
import type { Route } from '../http/router.ts';

// DELETE /v1/profile -> DeleteProfileResponse
export function profileRoutes(deps: AppDeps): Route[] {
  return [
    {
      method: 'DELETE',
      path: '/v1/profile',
      auth: 'session',
      handler: (ctx) => {
        const auth = ctx.auth;
        if (auth === null) throw new ApiError('UNAUTHORIZED', 'a valid bearer token is required');
        if (!auth.principal.scopes.includes('profile:delete')) throw new ApiError('FORBIDDEN', 'this token cannot delete the profile');
        deps.services.privacy.deleteProfile(auth.principal.id);
        const body: DeleteProfileResponse = { deleted: true };
        return { body };
      },
    },
  ];
}
