import type { AppDeps } from '../app.ts';
import { unimplemented } from '../http/router.ts';
import type { Route } from '../http/router.ts';

// POST /v1/webhooks/telegram: header X-Telegram-Bot-Api-Secret-Token, body TelegramUpdate -> WebhookAck
// Not session-authenticated: the shared secret header is the credential.
export function webhookRoutes(_deps: AppDeps): Route[] {
  return [
    {
      method: 'POST',
      path: '/v1/webhooks/telegram',
      auth: 'none',
      rateLimit: { max: 600, windowMs: 60_000 },
      handler: unimplemented('POST /v1/webhooks/telegram'),
    },
  ];
}
