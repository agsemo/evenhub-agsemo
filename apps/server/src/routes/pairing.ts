import type { CreatePairingSessionResponse } from '../../../../contracts/api.types.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import type { AppDeps } from '../app.ts';
import { bearerToken } from '../http/auth.ts';
import type { Route } from '../http/router.ts';

/** How often the glasses poll while the code is shown. */
export const PAIRING_POLL_INTERVAL_MS = 2000;

const MAX_DEVICE_LABEL = 64;

/** The optional label is validated and then ignored: nothing about the device is stored. */
function checkCreateBody(body: unknown): void {
  if (body === undefined || body === null) return;
  if (typeof body !== 'object' || Array.isArray(body)) throw new ApiError('VALIDATION_FAILED', 'body must be a JSON object');
  const { deviceLabel } = body as { deviceLabel?: unknown };
  if (deviceLabel !== undefined && (typeof deviceLabel !== 'string' || deviceLabel.length > MAX_DEVICE_LABEL)) {
    throw new ApiError('VALIDATION_FAILED', `deviceLabel must be a string of at most ${MAX_DEVICE_LABEL} characters`);
  }
}

// POST /v1/pairing/sessions: CreatePairingSessionRequest -> CreatePairingSessionResponse
// GET /v1/pairing/sessions/:id: Authorization: Bearer <pollSecret> -> PairingStatusResponse
export function pairingRoutes(deps: AppDeps): Route[] {
  return [
    {
      method: 'POST',
      path: '/v1/pairing/sessions',
      auth: 'none',
      maxBodyBytes: 1024,
      rateLimit: { max: 10, windowMs: 60_000 },
      handler: (ctx) => {
        checkCreateBody(ctx.body);
        const created = deps.services.pairing.createSession();
        const body: CreatePairingSessionResponse = { ...created, pollIntervalMs: PAIRING_POLL_INTERVAL_MS };
        return { status: 201, body };
      },
    },
    {
      method: 'GET',
      path: '/v1/pairing/sessions/:id',
      auth: 'none',
      rateLimit: { max: 120, windowMs: 60_000 },
      handler: (ctx) => {
        // The poll secret travels only in the Authorization header, never in the URL.
        const secret = bearerToken(ctx.headers);
        if (secret === null) throw new ApiError('UNAUTHORIZED', 'the poll secret is required as a bearer credential');
        return { body: deps.services.pairing.poll(ctx.params.id ?? '', secret) };
      },
    },
  ];
}
