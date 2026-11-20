import type { PrivacyService, PrivacyDeps } from './index.ts';
import { notImplementedService } from './not-implemented.ts';

export function createPrivacyService(_deps: PrivacyDeps): PrivacyService {
  return notImplementedService<PrivacyService>('PrivacyService');
}
