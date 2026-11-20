import { STEP_ORDER } from '../../../../contracts/agsemo.types.ts';
import type { ActionProposal, CandidatePlan, ProposalState } from '../../../../contracts/agsemo.types.ts';
import type {
  AudioTurnRequest,
  AudioTurnResponse,
  ConfirmRequest,
  ConfirmResponse,
  ProposalDto,
  TurnRequest,
  TurnResponse,
} from '../../../../contracts/api.types.ts';
import { canonicalize, computeProposalHash } from '../../../../src/agsemo/core/canonical.ts';
import { ApiError } from '../../../../src/agsemo/core/errors.ts';
import { newId, newNonce } from '../../../../src/agsemo/core/ids.ts';
import { buildOutboxPayload, OutboxPayloadError, serializeOutboxPayload } from '../../../../src/agsemo/core/outbox-payload.ts';
import {
  buildProposal,
  decideConfirm,
  isConfirmedState,
  isExpired,
  isKnownTimezone,
  ProposalBuildError,
  proposalFingerprint,
} from '../../../../src/agsemo/core/proposal.ts';
import { validateCandidatePlan, validateWorkProposal } from '../../../../src/agsemo/core/validate.ts';
import {
  describeDue,
  getReplyTemplate,
  inspectWav,
  MAX_AUDIO_BASE64_CHARS,
  MAX_TEXT_INTENT,
  MAX_WAV_BYTES,
  planFromTemplate,
  renderTemplate,
} from '../../../../src/agsemo/packs/work/index.ts';
import { transaction } from '../db.ts';
import type { AuthContext, ProposalDeps, ProposalService } from './index.ts';
import { hasCreatedTask, isHandled, readOpenWorkItem, requireScope } from './work-items.ts';
import type { WorkItemRecord } from './work-items.ts';

const NOT_CONFIGURED = 'ADAPTER_NOT_CONFIGURED';
const ITEM_ID = /^[A-Za-z0-9_-]{1,80}$/;
const TEMPLATE_ID = /^[a-z0-9_]{1,40}$/;
const TARGET_REF = /^[A-Za-z0-9_-]{1,64}$/;
const HASH = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
/**
 * Drafted turns per owner and UTC day. A text turn costs one unit and so does a voice turn, however
 * many provider calls it makes. The unit is taken before the first provider call and handed back when
 * no provider was reached. The count lives in memory and starts again after a restart.
 */
const AI_TURNS_PER_DAY = 30;
const MAX_EVIDENCE_FOR_PLANNER = 12;

interface ProposalRow {
  id: string;
  owner_id: string;
  workspace_id: string;
  work_item_id: string;
  created_by_session_id: string | null;
  revision: number;
  state: ProposalState;
  policy_version: string;
  canonical_hash: string;
  nonce: string;
  nonce_used_at: string | null;
  snapshot_json: string | null;
  created_at: string;
  expires_at: string;
  confirmed_at: string | null;
  confirmed_by_session_id: string | null;
  updated_at: string;
  purged_at: string | null;
}

const COLUMNS = `id, owner_id, workspace_id, work_item_id, created_by_session_id, revision, state, policy_version,
  canonical_hash, nonce, nonce_used_at, snapshot_json, created_at, expires_at, confirmed_at,
  confirmed_by_session_id, updated_at, purged_at`;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function badRequest(message: string): ApiError {
  return new ApiError('BAD_REQUEST', message);
}

function parseTurnRequest(value: unknown): TurnRequest {
  if (!isObject(value)) throw badRequest('the request body must be a JSON object');
  if (typeof value.itemId !== 'string' || !ITEM_ID.test(value.itemId)) throw badRequest('itemId is invalid');
  if (value.kind === 'TEMPLATE') {
    if (typeof value.templateId !== 'string' || !TEMPLATE_ID.test(value.templateId)) throw badRequest('templateId is invalid');
    if (value.targetRef !== undefined && (typeof value.targetRef !== 'string' || !TARGET_REF.test(value.targetRef))) {
      throw badRequest('targetRef is invalid');
    }
    return value.targetRef === undefined
      ? { kind: 'TEMPLATE', itemId: value.itemId, templateId: value.templateId }
      : { kind: 'TEMPLATE', itemId: value.itemId, templateId: value.templateId, targetRef: value.targetRef };
  }
  if (value.kind === 'TEXT') {
    if (typeof value.text !== 'string') throw badRequest('text must be a string');
    return { kind: 'TEXT', itemId: value.itemId, text: value.text };
  }
  throw badRequest('kind must be TEMPLATE or TEXT');
}

function parseConfirmRequest(value: unknown): ConfirmRequest {
  if (!isObject(value)) throw badRequest('the request body must be a JSON object');
  const { revision, hash, nonce } = value;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) throw badRequest('revision is invalid');
  if (typeof hash !== 'string' || !HASH.test(hash)) throw badRequest('hash is invalid');
  if (typeof nonce !== 'string' || nonce.length < 1 || nonce.length > 128) throw badRequest('nonce is invalid');
  return { revision, hash, nonce };
}

function clarificationQuestion(flags: readonly string[]): string {
  if (flags.includes('RECIPIENT_UNCLEAR')) return 'Which chat should receive the reply?';
  if (flags.includes('DUE_UNCLEAR')) return 'What due date should the task have?';
  if (flags.includes('TEXT_UNCLEAR')) return 'What should the reply say?';
  return 'Could you say that again, or pick a reply template?';
}

export function createProposalService(deps: ProposalDeps): ProposalService {
  const { db, clock, logger, config, consent, directory, workItems, planner, transcriber } = deps;
  const aiTurns = new Map<string, { day: string; count: number }>();

  // -------------------------------------------------------------------------
  // Reading and presenting
  // -------------------------------------------------------------------------

  function readRow(id: string): ProposalRow | null {
    return (db.prepare(`SELECT ${COLUMNS} FROM proposals WHERE id = ?`).get(id) as ProposalRow | undefined) ?? null;
  }

  /** A proposal of this principal and workspace whose content still exists. Anything else is NOT_FOUND. */
  function readOwned(auth: AuthContext, id: string): ProposalRow {
    const row = readRow(id);
    if (
      row === null ||
      row.owner_id !== auth.principal.id ||
      row.workspace_id !== auth.principal.workspaceId ||
      row.purged_at !== null ||
      row.snapshot_json === null
    ) {
      throw new ApiError('NOT_FOUND', 'proposal not found');
    }
    return row;
  }

  function parseSnapshot(row: ProposalRow): ActionProposal {
    if (row.snapshot_json === null) throw new ApiError('NOT_FOUND', 'proposal not found');
    return JSON.parse(row.snapshot_json) as ActionProposal;
  }

  function toDto(row: ProposalRow): ProposalDto {
    const snapshot = parseSnapshot(row);
    const confirmable = row.state === 'AWAITING_CONFIRMATION' && !isExpired(row.expires_at, clock.nowMs());
    const task = snapshot.steps.find((step) => step.type === 'notion.create_task');
    return {
      id: row.id,
      workItemId: row.work_item_id,
      revision: row.revision,
      state: row.state,
      canonicalHash: row.canonical_hash,
      nonce: confirmable ? row.nonce : null,
      createdAt: snapshot.createdAt,
      expiresAt: row.expires_at,
      steps: [...snapshot.steps].sort((a, b) => STEP_ORDER[a.type] - STEP_ORDER[b.type]),
      ...(task === undefined || task.type !== 'notion.create_task' ? {} : { dueLabel: describeDue(task.due) }),
      targets: snapshot.resolvedTargets.map((target) => ({ targetRef: target.targetRef, label: target.label })),
      receiptId: isConfirmedState(row.state) ? row.id : null,
      version: `${row.revision}.${row.state}`,
    };
  }

  function setState(id: string, from: readonly ProposalState[], to: ProposalState): number {
    const marks = from.map(() => '?').join(', ');
    const result = db
      .prepare(`UPDATE proposals SET state = ?, updated_at = ? WHERE id = ? AND state IN (${marks})`)
      .run(to, clock.now().toISOString(), id, ...from);
    return Number(result.changes);
  }

  /** Moves an overdue open proposal to EXPIRED and returns the row as it is afterwards. */
  function expireIfOverdue(row: ProposalRow): ProposalRow {
    if (row.state === 'AWAITING_CONFIRMATION' || row.state === 'DRAFT') {
      if (isExpired(row.expires_at, clock.nowMs()) && setState(row.id, ['DRAFT', 'AWAITING_CONFIRMATION'], 'EXPIRED') > 0) {
        return { ...row, state: 'EXPIRED' };
      }
    }
    return row;
  }

  // -------------------------------------------------------------------------
  // Guards shared by the turn routes
  // -------------------------------------------------------------------------

  function requireConsent(auth: AuthContext): void {
    const owner = directory.get(auth.principal.id);
    if (owner === null || !consent.hasConsent(owner.telegramUserId)) {
      throw new ApiError('CONSENT_REQUIRED', 'consent is required before this item can be processed');
    }
  }

  /**
   * The open item of this principal for drafting. `expectedRevision` is the source revision the caller
   * read before it waited on a provider: an edit that landed meanwhile is a CONFLICT, so a draft is never
   * stamped with a newer revision than the text it was made from.
   */
  function loadItem(auth: AuthContext, itemId: string, expectedRevision?: number): WorkItemRecord {
    const record = readOpenWorkItem(db, auth.principal.id, itemId, clock.now().toISOString());
    if (record === null || record.row.workspace_id !== auth.principal.workspaceId) {
      throw new ApiError('NOT_FOUND', 'item not found');
    }
    if (isHandled(db, record.row.id)) {
      throw new ApiError('CONFLICT', 'a confirmed proposal already acted on this item');
    }
    if (expectedRevision !== undefined && record.row.source_revision !== expectedRevision) {
      throw new ApiError('CONFLICT', 'the source message changed while the draft was prepared. Try again.');
    }
    return record;
  }

  interface Reservation {
    /** Hands the unit back. Safe to call more than once. */
    refund(): void;
  }

  /** Takes one unit of today's budget before any provider is called. Throws RATE_LIMITED when none is left. */
  function reserveAiTurn(ownerId: string, what: string): Reservation {
    const day = clock.now().toISOString().slice(0, 10);
    let entry = aiTurns.get(ownerId);
    if (entry === undefined || entry.day !== day) {
      entry = { day, count: 0 };
      aiTurns.set(ownerId, entry);
    }
    if (entry.count >= AI_TURNS_PER_DAY) throw new ApiError('RATE_LIMITED', `the daily limit of ${what} is used up`);
    entry.count += 1;
    const held = entry;
    let open = true;
    return {
      refund() {
        if (open && held.count > 0) held.count -= 1;
        open = false;
      },
    };
  }

  // -------------------------------------------------------------------------
  // Turns
  // -------------------------------------------------------------------------

  function ownerContext(auth: AuthContext): { displayName: string | null; timezone: string } {
    const owner = directory.get(auth.principal.id);
    if (owner === null) throw new ApiError('UNAUTHORIZED', 'the principal no longer exists');
    return {
      displayName: owner.displayName,
      timezone: isKnownTimezone(owner.timezone) ? owner.timezone : config.defaultTimezone,
    };
  }

  /**
   * Validates, binds and stores a plan inside one synchronous transaction. `sourceRevision` is the
   * revision of the evidence the plan was made from, read before any provider was awaited.
   */
  function storePlan(
    auth: AuthContext,
    itemId: string,
    plan: CandidatePlan,
    sourceRevision: number,
    defaultDueAt: string | null = null,
  ): TurnResponse {
    const owner = ownerContext(auth);
    const checked = validateCandidatePlan(plan);
    if (!checked.ok) {
      logger.warn('turn.plan_rejected', { codes: [...new Set(checked.issues.map((issue) => issue.code))] });
      return { status: 'NEEDS_CLARIFICATION', question: clarificationQuestion([]) };
    }
    if (plan.needsClarification) {
      return { status: 'NEEDS_CLARIFICATION', question: clarificationQuestion(plan.ambiguityFlags) };
    }

    return transaction(db, () => {
      const nowIso = clock.now().toISOString();
      const record = loadItem(auth, itemId, sourceRevision);
      const known = new Set(record.snippets.map((snippet) => snippet.ref));
      if (plan.evidenceRefs.some((ref) => !known.has(ref))) {
        logger.warn('turn.plan_rejected', { codes: ['UNKNOWN_EVIDENCE'] });
        return { status: 'NEEDS_CLARIFICATION', question: clarificationQuestion([]) } as TurnResponse;
      }
      for (const step of plan.steps) {
        if (step.type === 'telegram.reply' && !record.targets.some((target) => target.targetRef === step.targetRef)) {
          throw new ApiError('TARGET_UNKNOWN', 'the reply target is not one of the destinations issued for this item');
        }
      }

      // After a PARTIAL outcome the task exists. The follow-up may only send the reply.
      if (plan.steps.some((step) => step.type === 'notion.create_task') && hasCreatedTask(db, record.row.id)) {
        throw new ApiError('CONFLICT', 'the task for this item was already created, so only a reply can be sent now');
      }

      const overdue = db
        .prepare(
          `SELECT id FROM proposals WHERE work_item_id = ? AND state IN ('DRAFT', 'AWAITING_CONFIRMATION') AND expires_at <= ?`,
        )
        .all(record.row.id, nowIso) as { id: string }[];
      for (const { id } of overdue) setState(id, ['DRAFT', 'AWAITING_CONFIRMATION'], 'EXPIRED');

      const existing = db
        .prepare(`SELECT ${COLUMNS} FROM proposals WHERE work_item_id = ? AND state IN ('DRAFT', 'AWAITING_CONFIRMATION')`)
        .get(record.row.id) as ProposalRow | undefined;

      let proposal: ActionProposal;
      try {
        proposal = buildProposal({
          id: existing?.id ?? newId('prop'),
          ownerId: auth.principal.id,
          workspaceId: auth.principal.workspaceId,
          workItemId: record.row.id,
          revision: existing === undefined ? 1 : existing.revision + 1,
          plan,
          sourceRevisions: [record.sourceRef],
          targets: record.targets,
          ownerDisplayName: owner.displayName ?? '',
          timezone: owner.timezone,
          project: config.notion.project,
          sourceUrl: record.sourceUrl,
          defaultDueAt,
          now: clock.now(),
          ttlSeconds: config.proposalTtlSeconds,
          policyVersion: consent.notice().policyVersion,
        });
      } catch (error) {
        if (error instanceof ProposalBuildError) {
          if (error.code === 'TARGET_UNKNOWN') throw new ApiError('TARGET_UNKNOWN', error.message);
          logger.warn('turn.build_rejected', { codes: [...new Set(error.issues.map((issue) => issue.code))] });
          throw new ApiError('VALIDATION_FAILED', 'the draft could not be turned into a valid proposal');
        }
        throw error;
      }

      const sessionKnown = db.prepare('SELECT 1 AS present FROM sessions WHERE id = ?').get(auth.sessionId) !== undefined;
      const sessionId = sessionKnown ? auth.sessionId : null;

      if (existing === undefined) {
        db.prepare(
          `INSERT INTO proposals (id, owner_id, workspace_id, work_item_id, created_by_session_id, revision, state,
             policy_version, canonical_hash, nonce, snapshot_json, created_at, expires_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'AWAITING_CONFIRMATION', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          proposal.id,
          proposal.ownerId,
          proposal.workspaceId,
          proposal.workItemId,
          sessionId,
          proposal.revision,
          proposal.policyVersion,
          proposal.canonicalHash,
          newNonce(),
          canonicalize(proposal),
          nowIso,
          proposal.expiresAt,
          nowIso,
        );
        logger.info('proposal.created', { proposalId: proposal.id, revision: proposal.revision });
      } else if (proposalFingerprint(proposal) === proposalFingerprint(parseSnapshot(existing))) {
        // Same content: the user keeps the proposal they already saw.
        return { status: 'PROPOSAL', proposal: toDto(existing) } as TurnResponse;
      } else {
        db.prepare(
          `UPDATE proposals SET revision = ?, policy_version = ?, canonical_hash = ?, nonce = ?, nonce_used_at = NULL,
             snapshot_json = ?, expires_at = ?, created_by_session_id = ?, updated_at = ?
           WHERE id = ? AND state IN ('DRAFT', 'AWAITING_CONFIRMATION')`,
        ).run(
          proposal.revision,
          proposal.policyVersion,
          proposal.canonicalHash,
          newNonce(),
          canonicalize(proposal),
          proposal.expiresAt,
          sessionId,
          nowIso,
          proposal.id,
        );
        logger.info('proposal.revised', { proposalId: proposal.id, revision: proposal.revision });
      }
      return { status: 'PROPOSAL', proposal: toDto(readRow(proposal.id)!) } as TurnResponse;
    });
  }

  function resolveTemplateTarget(record: WorkItemRecord, requested: string | undefined): string | null {
    if (requested !== undefined) {
      if (!record.targets.some((target) => target.targetRef === requested)) {
        throw new ApiError('TARGET_UNKNOWN', 'the reply target is not one of the destinations issued for this item');
      }
      return requested;
    }
    if (record.targets.length === 0) throw new ApiError('TARGET_UNKNOWN', 'no reply target is available for this item');
    return record.targets.length === 1 ? record.targets[0]!.targetRef : null;
  }

  /**
   * `held` is the budget unit a voice turn already took for its transcription. Without it the text
   * turn takes its own and hands it back when the planner was never reached.
   */
  async function textTurn(auth: AuthContext, record: WorkItemRecord, rawText: string, held: Reservation | null): Promise<TurnResponse> {
    const text = rawText.toWellFormed().normalize('NFC').trim();
    if (text.length === 0 || Array.from(text).length > MAX_TEXT_INTENT || CONTROL.test(text)) {
      throw new ApiError('VALIDATION_FAILED', `text must be 1 to ${MAX_TEXT_INTENT} characters without control characters`);
    }
    const own = held === null ? reserveAiTurn(auth.principal.id, 'drafted turns') : null;
    let reached = false;
    try {
      const owner = ownerContext(auth);
      const detail = await workItems.getItem(auth.principal.id, record.row.id);
      reached = true;
      const result = await planner.plan({
        evidence: record.snippets.slice(0, MAX_EVIDENCE_FOR_PLANNER).map((snippet) => ({
          ref: snippet.ref,
          // The planner needs no name: it is not part of what the consent notice lists.
          authorLabel: 'author',
          text: snippet.text,
          at: snippet.at,
        })),
        targets: record.targets.map((target) => ({ targetRef: target.targetRef, label: target.label })),
        // Titles, status and due date only: the Notion ids and links stay on the server.
        notionTasks: detail.notionTasks.map((task, index) => ({
          id: `task_${index + 1}`,
          title: task.title,
          status: task.status,
          dueAt: task.dueAt,
          url: null,
        })),
        userIntent: text,
        now: clock.now().toISOString(),
        timezone: owner.timezone,
      });
      if (!result.ok) {
        if (result.errorCode === NOT_CONFIGURED) {
          reached = false;
          return {
            status: 'NEEDS_CLARIFICATION',
            question: 'Free-text drafting is not enabled. Pick one of the reply templates.',
          };
        }
        logger.warn('turn.planner_failed', { errorCode: result.errorCode });
        throw new ApiError('PROVIDER_UNAVAILABLE', 'drafting is temporarily unavailable');
      }
      return storePlan(auth, record.row.id, result.plan, record.row.source_revision);
    } finally {
      if (own !== null && !reached) own.refund();
    }
  }

  async function createTurn(auth: AuthContext, request: TurnRequest): Promise<TurnResponse> {
    requireScope(auth, 'proposal:write');
    const turn = parseTurnRequest(request);
    const record = loadItem(auth, turn.itemId);
    requireConsent(auth);

    if (turn.kind === 'TEXT') return textTurn(auth, record, turn.text, null);

    const template = getReplyTemplate(turn.templateId);
    if (template === null) throw new ApiError('VALIDATION_FAILED', 'unknown template');
    const targetRef = resolveTemplateTarget(record, turn.targetRef);
    if (targetRef === null) {
      return { status: 'NEEDS_CLARIFICATION', question: 'Which chat should receive the reply?' };
    }
    // The item's explicit due is an instant. It goes into the proposal as that instant, not through local time.
    const plan = planFromTemplate(renderTemplate(template, record.summary), targetRef, {
      due: null,
      evidenceRefs: record.snippets.slice(0, 1).map((snippet) => snippet.ref),
    });
    return storePlan(auth, record.row.id, plan, record.row.source_revision, record.row.due_at);
  }

  function decodeAudio(request: unknown): { itemId: string; audio: Uint8Array } {
    if (!isObject(request)) throw badRequest('the request body must be a JSON object');
    if (typeof request.itemId !== 'string' || !ITEM_ID.test(request.itemId)) throw badRequest('itemId is invalid');
    if (request.mimeType !== 'audio/wav') throw badRequest('mimeType must be audio/wav');
    const encoded = request.audioBase64;
    if (typeof encoded !== 'string' || encoded.length === 0) throw badRequest('audioBase64 must be a base64 string');
    if (encoded.length > MAX_AUDIO_BASE64_CHARS) throw new ApiError('PAYLOAD_TOO_LARGE', 'the audio is longer than 15 seconds');
    if (encoded.length % 4 !== 0 || !BASE64.test(encoded)) throw badRequest('audioBase64 is not valid base64');
    const audio = Buffer.from(encoded, 'base64');
    if (audio.byteLength > MAX_WAV_BYTES) throw new ApiError('PAYLOAD_TOO_LARGE', 'the audio is longer than 15 seconds');
    return { itemId: request.itemId, audio };
  }

  async function createAudioTurn(auth: AuthContext, request: AudioTurnRequest): Promise<AudioTurnResponse> {
    requireScope(auth, 'proposal:write');
    // Size and shape first, so oversized uploads never reach consent lookups or a provider.
    const { itemId, audio } = decodeAudio(request);
    try {
      const record = loadItem(auth, itemId);
      requireConsent(auth);
      const wav = inspectWav(audio);
      if (!wav.ok) {
        if (wav.reason === 'TOO_LONG') throw new ApiError('PAYLOAD_TOO_LARGE', 'the audio is longer than 15 seconds');
        throw new ApiError('VALIDATION_FAILED', 'audio must be a 16 kHz mono 16-bit PCM WAV of at most 15 seconds');
      }
      // One unit covers the whole voice turn: transcription and drafting.
      const reservation = reserveAiTurn(auth.principal.id, 'voice turns');
      let transcribed: Awaited<ReturnType<typeof transcriber.transcribe>>;
      try {
        transcribed = await transcriber.transcribe({ audio, mimeType: 'audio/wav' });
      } catch (error) {
        reservation.refund();
        throw error;
      }
      if (!transcribed.ok) {
        if (transcribed.errorCode === NOT_CONFIGURED) {
          reservation.refund();
          throw new ApiError('SERVICE_UNAVAILABLE', 'voice input is not configured on this server');
        }
        logger.warn('audio_turn.transcription_failed', { errorCode: transcribed.errorCode });
        throw new ApiError('PROVIDER_UNAVAILABLE', 'voice input is temporarily unavailable');
      }
      const transcript = transcribed.text.toWellFormed().normalize('NFC').trim();
      if (transcript.length === 0) {
        return {
          transcript: null,
          result: { status: 'NEEDS_CLARIFICATION', question: 'I did not catch that. Please try again.' },
        };
      }
      const intent = Array.from(transcript).slice(0, MAX_TEXT_INTENT).join('').replace(CONTROL, ' ');
      return { transcript, result: await textTurn(auth, record, intent, reservation) };
    } finally {
      // The audio exists only for this request.
      audio.fill(0);
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  function checkSession(auth: AuthContext): void {
    const nowMs = clock.nowMs();
    const row = db
      .prepare('SELECT principal_id, expires_at, revoked_at FROM sessions WHERE id = ?')
      .get(auth.sessionId) as { principal_id: string; expires_at: string; revoked_at: string | null } | undefined;
    if (
      row === undefined ||
      row.principal_id !== auth.principal.id ||
      row.revoked_at !== null ||
      !(Date.parse(row.expires_at) > nowMs) ||
      !(Date.parse(auth.expiresAt) > nowMs)
    ) {
      throw new ApiError('UNAUTHORIZED', 'the session is no longer valid');
    }
  }

  type ConfirmOutcome = { ok: true; response: ConfirmResponse } | { ok: false; error: ApiError };

  function get(auth: AuthContext, proposalId: string): ProposalDto {
    requireScope(auth, 'inbox:read');
    return transaction(db, () => toDto(expireIfOverdue(readOwned(auth, proposalId))));
  }

  function confirm(auth: AuthContext, proposalId: string, request: ConfirmRequest): ConfirmResponse {
    requireScope(auth, 'proposal:confirm');
    const attempt = parseConfirmRequest(request);

    // Decisions that must be saved (expiry, invalidation) are returned, not thrown, so they commit.
    const outcome = transaction(db, (): ConfirmOutcome => {
      checkSession(auth);
      const row = readOwned(auth, proposalId);
      const nowMs = clock.nowMs();
      const nowIso = clock.now().toISOString();
      const fail = (code: ApiError['code'], message: string): ConfirmOutcome => ({ ok: false, error: new ApiError(code, message) });

      const decision = decideConfirm(
        {
          state: row.state,
          revision: row.revision,
          canonicalHash: row.canonical_hash,
          nonce: row.nonce,
          nonceUsedAt: row.nonce_used_at,
          expiresAt: row.expires_at,
        },
        attempt,
        nowMs,
      );
      if (decision.kind === 'REPLAY') {
        return { ok: true, response: { proposalId: row.id, state: 'CONFIRMED', receiptId: row.id } };
      }
      if (decision.kind === 'REJECT') {
        if (decision.moveTo === 'EXPIRED') setState(row.id, ['DRAFT', 'AWAITING_CONFIRMATION'], 'EXPIRED');
        return fail(decision.code, decision.message);
      }

      const snapshot = parseSnapshot(row);
      const item = db
        .prepare('SELECT status, source_revision, purged_at FROM work_items WHERE id = ?')
        .get(row.work_item_id) as { status: string; source_revision: number; purged_at: string | null } | undefined;
      const sourceCurrent =
        item !== undefined &&
        item.status === 'OPEN' &&
        item.purged_at === null &&
        snapshot.sourceRevisions.every((ref) => ref.revision === item.source_revision);
      if (!sourceCurrent) {
        setState(row.id, ['DRAFT', 'AWAITING_CONFIRMATION'], 'INVALIDATED');
        return fail('PROPOSAL_INVALIDATED', 'The source changed. Ask for a new proposal.');
      }

      // Consent is checked again here: withdrawing it after the preview must stop the queueing.
      const principal = directory.get(auth.principal.id);
      if (principal === null || !consent.hasConsent(principal.telegramUserId)) {
        setState(row.id, ['DRAFT', 'AWAITING_CONFIRMATION'], 'INVALIDATED');
        return fail('PROPOSAL_INVALIDATED', 'Consent was withdrawn. Nothing was sent.');
      }

      // The stored snapshot must still be exactly what was hashed and shown.
      if (computeProposalHash(snapshot) !== row.canonical_hash || !validateWorkProposal(snapshot).ok) {
        logger.error('proposal.integrity_failed', { proposalId: row.id });
        throw new ApiError('INTERNAL', 'the stored proposal failed its integrity check');
      }
      let payloads: { step: ActionProposal['steps'][number]; json: string }[];
      try {
        payloads = [...snapshot.steps]
          .sort((a, b) => STEP_ORDER[a.type] - STEP_ORDER[b.type])
          .map((step) => ({ step, json: serializeOutboxPayload(buildOutboxPayload(step, snapshot.resolvedTargets)) }));
      } catch (error) {
        if (!(error instanceof OutboxPayloadError)) throw error;
        logger.error('proposal.payload_invalid', { proposalId: row.id });
        throw new ApiError('INTERNAL', 'the proposal could not be queued');
      }

      const moved = db
        .prepare(
          `UPDATE proposals SET state = 'CONFIRMED', nonce_used_at = ?, confirmed_at = ?, confirmed_by_session_id = ?, updated_at = ?
           WHERE id = ? AND state = 'AWAITING_CONFIRMATION' AND nonce_used_at IS NULL`,
        )
        .run(nowIso, nowIso, auth.sessionId, nowIso, row.id);
      if (Number(moved.changes) !== 1) throw new ApiError('CONFLICT', 'the proposal was changed by another request');

      const insert = db.prepare(
        `INSERT INTO outbox_steps (id, proposal_id, step_id, step_type, ordinal, payload_json, status, attempt_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)`,
      );
      for (const { step, json } of payloads) {
        insert.run(newId('obx'), row.id, step.stepId, step.type, STEP_ORDER[step.type], json, nowIso, nowIso);
      }
      logger.info('proposal.confirmed', { proposalId: row.id, revision: row.revision, steps: payloads.length });
      return { ok: true, response: { proposalId: row.id, state: 'CONFIRMED', receiptId: row.id } };
    });

    if (!outcome.ok) throw outcome.error;
    return outcome.response;
  }

  function cancel(auth: AuthContext, proposalId: string): ProposalDto {
    requireScope(auth, 'proposal:write');
    return transaction(db, () => {
      const row = expireIfOverdue(readOwned(auth, proposalId));
      if (row.state === 'AWAITING_CONFIRMATION' || row.state === 'DRAFT') {
        setState(row.id, ['DRAFT', 'AWAITING_CONFIRMATION'], 'CANCELLED');
        logger.info('proposal.cancelled', { proposalId: row.id });
        return toDto(readRow(row.id)!);
      }
      if (isConfirmedState(row.state)) {
        throw new ApiError('CONFLICT', 'the proposal was already confirmed and cannot be cancelled');
      }
      return toDto(row);
    });
  }

  function expireDue(): number {
    return transaction(db, () => {
      const result = db
        .prepare(
          `UPDATE proposals SET state = 'EXPIRED', updated_at = ?
           WHERE state IN ('DRAFT', 'AWAITING_CONFIRMATION') AND expires_at <= ?`,
        )
        .run(clock.now().toISOString(), clock.now().toISOString());
      return Number(result.changes);
    });
  }

  return { createTurn, createAudioTurn, get, confirm, cancel, expireDue };
}
