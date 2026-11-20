import type { WorkItemService, WorkItemDeps } from './index.ts';
import { notImplementedService } from './not-implemented.ts';

export function createWorkItemService(_deps: WorkItemDeps): WorkItemService {
  return notImplementedService<WorkItemService>('WorkItemService');
}
