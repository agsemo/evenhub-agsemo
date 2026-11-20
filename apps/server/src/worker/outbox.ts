// Outbox worker: the single dispatcher that executes confirmed steps against the adapters.
//
// Rules this module enforces:
// - A step is claimed in one transaction (PENDING -> SENDING, attempt_count 1) that is committed
//   before the adapter is called, so a crash can never leave a possibly-sent step looking unsent.
// - A step is attempted at most once. There is no retry path anywhere in this file.
// - Steps run in ordinal order (Notion, then Telegram). A step starts only when every earlier step of
//   its proposal is SUCCEEDED. When an earlier step is FAILED, UNKNOWN or SKIPPED the later step is
//   SKIPPED and never sent.
// - A timeout or an exception after a request may have left the process is UNKNOWN, never FAILED.
// - The proposal aggregate is derived from the step statuses only.

import { randomUUID } from 'node:crypto';
import type { ActionType, OutboxStepStatus, ProposalOutcome } from '../../../../contracts/agsemo.types.ts';
import { OutboxPayloadError, parseOutboxPayload } from '../../../../src/agsemo/core/outbox-payload.ts';
import type { OutboxPayload } from '../../../../src/agsemo/core/outbox-payload.ts';
import type { AdapterResult } from '../../../../src/agsemo/core/ports.ts';
import { transaction } from '../db.ts';
import type { Db } from '../db.ts';
import type { OutboxDeps, OutboxWorker, WorkerTick } from '../services/index.ts';

// Longer than the slowest adapter call: the Notion adapter can make three sequential requests of 10 s each
// (schema check, schema refresh, create) before it answers. A shorter limit would record UNKNOWN for a
// step that is still running and may yet create the page.
export const DEFAULT_STEP_TIMEOUT_MS = 45_000;
const MAX_STEPS_PER_TICK = 50;
const DAY_MS = 86_400_000;

export const ERROR_BLOCKED = 'PREVIOUS_STEP_NOT_SUCCEEDED';
export const ERROR_RESTART = 'INTERRUPTED_DURING_SEND';
export const ERROR_TIMEOUT = 'STEP_TIMEOUT';
export const ERROR_EXCEPTION = 'ADAPTER_EXCEPTION';
export const ERROR_BAD_RESULT = 'ADAPTER_RESULT_INVALID';
export const ERROR_PAYLOAD = 'PAYLOAD_INVALID';
export const ERROR_RECORD = 'RESULT_NOT_RECORDED';

/** Real results are written at most this many times before the step is recorded as UNKNOWN instead. */
const MAX_RECORD_ATTEMPTS = 3;
const CODE_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;
const REF_PATTERN = /^[\x21-\x7e]{1,200}$/;

export interface OutboxWorkerOptions {
  /** Upper bound for one adapter call. A call that exceeds it ends as UNKNOWN. */
  stepTimeoutMs?: number;
}

interface StepRow {
  id: string;
  proposal_id: string;
  step_id: string;
  step_type: ActionType;
  ordinal: number;
  payload_json: string | null;
  status: OutboxStepStatus;
}

interface Claim {
  step: StepRow;
  payload: OutboxPayload;
}

const NON_SUCCESS: readonly OutboxStepStatus[] = ['FAILED', 'UNKNOWN', 'SKIPPED'];

/** The aggregate of a proposal whose steps are all final. */
export function aggregateOutcome(statuses: readonly OutboxStepStatus[]): ProposalOutcome {
  if (statuses.includes('UNKNOWN')) return 'UNKNOWN';
  if (statuses.every((status) => status === 'SUCCEEDED')) return 'SUCCEEDED';
  if (statuses.includes('SUCCEEDED')) return 'PARTIAL';
  return 'FAILED';
}

class StepTimeout extends Error {}

function withTimeout<T>(work: () => Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new StepTimeout()), ms);
    timer.unref();
  });
  return Promise.race([work(), limit]).finally(() => clearTimeout(timer));
}

/**
 * Accepts only content-free values from an adapter. A code or reference that does not look like an
 * identifier could carry provider text or user content, and receipts and logs must stay content-free.
 */
function normalize(result: unknown): AdapterResult {
  if (typeof result === 'object' && result !== null) {
    const value = result as { status?: unknown; providerRef?: unknown; errorCode?: unknown };
    const ref = typeof value.providerRef === 'string' && REF_PATTERN.test(value.providerRef) ? value.providerRef : null;
    const hasCode = typeof value.errorCode === 'string' && value.errorCode.length > 0;
    const code = hasCode && CODE_PATTERN.test(value.errorCode as string) ? (value.errorCode as string) : null;
    // An unusable code is replaced, not dropped, so a failed step always says it failed.
    const failureCode = code ?? (hasCode ? ERROR_BAD_RESULT : null);
    if (value.status === 'SUCCEEDED' && ref !== null) return { status: 'SUCCEEDED', providerRef: ref, errorCode: null };
    if (value.status === 'FAILED') return { status: 'FAILED', providerRef: ref, errorCode: failureCode ?? 'FAILED' };
    if (value.status === 'UNKNOWN') return { status: 'UNKNOWN', providerRef: ref, errorCode: failureCode ?? 'UNKNOWN' };
  }
  return { status: 'UNKNOWN', providerRef: null, errorCode: ERROR_BAD_RESULT };
}

/** A result whose write to the database failed after the adapter call. It is kept until it is recorded. */
interface Unrecorded {
  step: StepRow;
  result: AdapterResult;
  attempts: number;
}

export function createOutboxWorker(deps: OutboxDeps, options: OutboxWorkerOptions = {}): OutboxWorker {
  const { db, clock, logger, config } = deps;
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const receiptTtlMs = config.retention.receiptDays * DAY_MS;
  let running: Promise<WorkerTick> | null = null;
  const unrecorded: Unrecorded[] = [];

  const nowIso = () => clock.now().toISOString();

  function writeReceipt(step: StepRow, status: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN', ref: string | null, code: string | null) {
    const at = clock.now();
    db.prepare(
      `INSERT OR IGNORE INTO receipts (id, proposal_id, step_id, step_type, status, provider_ref, error_code, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      step.proposal_id,
      step.step_id,
      step.step_type,
      status,
      ref,
      code,
      at.toISOString(),
      new Date(at.getTime() + receiptTtlMs).toISOString(),
    );
  }

  /**
   * Skips pending steps that sit behind a step that did not succeed, then, when nothing is left to run,
   * writes the aggregate state of the proposal. Call inside a transaction. Returns the steps skipped.
   */
  function settleProposal(proposalId: string): number {
    const proposal = db.prepare('SELECT state FROM proposals WHERE id = ?').get(proposalId) as { state: string } | undefined;
    if (proposal === undefined || (proposal.state !== 'CONFIRMED' && proposal.state !== 'EXECUTING')) return 0;
    const steps = db
      .prepare('SELECT id, status FROM outbox_steps WHERE proposal_id = ? ORDER BY ordinal')
      .all(proposalId) as unknown as { id: string; status: OutboxStepStatus }[];
    if (steps.length === 0) return 0;

    const at = nowIso();
    let skipped = 0;
    let broken = false;
    for (const step of steps) {
      if (broken && step.status === 'PENDING') {
        db.prepare(
          `UPDATE outbox_steps SET status = 'SKIPPED', error_code = ?, payload_json = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`,
        ).run(ERROR_BLOCKED, at, at, step.id);
        step.status = 'SKIPPED';
        skipped += 1;
      }
      if (NON_SUCCESS.includes(step.status)) broken = true;
    }

    const active = steps.some((step) => step.status === 'PENDING' || step.status === 'SENDING');
    if (active) {
      if (proposal.state === 'CONFIRMED' && steps.some((step) => step.status !== 'PENDING')) {
        db.prepare(`UPDATE proposals SET state = 'EXECUTING', updated_at = ? WHERE id = ? AND state = 'CONFIRMED'`).run(at, proposalId);
      }
      return skipped;
    }
    // Every step stopped before it started (forget): nothing was executed, so this is a cancellation, not a failure.
    if (steps.every((step) => step.status === 'SKIPPED')) {
      db.prepare(`UPDATE proposals SET state = 'CANCELLED', updated_at = ? WHERE id = ? AND state IN ('CONFIRMED', 'EXECUTING')`).run(at, proposalId);
      logger.info('outbox.proposal_cancelled', { proposalId });
      return skipped;
    }
    const outcome = aggregateOutcome(steps.map((step) => step.status));
    db.prepare(`UPDATE proposals SET state = ?, updated_at = ? WHERE id = ? AND state IN ('CONFIRMED', 'EXECUTING')`).run(
      outcome,
      at,
      proposalId,
    );
    logger.info('outbox.proposal_settled', { proposalId, outcome });
    return skipped;
  }

  /** Proposals that need settling: nothing left to run, or a pending step behind a failed one. */
  function settleDirtyProposals(): number {
    const rows = db
      .prepare(
        `SELECT p.id FROM proposals p
         WHERE p.state IN ('CONFIRMED', 'EXECUTING')
           AND EXISTS (SELECT 1 FROM outbox_steps s WHERE s.proposal_id = p.id)
           AND (
             NOT EXISTS (SELECT 1 FROM outbox_steps s WHERE s.proposal_id = p.id AND s.status IN ('PENDING', 'SENDING'))
             OR EXISTS (
               SELECT 1 FROM outbox_steps s JOIN outbox_steps prev ON prev.proposal_id = s.proposal_id AND prev.ordinal < s.ordinal
               WHERE s.proposal_id = p.id AND s.status = 'PENDING' AND prev.status IN ('FAILED', 'UNKNOWN', 'SKIPPED')
             )
           )`,
      )
      .all() as unknown as { id: string }[];
    let skipped = 0;
    for (const row of rows) skipped += settleProposal(row.id);
    return skipped;
  }

  /**
   * One transaction: settle blocked steps, pick the next executable step and mark it SENDING.
   * The SENDING mark is committed before the caller touches the network.
   */
  function claimNext(): { claim: Claim | null; finished: number } {
    return transaction(db, () => {
      let finished = settleDirtyProposals();
      for (;;) {
        const step = db
          .prepare(
            `SELECT s.id, s.proposal_id, s.step_id, s.step_type, s.ordinal, s.payload_json, s.status
             FROM outbox_steps s JOIN proposals p ON p.id = s.proposal_id
             WHERE s.status = 'PENDING' AND p.state IN ('CONFIRMED', 'EXECUTING')
               AND NOT EXISTS (
                 SELECT 1 FROM outbox_steps prev
                 WHERE prev.proposal_id = s.proposal_id AND prev.ordinal < s.ordinal AND prev.status <> 'SUCCEEDED'
               )
             ORDER BY COALESCE(p.confirmed_at, p.created_at), p.id, s.ordinal
             LIMIT 1`,
          )
          .get() as unknown as StepRow | undefined;
        if (step === undefined) return { claim: null, finished };

        const at = nowIso();
        let payload: OutboxPayload;
        try {
          payload = parseOutboxPayload(step.step_type, step.payload_json);
        } catch (error) {
          if (!(error instanceof OutboxPayloadError)) throw error;
          db.prepare(
            `UPDATE outbox_steps SET status = 'FAILED', error_code = ?, payload_json = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`,
          ).run(ERROR_PAYLOAD, at, at, step.id);
          writeReceipt(step, 'FAILED', null, ERROR_PAYLOAD);
          finished += 1 + settleProposal(step.proposal_id);
          logger.warn('outbox.payload_invalid', { proposalId: step.proposal_id, stepId: step.step_id });
          continue;
        }

        const claimed = db
          .prepare(
            `UPDATE outbox_steps SET status = 'SENDING', attempt_count = 1, started_at = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`,
          )
          .run(at, at, step.id);
        if (Number(claimed.changes) !== 1) continue;
        db.prepare(`UPDATE proposals SET state = 'EXECUTING', updated_at = ? WHERE id = ? AND state = 'CONFIRMED'`).run(at, step.proposal_id);
        return { claim: { step, payload }, finished };
      }
    });
  }

  async function execute(payload: OutboxPayload): Promise<AdapterResult> {
    try {
      const result = await withTimeout(
        async () =>
          payload.stepType === 'notion.create_task'
            ? deps.notion.createTask(payload.request)
            : deps.telegram.sendReply(payload.request),
        stepTimeoutMs,
      );
      return normalize(result);
    } catch (error) {
      // The request may already have left the process, so this is not a known failure.
      return {
        status: 'UNKNOWN',
        providerRef: null,
        errorCode: error instanceof StepTimeout ? ERROR_TIMEOUT : ERROR_EXCEPTION,
      };
    }
  }

  /** Records the result of an executed step. Returns the number of steps that reached a final status. */
  function finishStep(step: StepRow, result: AdapterResult): number {
    return transaction(db, () => {
      const at = nowIso();
      const updated = db
        .prepare(
          `UPDATE outbox_steps SET status = ?, provider_ref = ?, error_code = ?, payload_json = NULL, finished_at = ?, updated_at = ?
           WHERE id = ? AND status = 'SENDING'`,
        )
        .run(result.status, result.providerRef, result.errorCode, at, at, step.id);
      if (Number(updated.changes) !== 1) return 0;
      writeReceipt(step, result.status, result.providerRef, result.errorCode);
      return 1 + settleProposal(step.proposal_id);
    });
  }

  function logFinished(step: StepRow, result: AdapterResult): void {
    logger.info('outbox.step_finished', {
      proposalId: step.proposal_id,
      stepId: step.step_id,
      stepType: step.step_type,
      status: result.status,
      errorCode: result.errorCode,
    });
  }

  /**
   * Writes the result of an executed step. When the write fails the result is kept in memory and written
   * again on the next ticks, never by calling the adapter again. After MAX_RECORD_ATTEMPTS failed writes of
   * the real result the step is recorded as UNKNOWN, so it cannot stay SENDING until the next restart.
   */
  function record(entry: Unrecorded): number {
    const result =
      entry.attempts >= MAX_RECORD_ATTEMPTS ? ({ status: 'UNKNOWN', providerRef: null, errorCode: ERROR_RECORD } as const) : entry.result;
    entry.attempts += 1;
    try {
      const finished = finishStep(entry.step, result);
      if (finished === 0) {
        logger.warn('outbox.step_vanished', { proposalId: entry.step.proposal_id, stepId: entry.step.step_id });
      } else {
        logFinished(entry.step, result);
      }
      return finished;
    } catch (error) {
      if (!unrecorded.includes(entry)) unrecorded.push(entry);
      logger.error('outbox.record_failed', {
        proposalId: entry.step.proposal_id,
        stepId: entry.step.step_id,
        attempts: entry.attempts,
        error,
      });
      return -1;
    }
  }

  function flushUnrecorded(): number {
    let finished = 0;
    for (const entry of [...unrecorded]) {
      const done = record(entry);
      if (done < 0) continue;
      unrecorded.splice(unrecorded.indexOf(entry), 1);
      finished += done;
    }
    return finished;
  }

  async function drain(signal?: AbortSignal): Promise<WorkerTick> {
    let stepsFinished = flushUnrecorded();
    for (let handled = 0; handled < MAX_STEPS_PER_TICK; handled += 1) {
      if (signal?.aborted) break;
      const { claim, finished } = claimNext();
      stepsFinished += finished;
      if (claim === null) break;
      const result = await execute(claim.payload);
      const entry: Unrecorded = { step: claim.step, result, attempts: 0 };
      const done = record(entry);
      if (done > 0) stepsFinished += done;
    }
    return { stepsFinished };
  }

  return {
    runOnce(signal) {
      // One dispatcher: a tick that overlaps a running one does nothing.
      if (running !== null || signal?.aborted) return Promise.resolve({ stepsFinished: 0 });
      const current = drain(signal).finally(() => {
        running = null;
      });
      running = current;
      return current;
    },
    recoverAfterRestart() {
      return recoverSending(db, nowIso, writeReceipt, settleProposal, logger);
    },
  };
}

function recoverSending(
  db: Db,
  nowIso: () => string,
  writeReceipt: (step: StepRow, status: 'UNKNOWN', ref: string | null, code: string | null) => void,
  settleProposal: (proposalId: string) => number,
  logger: OutboxDeps['logger'],
): number {
  return transaction(db, () => {
    const stuck = db
      .prepare(
        `SELECT id, proposal_id, step_id, step_type, ordinal, payload_json, status FROM outbox_steps WHERE status = 'SENDING'`,
      )
      .all() as unknown as StepRow[];
    const at = nowIso();
    const proposals = new Set<string>();
    for (const step of stuck) {
      db.prepare(
        `UPDATE outbox_steps SET status = 'UNKNOWN', error_code = ?, payload_json = NULL, finished_at = ?, updated_at = ? WHERE id = ? AND status = 'SENDING'`,
      ).run(ERROR_RESTART, at, at, step.id);
      writeReceipt(step, 'UNKNOWN', null, ERROR_RESTART);
      proposals.add(step.proposal_id);
      logger.warn('outbox.sending_became_unknown', { proposalId: step.proposal_id, stepId: step.step_id });
    }
    for (const proposalId of proposals) settleProposal(proposalId);
    return stuck.length;
  });
}
