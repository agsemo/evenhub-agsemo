import type { PairingService, PairingDeps } from './index.ts';
import { notImplementedService } from './not-implemented.ts';

export function createPairingService(_deps: PairingDeps): PairingService {
  return notImplementedService<PairingService>('PairingService');
}
