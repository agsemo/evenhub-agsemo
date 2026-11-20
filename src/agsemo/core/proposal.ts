import type { ActionProposal, CandidatePlan, ResolvedTarget, SourceRef } from '../../../contracts/agsemo.types.ts';
import { notImplemented } from './errors.ts';

export interface BuildProposalInput {
  id: string;
  ownerId: string;
  workspaceId: string;
  workItemId: string;
  revision: number;
  /** Already schema-validated. Targets are bound through `targets`, never taken from the plan. */
  plan: CandidatePlan;
  sourceRevisions: SourceRef[];
  targets: ResolvedTarget[];
  ownerDisplayName: string;
  timezone: string;
  project: string | null;
  sourceUrl: string | null;
  now: Date;
  /** At most PROPOSAL_TTL_MS / 1000. The validator rejects a longer lifetime. */
  ttlSeconds: number;
  policyVersion: string;
}

/** Binds a validated plan to server-owned data, normalizes it and seals it with its hash. */
export function buildProposal(_input: BuildProposalInput): ActionProposal {
  throw notImplemented('buildProposal');
}
