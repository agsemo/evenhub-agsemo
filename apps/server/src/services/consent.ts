import type { ConsentService, ConsentDeps } from './index.ts';
import { notImplementedService } from './not-implemented.ts';

export function createConsentService(_deps: ConsentDeps): ConsentService {
  return notImplementedService<ConsentService>('ConsentService');
}
