import type { ReceiptService, ReceiptDeps } from './index.ts';
import { notImplementedService } from './not-implemented.ts';

export function createReceiptService(_deps: ReceiptDeps): ReceiptService {
  return notImplementedService<ReceiptService>('ReceiptService');
}
