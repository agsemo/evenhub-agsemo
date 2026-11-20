import type { WebhookAck } from '../../../../contracts/api.types.ts';
import { parseUpdate } from '../../../../src/adapters/telegram/updates.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import type { AppDeps } from '../app.ts';
import type { Route } from '../http/router.ts';

/** A Telegram update is a few kilobytes. Anything larger is not one. */
export const WEBHOOK_BODY_LIMIT_BYTES = 65_536;

const SECRET_HEADER = 'x-telegram-bot-api-secret-token';

// POST /v1/webhooks/telegram: header X-Telegram-Bot-Api-Secret-Token, body TelegramUpdate -> WebhookAck
// Not session-authenticated: the shared secret header is the credential. The update is stored and
// acknowledged here; no planner, transcriber or other AI provider is ever called on this path.
export function webhookRoutes(deps: AppDeps): Route[] {
  // `deps` is read inside the handler only, so the route table can be built without a running app.
  return [
    {
      method: 'POST',
      path: '/v1/webhooks/telegram',
      auth: 'none',
      maxBodyBytes: WEBHOOK_BODY_LIMIT_BYTES,
      rateLimit: { max: 600, windowMs: 60_000 },
      async handler(ctx) {
        // Polling and the webhook never run together: the route only exists in webhook mode.
        const { config, services } = deps;
        if (config.telegram.mode !== 'webhook') throw new ApiError('NOT_FOUND', 'route not found');
        const header = ctx.headers[SECRET_HEADER];
        if (!services.telegramIngest.verifyWebhookSecret(typeof header === 'string' ? header : undefined)) {
          deps.logger.warn('telegram.webhook_rejected', { reason: 'bad_secret' });
          throw new ApiError('UNAUTHORIZED', 'invalid secret token');
        }
        const update = parseUpdate(ctx.body);
        if (update === null) throw new ApiError('BAD_REQUEST', 'body is not a Telegram update');
        await services.telegramIngest.ingest(update);
        const ack: WebhookAck = { ok: true };
        return { body: ack };
      },
    },
  ];
}
