import { createHash } from 'node:crypto';
import { STEP_ORDER } from '../../../contracts/agsemo.types.ts';
import type { ActionProposal, ActionType, ProposalSnapshot } from '../../../contracts/agsemo.types.ts';

function normalizeString(value: string): string {
  return value.toWellFormed().normalize('NFC');
}

/** Converts a Date, ISO string or epoch milliseconds to `YYYY-MM-DDTHH:mm:ss.sssZ`. */
export function toUtcIso(input: Date | string | number): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) throw new TypeError('invalid timestamp');
  return date.toISOString();
}

function normalize(value: unknown, path: string): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
      return normalizeString(value);
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError(`non-finite number at ${path}`);
      return Object.is(value, -0) ? 0 : value;
    case 'object': {
      if (value instanceof Date) return toUtcIso(value);
      if (Array.isArray(value)) {
        return value.map((item, index) => {
          if (item === undefined) throw new TypeError(`undefined array item at ${path}[${index}]`);
          return normalize(item, `${path}[${index}]`);
        });
      }
      // Null-prototype objects keep an own `__proto__` key as plain data instead of dropping it.
      const out: Record<string, unknown> = Object.create(null);
      const keys = new Set<string>();
      for (const [rawKey, item] of Object.entries(value as Record<string, unknown>)) {
        if (item === undefined) continue;
        const key = normalizeString(rawKey);
        if (keys.has(key)) throw new TypeError(`duplicate key after normalization at ${path}`);
        keys.add(key);
        out[key] = normalize(item, `${path}.${key}`);
      }
      const sorted: Record<string, unknown> = Object.create(null);
      for (const key of [...keys].sort()) sorted[key] = out[key];
      return sorted;
    }
    default:
      throw new TypeError(`unsupported ${typeof value} at ${path}`);
  }
}

/**
 * Canonical JSON: object keys sorted by UTF-16 code units, strings NFC-normalized,
 * Dates rendered as UTC ISO, no whitespace. Numbers, booleans and null as in JSON.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(normalize(value, '$'));
}

/** SHA-256 hex over the canonical form. */
export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalize(value), 'utf8').digest('hex');
}

function stepRank(type: unknown): number {
  return STEP_ORDER[type as ActionType] ?? Number.MAX_SAFE_INTEGER;
}

/** The hashed content of a proposal: everything except canonicalHash, steps in fixed order. */
export function proposalCanonicalForm(proposal: ProposalSnapshot | ActionProposal): string {
  const { canonicalHash: _ignored, ...snapshot } = proposal as ActionProposal;
  const steps = [...snapshot.steps].sort((a, b) => stepRank(a.type) - stepRank(b.type));
  return canonicalize({ ...snapshot, steps });
}

export function computeProposalHash(proposal: ProposalSnapshot | ActionProposal): string {
  return createHash('sha256').update(proposalCanonicalForm(proposal), 'utf8').digest('hex');
}

/** Attaches the hash. The result is the immutable snapshot a user previews and confirms. */
export function sealProposal(snapshot: ProposalSnapshot): ActionProposal {
  return { ...snapshot, canonicalHash: computeProposalHash(snapshot) };
}
