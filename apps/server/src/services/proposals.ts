import type { ProposalService, ProposalDeps } from './index.ts';
import { notImplementedService } from './not-implemented.ts';

export function createProposalService(_deps: ProposalDeps): ProposalService {
  return notImplementedService<ProposalService>('ProposalService');
}
