import { PROPOSAL_TTL_MS, STEP_ORDER } from '../../../contracts/agsemo.types.ts';
import type {
  ActionProposal,
  CandidatePlan,
  ProposalDue,
  ProposalSnapshot,
  ProposalState,
  ProposalStep,
  ResolvedTarget,
  SourceRef,
} from '../../../contracts/agsemo.types.ts';
import { canonicalHash, sealProposal } from './canonical.ts';
import { newId, safeEqual } from './ids.ts';
import { buildOutboxPayload, OutboxPayloadError, serializeOutboxPayload } from './outbox-payload.ts';
import { validateWorkProposal } from './validate.ts';
import type { ValidationIssue } from './validate.ts';

// ---------------------------------------------------------------------------
// Lifecycle: states and legal transitions
// ---------------------------------------------------------------------------

/** Moves that the lifecycle allows. The worker only ever moves a confirmed proposal forward. */
const TRANSITIONS: Record<ProposalState, readonly ProposalState[]> = {
  DRAFT: ['AWAITING_CONFIRMATION', 'CANCELLED', 'EXPIRED', 'INVALIDATED'],
  AWAITING_CONFIRMATION: ['CONFIRMED', 'CANCELLED', 'EXPIRED', 'INVALIDATED'],
  CONFIRMED: ['EXECUTING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'UNKNOWN'],
  EXECUTING: ['SUCCEEDED', 'PARTIAL', 'FAILED', 'UNKNOWN'],
  SUCCEEDED: [],
  PARTIAL: [],
  FAILED: [],
  UNKNOWN: [],
  CANCELLED: [],
  EXPIRED: [],
  INVALIDATED: [],
};

export function canTransition(from: ProposalState, to: ProposalState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** States in which the user can still confirm, cancel or replace the proposal. */
export const OPEN_STATES: readonly ProposalState[] = ['DRAFT', 'AWAITING_CONFIRMATION'];

/** States reached by a successful confirm. Their steps are queued or already running. */
export const CONFIRMED_STATES: readonly ProposalState[] = [
  'CONFIRMED',
  'EXECUTING',
  'SUCCEEDED',
  'PARTIAL',
  'FAILED',
  'UNKNOWN',
];

export function isOpenState(state: ProposalState): boolean {
  return OPEN_STATES.includes(state);
}

export function isConfirmedState(state: ProposalState): boolean {
  return CONFIRMED_STATES.includes(state);
}

/** A proposal is overdue from its expiry instant on. */
export function isExpired(expiresAt: string, nowMs: number): boolean {
  const at = Date.parse(expiresAt);
  return !Number.isFinite(at) || nowMs >= at;
}

// ---------------------------------------------------------------------------
// Confirmation decision
// ---------------------------------------------------------------------------

/** What the stored proposal looks like at the moment a confirm arrives. */
export interface ConfirmSubject {
  state: ProposalState;
  revision: number;
  canonicalHash: string;
  nonce: string;
  nonceUsedAt: string | null;
  expiresAt: string;
}

/** What a long press sends. Nothing else is trusted. */
export interface ConfirmAttempt {
  revision: number;
  hash: string;
  nonce: string;
}

export type ConfirmRejection = 'PROPOSAL_EXPIRED' | 'PROPOSAL_STALE' | 'PROPOSAL_NOT_CONFIRMABLE' | 'PROPOSAL_INVALIDATED';

export type ConfirmDecision =
  /** The first valid confirm: move to CONFIRMED and enqueue the steps. */
  | { kind: 'ACCEPT' }
  /** The same confirm arrived again after it succeeded: answer as before and change nothing. */
  | { kind: 'REPLAY' }
  /** `moveTo` is set when the check itself shows the stored state is out of date. */
  | { kind: 'REJECT'; code: ConfirmRejection; message: string; moveTo: 'EXPIRED' | null };

function sameAttempt(subject: ConfirmSubject, attempt: ConfirmAttempt): boolean {
  // Every comparison runs so the answer does not depend on which part differs.
  const revision = subject.revision === attempt.revision;
  const hash = safeEqual(subject.canonicalHash, attempt.hash);
  const nonce = safeEqual(subject.nonce, attempt.nonce);
  return revision && hash && nonce;
}

/**
 * Pure decision for POST /v1/proposals/:id/confirm. Ownership, session, scope and source checks belong
 * to the caller and run first. The caller applies the decision inside one transaction.
 */
export function decideConfirm(subject: ConfirmSubject, attempt: ConfirmAttempt, nowMs: number): ConfirmDecision {
  const reject = (code: ConfirmRejection, message: string, moveTo: 'EXPIRED' | null = null): ConfirmDecision => ({
    kind: 'REJECT',
    code,
    message,
    moveTo,
  });

  switch (subject.state) {
    case 'AWAITING_CONFIRMATION': {
      if (isExpired(subject.expiresAt, nowMs)) {
        return reject('PROPOSAL_EXPIRED', 'The proposal expired. Ask for a new one.', 'EXPIRED');
      }
      if (subject.nonceUsedAt !== null) return reject('PROPOSAL_NOT_CONFIRMABLE', 'The proposal was already confirmed.');
      if (!sameAttempt(subject, attempt)) {
        return reject('PROPOSAL_STALE', 'The proposal changed. Review the current revision.');
      }
      return { kind: 'ACCEPT' };
    }
    case 'CONFIRMED':
    case 'EXECUTING':
    case 'SUCCEEDED':
    case 'PARTIAL':
    case 'FAILED':
    case 'UNKNOWN':
      if (subject.nonceUsedAt !== null && sameAttempt(subject, attempt)) return { kind: 'REPLAY' };
      return reject('PROPOSAL_STALE', 'The proposal was already confirmed with other values.');
    case 'EXPIRED':
      return reject('PROPOSAL_EXPIRED', 'The proposal expired. Ask for a new one.');
    case 'INVALIDATED':
      return reject('PROPOSAL_INVALIDATED', 'The source changed. Ask for a new proposal.');
    case 'CANCELLED':
      return reject('PROPOSAL_NOT_CONFIRMABLE', 'The proposal was cancelled.');
    case 'DRAFT':
      return reject('PROPOSAL_NOT_CONFIRMABLE', 'The proposal is not ready to confirm.');
  }
}

// ---------------------------------------------------------------------------
// Time zones
// ---------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timezone, formatter);
  }
  return formatter;
}

export function isKnownTimezone(timezone: string): boolean {
  try {
    formatterFor(timezone);
    return true;
  } catch {
    return false;
  }
}

interface LocalFields {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function localFields(instantMs: number, timezone: string): LocalFields {
  const out: Record<string, number> = {};
  for (const part of formatterFor(timezone).formatToParts(new Date(instantMs))) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  return {
    year: out.year!,
    month: out.month!,
    day: out.day!,
    hour: out.hour!,
    minute: out.minute!,
    second: out.second!,
  };
}

/** Offset of the zone from UTC at the given instant, in milliseconds (east is positive). */
export function zoneOffsetMs(instantMs: number, timezone: string): number {
  const fields = localFields(instantMs, timezone);
  const wall = Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second);
  return wall - Math.floor(instantMs / 1000) * 1000;
}

const LOCAL_DUE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/** The time of day a date-only due date gets: the last minute of that day. */
export const DATE_ONLY_DUE_TIME = '23:59:00';

/**
 * Turns a local date or local date-time (no offset) into the UTC instant it names in `timezone`.
 * A wall time that happens twice (clocks going back) takes the earlier instant. A wall time that
 * never happens (clocks going forward) moves ahead by the length of the gap.
 */
export function localDueToInstant(local: string, timezone: string): string {
  const match = LOCAL_DUE.exec(local);
  if (match === null) throw new RangeError('due must be a local date or date-time');
  const [, y, mo, d, h, mi, s] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = h === undefined ? 23 : Number(h);
  const minute = mi === undefined ? 59 : Number(mi);
  const second = s === undefined ? 0 : Number(s);
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const roundTrip = new Date(wall);
  if (
    roundTrip.getUTCFullYear() !== year ||
    roundTrip.getUTCMonth() !== month - 1 ||
    roundTrip.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new RangeError('due is not a real calendar date');
  }
  const before = zoneOffsetMs(wall - 86_400_000, timezone);
  const after = zoneOffsetMs(wall + 86_400_000, timezone);
  const candidates = [...new Set([before, after])]
    .map((offset) => ({ offset, instant: wall - offset }))
    .filter(({ offset, instant }) => zoneOffsetMs(instant, timezone) === offset)
    .map(({ instant }) => instant)
    .sort((a, b) => a - b);
  const instant = candidates[0] ?? wall - before;
  return new Date(instant).toISOString();
}

/** `YYYY-MM-DDTHH:mm:ss` wall time of an instant in `timezone`, the inverse of localDueToInstant. */
export function instantToLocalDue(instant: string, timezone: string): string {
  const ms = Date.parse(instant);
  if (!Number.isFinite(ms)) throw new RangeError('invalid instant');
  const f = localFields(ms, timezone);
  const p = (value: number, width = 2) => String(value).padStart(width, '0');
  return `${p(f.year, 4)}-${p(f.month)}-${p(f.day)}T${p(f.hour)}:${p(f.minute)}:${p(f.second)}`;
}

// ---------------------------------------------------------------------------
// Text normalization
// ---------------------------------------------------------------------------

/**
 * Invisible format characters that change how text reads without being visible: bidirectional controls
 * (which can make a preview look different from what a reader sees in Telegram or Notion), zero-width
 * space, word joiner, invisible operators and the byte order mark. Joiners used inside emoji and scripts
 * (U+200C, U+200D) are kept, they cannot reorder text.
 */
const FORMAT_CHARS = /[\u061C\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/** NFC, well-formed UTF-16 and no invisible format characters, as the validator and the hash require. */
export function normalizeText(value: string): string {
  return value.toWellFormed().normalize('NFC').replace(FORMAT_CHARS, '');
}

/** One line: control characters and runs of whitespace become single spaces. */
export function singleLine(value: string): string {
  return normalizeText(value)
    .replace(/[\u0000-\u001F\u007F\u0085\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** At most `max` code points, never splitting a surrogate pair. */
export function clipCodePoints(value: string, max: number): string {
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join('');
}

/**
 * At most `max` UTF-16 code units, never splitting a surrogate pair. The outbox payload limits count
 * code units, so text that must fit them is clipped with this instead of clipCodePoints.
 */
export function clipUtf16Units(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.charCodeAt(max - 1);
  return value.slice(0, cut >= 0xd800 && cut <= 0xdbff ? max - 1 : max);
}

function normalizeDeep<T>(value: T): T {
  if (typeof value === 'string') return normalizeText(value) as T;
  if (Array.isArray(value)) return value.map((item) => normalizeDeep(item)) as T;
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[normalizeText(key)] = normalizeDeep(item);
    return out as T;
  }
  return value;
}

/** The visible line that ends every reply the bot sends on a user's approval. */
export function buildAttribution(ownerDisplayName: string | null): string {
  const cleaned = clipCodePoints(singleLine(ownerDisplayName ?? ''), 60);
  return `Sent by the agsemo bot on approval of ${cleaned === '' ? 'the paired user' : cleaned}.`;
}

const TELEGRAM_SOURCE_URL = /^https:\/\/t\.me\/[^\s]{1,2000}$/;

// ---------------------------------------------------------------------------
// Building a proposal
// ---------------------------------------------------------------------------

export class ProposalBuildError extends Error {
  readonly code: 'TARGET_UNKNOWN' | 'VALIDATION_FAILED';
  readonly issues: ValidationIssue[];

  constructor(code: 'TARGET_UNKNOWN' | 'VALIDATION_FAILED', message: string, issues: ValidationIssue[] = []) {
    super(message);
    this.name = 'ProposalBuildError';
    this.code = code;
    this.issues = issues;
  }
}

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
  /**
   * UTC instant of an explicit due date the item itself carries. A Notion step whose plan has no due
   * date gets exactly this instant, with `timezone` as its label. It is never converted through local
   * wall time, so a time inside a repeated daylight-saving hour keeps its meaning.
   */
  defaultDueAt?: string | null;
  now: Date;
  /** At most PROPOSAL_TTL_MS / 1000. The validator rejects a longer lifetime. */
  ttlSeconds: number;
  policyVersion: string;
  /** Generates step ids and request ids. Defaults to random ids. */
  newStepId?: () => string;
  newRequestId?: () => string;
}

/**
 * Binds a validated plan to server-owned data, normalizes it and seals it with its hash.
 * The server chooses every id, target, owner, workspace, revision, policy version, expiry and
 * source revision. Only text, title and a local due date come from the plan.
 */
export function buildProposal(input: BuildProposalInput): ActionProposal {
  const { plan } = input;
  if (plan.needsClarification || plan.steps.length === 0) {
    throw new ProposalBuildError('VALIDATION_FAILED', 'a plan that needs clarification cannot become a proposal');
  }
  if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < 1 || input.ttlSeconds * 1000 > PROPOSAL_TTL_MS) {
    throw new ProposalBuildError('VALIDATION_FAILED', `ttlSeconds must be between 1 and ${PROPOSAL_TTL_MS / 1000}`);
  }
  if (!isKnownTimezone(input.timezone)) throw new ProposalBuildError('VALIDATION_FAILED', 'unknown time zone');

  const newStepId = input.newStepId ?? (() => newId('stp'));
  const newRequestId = input.newRequestId ?? (() => newId('req'));
  const attribution = normalizeText(buildAttribution(input.ownerDisplayName));
  const sourceUrl = input.sourceUrl !== null && TELEGRAM_SOURCE_URL.test(input.sourceUrl) ? input.sourceUrl : null;

  const steps: ProposalStep[] = [];
  const usedRefs: string[] = [];
  for (const step of [...plan.steps].sort((a, b) => STEP_ORDER[a.type] - STEP_ORDER[b.type])) {
    if (step.type === 'notion.create_task') {
      let due: ProposalDue | null =
        step.due === null && input.defaultDueAt != null ? { at: input.defaultDueAt, timezone: input.timezone } : null;
      if (step.due !== null) {
        try {
          due = { at: localDueToInstant(step.due, input.timezone), timezone: input.timezone };
        } catch {
          throw new ProposalBuildError('VALIDATION_FAILED', 'the due date is not a real local date');
        }
      }
      steps.push({
        stepId: newStepId(),
        type: 'notion.create_task',
        title: singleLine(step.title),
        due,
        project: input.project === null ? null : singleLine(input.project) || null,
        sourceUrl,
        requestId: newRequestId(),
      });
      continue;
    }
    if (!input.targets.some((target) => target.targetRef === step.targetRef)) {
      throw new ProposalBuildError('TARGET_UNKNOWN', 'the reply target is not one of the destinations issued for this item');
    }
    if (!usedRefs.includes(step.targetRef)) usedRefs.push(step.targetRef);
    const body = normalizeText(step.text).trimEnd();
    const suffix = `\n\n${attribution}`;
    steps.push({
      stepId: newStepId(),
      type: 'telegram.reply',
      targetRef: step.targetRef,
      text: body.endsWith(suffix) ? body : `${body}${suffix}`,
      attribution,
    });
  }

  const resolvedTargets = usedRefs.map((ref) => input.targets.find((target) => target.targetRef === ref)!);
  const createdAt = input.now.toISOString();
  const expiresAt = new Date(input.now.getTime() + input.ttlSeconds * 1000).toISOString();
  const snapshot: ProposalSnapshot = normalizeDeep({
    id: input.id,
    ownerId: input.ownerId,
    workspaceId: input.workspaceId,
    revision: input.revision,
    createdAt,
    expiresAt,
    policyVersion: input.policyVersion,
    workItemId: input.workItemId,
    sourceRevisions: input.sourceRevisions.map((ref) => ({
      source: ref.source,
      externalId: ref.externalId,
      revision: ref.revision,
    })),
    resolvedTargets: resolvedTargets.map((target) => ({
      targetRef: target.targetRef,
      kind: target.kind,
      chatId: target.chatId,
      threadId: target.threadId,
      replyToMessageId: target.replyToMessageId,
      label: target.label,
    })),
    steps,
  });
  const sealed = sealProposal(snapshot);
  const result = validateWorkProposal(sealed);
  if (!result.ok) throw new ProposalBuildError('VALIDATION_FAILED', 'the proposal does not satisfy the work pack rules', result.issues);
  // The schema counts code points and the outbox counts UTF-16 units. A proposal the user could preview
  // but the server could not queue is refused here, before it is ever shown.
  try {
    for (const step of sealed.steps) serializeOutboxPayload(buildOutboxPayload(step, sealed.resolvedTargets));
  } catch (error) {
    if (error instanceof OutboxPayloadError) {
      throw new ProposalBuildError('VALIDATION_FAILED', `the proposal cannot be queued: ${error.message}`);
    }
    throw error;
  }
  return sealed;
}

/**
 * Hash of what the user decides on: owner, work item, source revisions, targets and the steps without
 * their generated ids. Two builds with the same fingerprint show the user the same thing, so they do
 * not need a new revision. Timestamps and ids are left out on purpose.
 */
export function proposalFingerprint(proposal: ProposalSnapshot | ActionProposal): string {
  const steps = [...proposal.steps]
    .sort((a, b) => STEP_ORDER[a.type] - STEP_ORDER[b.type])
    .map((step) => {
      if (step.type === 'notion.create_task') {
        const { stepId: _stepId, requestId: _requestId, ...rest } = step;
        return rest;
      }
      const { stepId: _stepId, ...rest } = step;
      return rest;
    });
  return canonicalHash({
    ownerId: proposal.ownerId,
    workspaceId: proposal.workspaceId,
    workItemId: proposal.workItemId,
    policyVersion: proposal.policyVersion,
    sourceRevisions: proposal.sourceRevisions,
    resolvedTargets: proposal.resolvedTargets,
    steps,
  });
}
