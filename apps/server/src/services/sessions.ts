import type { SessionService, SessionDeps } from './index.ts';
import { notImplementedService } from './not-implemented.ts';

export function createSessionService(_deps: SessionDeps): SessionService {
  return notImplementedService<SessionService>('SessionService');
}
