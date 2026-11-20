import plannerDraftSchema from '../../../../contracts/planner-draft.schema.json' with { type: 'json' };

// The schema of the planner's answer, in two forms:
//
// - PLANNER_TURN_SCHEMA is the full schema the server validates the answer against. It is the planner
//   draft contract with every field required and the model's own date switched off: the server reads a
//   phrase (`duePhrase`) and resolves it itself, so a date from the model has no place in the answer.
// - PLANNER_API_SCHEMA is the copy sent to a provider. Structured output modes accept only part of JSON
//   Schema, so length, count and pattern limits are moved into field descriptions and `type` unions
//   become `anyOf`. The model's answer is still checked against the full schema.

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Keywords that structured output modes do not accept. Limits among them are kept as a note. */
const UNSUPPORTED = new Set([
  '$schema',
  '$id',
  'title',
  'pattern',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minProperties',
  'maxProperties',
  'format',
]);

/** Reduces a schema to the subset a provider's structured output mode accepts. The input is not changed. */
export function toApiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map((item) => toApiSchema(item));
  if (!isRecord(schema)) return schema;
  const out: Json = {};
  const notes: string[] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED.has(key)) {
      if (key === 'maxLength') notes.push(`at most ${String(value)} characters`);
      if (key === 'maxItems') notes.push(`at most ${String(value)} items`);
      if (key === 'minItems' && typeof value === 'number' && value >= 1) notes.push(`at least ${value} item${value === 1 ? '' : 's'}`);
      if (key === 'uniqueItems' && value === true) notes.push('no repeated items');
      continue;
    }
    if (key === 'type' && Array.isArray(value)) {
      out.anyOf = value.map((type) => ({ type }));
      continue;
    }
    if (key === 'properties' && isRecord(value)) {
      out.properties = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, toApiSchema(child)]));
      continue;
    }
    out[key] = toApiSchema(value);
  }
  if (Array.isArray(out.enum) && out.type === undefined && out.anyOf === undefined && out.enum.every((item) => typeof item === 'string')) {
    out.type = 'string';
  }
  if (notes.length > 0) {
    const base = typeof out.description === 'string' ? `${out.description} ` : '';
    out.description = `${base}Limits: ${notes.join(', ')}.`;
  }
  return out;
}

function buildTurnSchema(): Json {
  const schema = clone(plannerDraftSchema) as unknown as Json;
  const properties = schema.properties as Record<string, Json>;
  schema.$id = 'urn:agsemo:schema:planner-turn';
  schema.title = 'PlannerTurn';
  schema.required = Object.keys(properties);
  properties.dueCandidate = {
    description: 'Always null. The server reads duePhrase and never takes a date from the model.',
    type: 'null',
  };
  return schema;
}

/** The full schema of an answer, with validation keywords. Used locally, never sent to a provider. */
export const PLANNER_TURN_SCHEMA: Json = buildTurnSchema();

/** The reduced schema sent to a provider as the structured output format. */
export const PLANNER_API_SCHEMA = toApiSchema(PLANNER_TURN_SCHEMA) as Json;

/** What the model returns, after validation. */
export interface PlannerDraft {
  replyText: string;
  taskName: string;
  dueCandidate: null;
  duePhrase: string | null;
  targetRef: string | null;
  ambiguityFlags: ('DUE_UNCLEAR' | 'RECIPIENT_UNCLEAR' | 'TEXT_UNCLEAR')[];
  evidenceRefs: string[];
  claims: { text: string; evidenceRef: string | null; assumption: boolean }[];
  needsClarification: boolean;
}
