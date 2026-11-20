import { createHash } from 'node:crypto';
import type { ActionType, OutboxStepStatus, ProposalOutcome } from '../../../../contracts/agsemo.types.ts';
import type { ReceiptDto, StepReceiptDto } from '../../../../contracts/api.types.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import type { ReceiptDeps, ReceiptService } from './index.ts';

const OUTCOMES: readonly string[] = ['SUCCEEDED', 'PARTIAL', 'FAILED', 'UNKNOWN'];
const RAN: readonly string[] = ['SUCCEEDED', 'FAILED', 'UNKNOWN'];
const IN_PROGRESS: readonly string[] = ['CONFIRMED', 'EXECUTING'];

interface StepRow {
  step_id: string;
  step_type: ActionType;
  status: OutboxStepStatus;
  provider_ref: string | null;
  error_code: string | null;
  finished_at: string | null;
}

function notFound(): ApiError {
  return new ApiError('NOT_FOUND', 'Receipt not found');
}

/**
 * Receipts are read from the database only. They do not depend on a client having stayed connected:
 * the worker writes every step result as it happens.
 */
export function createReceiptService(deps: ReceiptDeps): ReceiptService {
  const { db, clock } = deps;

  /**
   * A finished proposal stops being served once its receipts are past their expiry, or are gone while a
   * step that ran has no receipt. Serving does not wait for the retention job to delete the rows.
   */
  function receiptsExpired(proposalId: string, steps: readonly StepRow[]): boolean {
    const receipts = db.prepare('SELECT step_id, expires_at FROM receipts WHERE proposal_id = ?').all(proposalId) as unknown as {
      step_id: string;
      expires_at: string;
    }[];
    const now = clock.nowMs();
    const live = new Set(receipts.filter((receipt) => Date.parse(receipt.expires_at) > now).map((receipt) => receipt.step_id));
    return steps.some((step) => RAN.includes(step.status) && !live.has(step.step_id));
  }

  return {
    get(auth, receiptId) {
      if (!auth.principal.scopes.includes('receipt:read')) {
        throw new ApiError('FORBIDDEN', 'This session cannot read receipts');
      }
      const proposal = db.prepare('SELECT id, owner_id, state FROM proposals WHERE id = ?').get(receiptId) as unknown as
        | { id: string; owner_id: string; state: string }
        | undefined;
      // A foreign id looks exactly like an unknown one.
      if (proposal === undefined || proposal.owner_id !== auth.principal.id) throw notFound();
      const executing = IN_PROGRESS.includes(proposal.state);
      if (!executing && !OUTCOMES.includes(proposal.state)) throw notFound();

      const rows = db
        .prepare(
          `SELECT step_id, step_type, status, provider_ref, error_code, finished_at
           FROM outbox_steps WHERE proposal_id = ? ORDER BY ordinal`,
        )
        .all(proposal.id) as unknown as StepRow[];
      if (rows.length === 0) throw notFound();

      if (!executing && receiptsExpired(proposal.id, rows)) throw notFound();

      const steps: StepReceiptDto[] = rows.map((row) => ({
        stepId: row.step_id,
        type: row.step_type,
        status: row.status,
        providerRef: row.provider_ref,
        errorCode: row.error_code,
        finishedAt: row.finished_at,
      }));
      const outcome: ProposalOutcome | 'PENDING' = executing ? 'PENDING' : (proposal.state as ProposalOutcome);
      const version = createHash('sha256').update(JSON.stringify([outcome, steps])).digest('hex').slice(0, 16);
      const receipt: ReceiptDto = { id: proposal.id, proposalId: proposal.id, outcome, steps, version };
      return receipt;
    },
  };
}
