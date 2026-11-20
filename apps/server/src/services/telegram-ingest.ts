import type { TelegramIngestService, TelegramIngestDeps } from './index.ts';
import { notImplementedService } from './not-implemented.ts';

export function createTelegramIngestService(_deps: TelegramIngestDeps): TelegramIngestService {
  return notImplementedService<TelegramIngestService>('TelegramIngestService');
}
