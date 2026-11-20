import Ajv2020Module from 'ajv/dist/2020.js';
import type { ErrorObject, ValidateFunction } from 'ajv/dist/2020.js';
import candidatePlanSchema from '../../../contracts/candidate-plan.schema.json' with { type: 'json' };
import proposalSchema from '../../../contracts/proposal.schema.json' with { type: 'json' };
import workProposalSchema from '../../../contracts/work-proposal.schema.json' with { type: 'json' };
import { ACTION_TYPES, PROPOSAL_TTL_MS, SERVER_OWNED_FIELDS, STEP_ORDER } from '../../../contracts/agsemo.types.ts';
import type { ActionProposal, ActionType, CandidatePlan } from '../../../contracts/agsemo.types.ts';
import { computeProposalHash } from './canonical.ts';

// ajv ships CommonJS, so under NodeNext the constructor sits on `.default`.
const Ajv2020 = Ajv2020Module as unknown as typeof Ajv2020Module.default;

export interface ValidationIssue {
  /** Stable machine-readable code. */
  code: string;
  /** JSON pointer into the validated value. */
  path: string;
  /** Human-readable text. Never contains the offending value. */
  message: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; issues: ValidationIssue[] };

const MAX_ISSUES = 20;

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
ajv.addSchema(proposalSchema);
const validateWorkSchema: ValidateFunction = ajv.compile(workProposalSchema);
const validateEnvelopeSchema: ValidateFunction = ajv.getSchema('urn:agsemo:schema:proposal')!;
const validateCandidateSchema: ValidateFunction = ajv.compile(candidatePlanSchema);

function fromAjv(errors: ErrorObject[] | null | undefined): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seen = new Set<string>();
  for (const error of errors ?? []) {
    if (error.keyword === 'oneOf' || error.keyword === 'if') continue;
    const extra =
      error.keyword === 'additionalProperties' || error.keyword === 'unevaluatedProperties'
        ? String((error.params as { additionalProperty?: string; unevaluatedProperty?: string }).additionalProperty ??
            (error.params as { unevaluatedProperty?: string }).unevaluatedProperty)
        : null;
    const path = extra === null ? error.instancePath : `${error.instancePath}/${extra}`;
    const code = extra === null ? 'SCHEMA' : 'UNKNOWN_FIELD';
    const message = extra === null ? `${error.keyword}: ${error.message}` : 'field is not allowed';
    const key = `${code}|${path}|${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({ code, path, message });
  }
  return issues;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isActionType(value: unknown): value is ActionType {
  return typeof value === 'string' && (ACTION_TYPES as readonly string[]).includes(value);
}

/** Step-set rules: only known actions, at most one of each, Notion before Telegram, unique ids. */
function checkStepSet(steps: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!Array.isArray(steps)) return issues;
  const seenTypes = new Map<string, number>();
  const seenIds = new Set<string>();
  let lastRank = -1;
  steps.forEach((step, index) => {
    if (!isRecord(step)) return;
    const base = `/steps/${index}`;
    if (!isActionType(step.type)) {
      issues.push({ code: 'UNSUPPORTED_ACTION', path: `${base}/type`, message: 'action type is not allowed' });
      return;
    }
    if (seenTypes.has(step.type)) {
      issues.push({ code: 'DUPLICATE_STEP_TYPE', path: base, message: 'at most one step of each action type' });
    }
    seenTypes.set(step.type, index);
    const rank = STEP_ORDER[step.type];
    if (rank < lastRank) {
      issues.push({ code: 'STEP_ORDER', path: base, message: 'steps must run Notion first, then Telegram' });
    }
    lastRank = Math.max(lastRank, rank);
    if (typeof step.stepId === 'string') {
      if (seenIds.has(step.stepId)) {
        issues.push({ code: 'DUPLICATE_STEP_ID', path: `${base}/stepId`, message: 'stepId must be unique' });
      }
      seenIds.add(step.stepId);
    }
  });
  return issues;
}

function checkServerOwned(value: Record<string, unknown>, base: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const field of SERVER_OWNED_FIELDS) {
    if (field in value) {
      issues.push({
        code: 'SERVER_OWNED_FIELD',
        path: `${base}/${field}`,
        message: 'field is owned by the server and cannot be supplied',
      });
    }
  }
  return issues;
}

/** Every string the validator accepts must already be what the hash binds: well-formed and NFC. */
function checkNormalized(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (issues.length >= MAX_ISSUES) return;
  const report = (at: string) =>
    issues.push({ code: 'NOT_NORMALIZED', path: at, message: 'text must be well-formed Unicode in NFC form' });
  if (typeof value === 'string') {
    if (!value.isWellFormed() || value !== value.normalize('NFC')) report(path);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => checkNormalized(item, `${path}/${index}`, issues));
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      const at = `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      if (!key.isWellFormed() || key !== key.normalize('NFC')) report(at);
      checkNormalized(item, at, issues);
    }
  }
}

/** True for `YYYY-MM-DDTHH:mm:ss.sssZ` strings that name a real instant, not a rolled-over date. */
function isRealTimestamp(value: string): boolean {
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function isRealCalendarDate(year: number, month: number, day: number): boolean {
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]!;
}

function isKnownTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** Rules that need more than one field: target binding, attribution, hash. Input is schema-valid. */
function checkProposalSemantics(proposal: ActionProposal): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  checkNormalized(proposal, '', issues);
  const refs = new Set<string>();
  proposal.resolvedTargets.forEach((target, index) => {
    if (refs.has(target.targetRef)) {
      issues.push({
        code: 'DUPLICATE_TARGET',
        path: `/resolvedTargets/${index}/targetRef`,
        message: 'targetRef must be unique',
      });
    }
    refs.add(target.targetRef);
  });
  const used = new Set<string>();
  proposal.steps.forEach((step, index) => {
    if (step.type === 'notion.create_task') {
      if (step.due !== null) {
        if (!isRealTimestamp(step.due.at)) {
          issues.push({ code: 'INVALID_TIMESTAMP', path: `/steps/${index}/due/at`, message: 'not a real calendar instant' });
        }
        if (!isKnownTimeZone(step.due.timezone)) {
          issues.push({ code: 'UNKNOWN_TIMEZONE', path: `/steps/${index}/due/timezone`, message: 'not an IANA time zone' });
        }
      }
      return;
    }
    used.add(step.targetRef);
    if (!refs.has(step.targetRef)) {
      issues.push({
        code: 'UNRESOLVED_TARGET',
        path: `/steps/${index}/targetRef`,
        message: 'targetRef is not among the resolved targets',
      });
    }
    if (!step.text.endsWith(`\n\n${step.attribution}`)) {
      issues.push({
        code: 'ATTRIBUTION_MISSING',
        path: `/steps/${index}/text`,
        message: 'reply text must end with the attribution as its own last paragraph',
      });
    }
  });
  proposal.resolvedTargets.forEach((target, index) => {
    if (!used.has(target.targetRef)) {
      issues.push({
        code: 'UNUSED_TARGET',
        path: `/resolvedTargets/${index}`,
        message: 'every resolved target must be used by a step',
      });
    }
  });
  const createdOk = isRealTimestamp(proposal.createdAt);
  const expiresOk = isRealTimestamp(proposal.expiresAt);
  if (!createdOk) issues.push({ code: 'INVALID_TIMESTAMP', path: '/createdAt', message: 'not a real calendar instant' });
  if (!expiresOk) issues.push({ code: 'INVALID_TIMESTAMP', path: '/expiresAt', message: 'not a real calendar instant' });
  if (createdOk && expiresOk) {
    const lifetime = Date.parse(proposal.expiresAt) - Date.parse(proposal.createdAt);
    if (lifetime <= 0) {
      issues.push({ code: 'BAD_TTL', path: '/expiresAt', message: 'expiresAt must be after createdAt' });
    } else if (lifetime > PROPOSAL_TTL_MS) {
      issues.push({
        code: 'TTL_TOO_LONG',
        path: '/expiresAt',
        message: `a proposal lives at most ${PROPOSAL_TTL_MS / 1000} seconds`,
      });
    }
  }
  if (computeProposalHash(proposal) !== proposal.canonicalHash) {
    issues.push({ code: 'HASH_MISMATCH', path: '/canonicalHash', message: 'hash does not match the content' });
  }
  return issues;
}

/** Rules between the plan fields: clarification, step presence and real local dates. Input is schema-valid. */
function checkCandidateSemantics(plan: CandidatePlan): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  checkNormalized(plan, '', issues);
  if (plan.ambiguityFlags.length > 0 && !plan.needsClarification) {
    issues.push({
      code: 'CLARIFICATION_REQUIRED',
      path: '/needsClarification',
      message: 'ambiguity flags require needsClarification',
    });
  }
  if (plan.needsClarification && plan.steps.length > 0) {
    issues.push({ code: 'STEPS_WITH_CLARIFICATION', path: '/steps', message: 'a plan that needs clarification has no steps' });
  }
  if (!plan.needsClarification && plan.steps.length === 0) {
    issues.push({ code: 'NO_STEPS', path: '/steps', message: 'a plan that needs nothing must contain a step' });
  }
  plan.steps.forEach((step, index) => {
    if (step.type !== 'notion.create_task' || step.due === null) return;
    const [year, month, day] = step.due.slice(0, 10).split('-').map(Number) as [number, number, number];
    if (!isRealCalendarDate(year, month, day)) {
      issues.push({ code: 'INVALID_DATE', path: `/steps/${index}/due`, message: 'not a real calendar date' });
    }
  });
  return issues;
}

function finish<T>(value: unknown, issues: ValidationIssue[]): ValidationResult<T> {
  return issues.length === 0 ? { ok: true, value: value as T } : { ok: false, issues: issues.slice(0, MAX_ISSUES) };
}

/** Validates a full work-pack proposal: schema, step rules, target binding and canonical hash. */
export function validateWorkProposal(value: unknown): ValidationResult<ActionProposal> {
  const issues = isRecord(value) ? checkStepSet(value.steps) : [];
  const schemaOk = validateWorkSchema(value);
  issues.push(...fromAjv(validateWorkSchema.errors));
  if (schemaOk && issues.length === 0) issues.push(...checkProposalSemantics(value as ActionProposal));
  return finish(value, issues);
}

/** Validates only the shared envelope, leaving step contents to a pack schema. */
export function validateProposalEnvelope(value: unknown): ValidationResult<ActionProposal> {
  const issues = isRecord(value) ? checkStepSet(value.steps) : [];
  validateEnvelopeSchema(value);
  issues.push(...fromAjv(validateEnvelopeSchema.errors));
  return finish(value, issues);
}

/** Validates untrusted planner or template output. Server-owned fields are reported by name. */
export function validateCandidatePlan(value: unknown): ValidationResult<CandidatePlan> {
  const issues: ValidationIssue[] = [];
  if (isRecord(value)) {
    issues.push(...checkServerOwned(value, ''));
    if (Array.isArray(value.steps)) {
      value.steps.forEach((step, index) => {
        if (isRecord(step)) issues.push(...checkServerOwned(step, `/steps/${index}`));
      });
    }
    issues.push(...checkStepSet(value.steps));
  }
  const schemaOk = validateCandidateSchema(value);
  const schemaIssues = fromAjv(validateCandidateSchema.errors).filter(
    (issue) => !issues.some((known) => known.path === issue.path),
  );
  issues.push(...schemaIssues);
  if (schemaOk && issues.length === 0) issues.push(...checkCandidateSemantics(value as CandidatePlan));
  return finish(value, issues);
}

/** JSON Schema only, without the cross-field rules. Used to prove what the schema alone rejects. */
export function validateWorkProposalSchema(value: unknown): ValidationIssue[] {
  validateWorkSchema(value);
  return fromAjv(validateWorkSchema.errors);
}

export function validateCandidatePlanSchema(value: unknown): ValidationIssue[] {
  validateCandidateSchema(value);
  return fromAjv(validateCandidateSchema.errors);
}
