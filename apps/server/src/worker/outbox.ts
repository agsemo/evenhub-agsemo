import type { OutboxDeps, OutboxWorker } from '../services/index.ts';
import { notImplementedService } from '../services/not-implemented.ts';

export function createOutboxWorker(_deps: OutboxDeps): OutboxWorker {
  return notImplementedService<OutboxWorker>('OutboxWorker');
}
